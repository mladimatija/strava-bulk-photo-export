// EXIF injection for downloaded JPEGs: GPS position, caption or activity
// name, and the capture date. Pure byte-in, byte-out, so it runs in the
// service worker and under Node for the unit tests.

import piexif from 'piexifjs';

// piexifjs ships types via `@types/piexifjs`, but the `ExifDict` interface is
// nested under a `Piexif` namespace that can't be named directly with a
// `verbatimModuleSyntax`-friendly named import (`export = Piexif` style).
// Reaching for it via `Parameters<typeof piexif.dump>[0]` gives us the exact
// same type back without dragging in a second import form.
type ExifObject = Parameters<typeof piexif.dump>[0];

export interface PhotoMetadata {
	lat?: number;
	lng?: number;
	caption?: string;
	activityName?: string;
	/**
	 * ISO 8601 timestamp written into EXIF DateTimeOriginal +
	 * DateTimeDigitized + 0th.DateTime. Per-photo created_at when Strava
	 * exposes it; activity start time otherwise. See photo-downloader.ts
	 * for the priority chain.
	 */
	dateTimeOriginal?: string;
}

export function isJpeg(firstBytes: Uint8Array): boolean {
	return firstBytes[0] === 0xff && firstBytes[1] === 0xd8 && firstBytes[2] === 0xff;
}

// ---------- EXIF injection ----------

/**
 * Encode a Uint8Array as a "binary string" - one JS char per byte, every
 * char in 0x00-0xff. piexifjs operates on this representation internally.
 * Chunked so `String.fromCharCode(...big)` doesn't blow Chrome's argument-
 * count limit on multi-megabyte payloads.
 *
 * Memory note: this allocates a parts array of ~N/32k strings + the joined
 * full-length string + piexifjs's own copy, peaking at roughly 3x the input
 * size in transient memory. Acceptable for 4-8 MiB Strava JPEGs (24 MiB
 * peak); don't naively raise the inline chunk threshold without measuring
 * SW memory under load.
 */
export function bytesToBinaryString(bytes: Uint8Array): string {
	const chunkSize = 0x8000;
	const parts: string[] = [];
	for (let i = 0; i < bytes.length; i += chunkSize) {
		parts.push(String.fromCharCode(...bytes.subarray(i, i + chunkSize)));
	}
	return parts.join('');
}

/**
 * Reverse of {@link bytesToBinaryString}. Every char of a binary string is
 * 0x00-0xff; one above that means text reached piexifjs without being
 * encoded first (see {@link exifText}), and taking its low byte would write
 * a different character into the file. Throws instead, so the caller keeps
 * the original bytes.
 */
export function binaryStringToBytes(s: string): Uint8Array<ArrayBuffer> {
	const out = new Uint8Array(s.length);
	for (let i = 0; i < s.length; i++) {
		const code = s.charCodeAt(i);
		if (code > 0xff) throw new Error('not a binary string');
		out[i] = code;
	}
	return out;
}

/** Longest ImageDescription written, in bytes. */
const MAX_DESCRIPTION_BYTES = 1024;

/**
 * Text as piexifjs needs it: a binary string of its UTF-8 bytes. piexifjs
 * writes one byte per char, so passing "Vožnja" as it is would store the low
 * byte of each code point ("Vo~nja"). EXIF calls the field ASCII, but UTF-8
 * is what phones write and what Apple Photos, Lightroom and exiftool read.
 *
 * Capped at `maxBytes`, cut between characters and ending in "...", so an
 * unusually long caption (Strava allows 2000 characters) can't produce an
 * oversized tag that some parsers handle poorly.
 */
export function exifText(text: string, maxBytes = MAX_DESCRIPTION_BYTES): string {
	let bytes = new TextEncoder().encode(text);
	if (bytes.length > maxBytes) {
		let cut = maxBytes - 3;
		// Back off continuation bytes (10xxxxxx) to the start of a character.
		while (cut > 0 && (bytes[cut]! & 0xc0) === 0x80) cut--;
		bytes = new Uint8Array([...bytes.subarray(0, cut), 0x2e, 0x2e, 0x2e]);
	}
	return bytesToBinaryString(bytes);
}

