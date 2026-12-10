// The smallest JPEG piexifjs will take: SOI, a JFIF APP0 segment, an empty
// scan and EOI. No picture in it - the tests only care about its metadata.

import piexif from 'piexifjs';

const BYTES = [
	0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00,
	0x00, 0xff, 0xda, 0x00, 0x02, 0xff, 0xd9,
];

export function minimalJpeg(): Uint8Array<ArrayBuffer> {
	return new Uint8Array(BYTES);
}

type ExifDict = ReturnType<typeof piexif.load>;

/** The EXIF of a JPEG, as piexifjs reads it. */
export function readExif(jpeg: Uint8Array): ExifDict {
	return piexif.load(Buffer.from(jpeg).toString('binary'));
}

/** `jpeg` with `exif` as its EXIF block, replacing any it had. */
export function withExif(jpeg: Uint8Array, exif: Parameters<typeof piexif.dump>[0]): Uint8Array<ArrayBuffer> {
	const out = piexif.insert(piexif.dump(exif), Buffer.from(jpeg).toString('binary'));
	return new Uint8Array(Buffer.from(out, 'binary'));
}

/** A text tag as written by `exifText`: UTF-8 bytes, one per char. */
export function exifString(value: unknown): string {
	return Buffer.from(String(value), 'binary').toString('utf8');
}