/**
 * Convert an ISO 8601 timestamp to the EXIF DateTime string format
 * (`YYYY:MM:DD HH:MM:SS`). Accepts inputs with or without trailing `Z` /
 * timezone offset; the offset is dropped (EXIF has no TZ field). Returns
 * null if the input doesn't match the ISO date+time shape - the caller
 * skips the EXIF write in that case rather than emitting garbage.
 */
export function formatExifDate(iso: string): string | null {
	const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})/.exec(iso);
	if (!m) return null;
	return `${m[1]}:${m[2]}:${m[3]} ${m[4]}:${m[5]}:${m[6]}`;
}

/**
 * Inject GPS + caption + software/description EXIF into a JPEG. Returns
 * the rewritten bytes on success, or the original bytes if anything goes
 * wrong - we'd rather ship a photo without metadata than lose the photo
 * entirely.
 *
 * piexifjs operates on binary strings (one JS char per byte). We translate
 * to/from `Uint8Array` at the seam, and text goes in as UTF-8 bytes
 * ({@link exifText}).
 */
export function injectExif(jpegBytes: Uint8Array<ArrayBuffer>, m: PhotoMetadata): Uint8Array<ArrayBuffer> {
	try {
		const zeroth: Record<number, unknown> = {};
		zeroth[piexif.ImageIFD.Software] = 'Strava Bulk Photo Export';
		// Caption goes into ImageDescription (broadly compatible). If we
		// have an activity name AND a caption, prefer the caption since
		// it's user-authored; otherwise fall back to the activity name.
		// We need explicit emptiness checks (not `??`) because trimmed
		// strings can be `''`, which is falsy but not nullish.
		const captionTrimmed = m.caption?.trim() ?? '';
		const activityNameTrimmed = m.activityName?.trim() ?? '';
		const description = captionTrimmed !== '' ? captionTrimmed : activityNameTrimmed;
		if (description !== '') {
			zeroth[piexif.ImageIFD.ImageDescription] = exifText(description);
		}

		const exifObj: ExifObject = { '0th': zeroth };

		// DateTime / DateTimeOriginal / DateTimeDigitized are all in the
		// EXIF format `YYYY:MM:DD HH:MM:SS` (note colons in date, not
		// hyphens). EXIF has no timezone field, so the format encodes
		// "local clock time" - we strip any TZ suffix Strava put on the
		// ISO string. Apple Photos / Lightroom both use these tags to
		// drive the photo timeline, so writing them gets activity photos
		// sorting by activity date instead of export date.
		const exifDate = m.dateTimeOriginal ? formatExifDate(m.dateTimeOriginal) : null;
		if (exifDate) {
			zeroth[piexif.ImageIFD.DateTime] = exifDate;
			exifObj.Exif = {
				[piexif.ExifIFD.DateTimeOriginal]: exifDate,
				[piexif.ExifIFD.DateTimeDigitized]: exifDate,
			};
		}

		// Only build a GPS IFD if we actually have coords. Passing piexifjs
		// an empty GPS object produces a malformed EXIF block on some inputs.
		if (typeof m.lat === 'number' && typeof m.lng === 'number' && Number.isFinite(m.lat) && Number.isFinite(m.lng)) {
			const gps: Record<number, unknown> = {};
			gps[piexif.GPSIFD.GPSLatitudeRef] = m.lat >= 0 ? 'N' : 'S';
			gps[piexif.GPSIFD.GPSLatitude] = piexif.GPSHelper.degToDmsRational(Math.abs(m.lat));
			gps[piexif.GPSIFD.GPSLongitudeRef] = m.lng >= 0 ? 'E' : 'W';
			gps[piexif.GPSIFD.GPSLongitude] = piexif.GPSHelper.degToDmsRational(Math.abs(m.lng));
			exifObj.GPS = gps;
		}

		// Nothing useful to write? Don't bother round-tripping the bytes
		if (Object.keys(zeroth).length === 1 && !exifObj.GPS && !exifObj.Exif) {
			// Only the `Software` tag, which isn't worth a re-encode by itself.
			return jpegBytes;
		}

		const exifBinary = piexif.dump(exifObj);
		const jpegBinary = bytesToBinaryString(jpegBytes);
		const newJpegBinary = piexif.insert(exifBinary, jpegBinary);
		return binaryStringToBytes(newJpegBinary);
	} catch {
		return jpegBytes;
	}
}
