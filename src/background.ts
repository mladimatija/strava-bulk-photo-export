// Background service worker. Handles every cross-origin fetch the content
// script needs (photos + HLS video segments), because in Manifest V3 content
// scripts inherit the host page's CORS context even when host_permissions
// declares the target origin. Service workers run in the extension's own
// origin and DO honor host_permissions, so they can fetch the photo and
// video CDNs without CORS interference.
//
// Two fetch request shapes:
//
//   { type: 'sbpx-fetch-photo', urlCandidates, metadata? }
//      Try each URL in order; first 200 wins. If `metadata` is provided
//      and the response is a JPEG, embed GPS + caption + activity name as
//      EXIF before returning the bytes.
//
//   { type: 'sbpx-fetch-video', masterUrl }
//      Fetch an HLS master playlist, pick the highest-bandwidth variant,
//      fetch all .ts segments, concatenate into a single MPEG-TS file.
//      The output plays in VLC/mpv/QuickTime; remux to .mp4 losslessly
//      with `ffmpeg -i file.ts -c copy file.mp4` if desired.
//
// Payloads are base64-encoded - `chrome.runtime.sendMessage` JSON-
// serializes everything it transports in MV3, so typed arrays don't
// survive the trip (they coerce to plain objects and the receiving Blob
// constructor turns them into literal "[object Object]" strings). base64
// is the only encoding that round-trips cleanly.
//
// `chrome.runtime.sendMessage` also caps a single message at 64 MiB. The
// SW therefore inlines the base64 when the raw payload fits comfortably
// under that ceiling, and otherwise hands back a `transferId` the content
// script polls with `sbpx-read-chunk` to stream the bytes back in pieces.
// See {@link TRANSFERS} below.

import { injectExif, isJpeg, type PhotoMetadata } from './exif.ts';
import { parseM3u8 } from './hls.ts';
import { retryDelayMs, sleep } from './retry.ts';
import { TransferStore } from './transfers.ts';

interface FetchPhotoRequest {
	type: 'sbpx-fetch-photo';
	urlCandidates: string[];
	metadata?: PhotoMetadata;
	/** Names this fetch, so an `sbpx-abort` can stop it. */
	requestId?: string;
}
interface FetchVideoRequest {
	type: 'sbpx-fetch-video';
	masterUrl: string;
	requestId?: string;
}
/** Stop the fetch that was started with this `requestId` (the user clicked Cancel). */
interface AbortRequest {
	type: 'sbpx-abort';
	requestId: string;
}
interface ReadChunkRequest {
	type: 'sbpx-read-chunk';
	transferId: string;
	offset: number;
}
interface ReleaseTransferRequest {
	type: 'sbpx-release-transfer';
	transferId: string;
}
type IncomingRequest = FetchPhotoRequest | FetchVideoRequest | ReadChunkRequest | ReleaseTransferRequest | AbortRequest;

interface FetchPhotoInlineSuccess {
	ok: true;
	kind: 'photo';
	inline: true;
	base64: string;
	mimeType: string;
	fetchedUrl: string;
}
interface FetchPhotoChunkedSuccess {
	ok: true;
	kind: 'photo';
	inline: false;
	transferId: string;
	totalBytes: number;
	mimeType: string;
	fetchedUrl: string;
}
type FetchPhotoSuccess = FetchPhotoInlineSuccess | FetchPhotoChunkedSuccess;

interface FetchVideoInlineSuccess {
	ok: true;
	kind: 'video';
	inline: true;
	base64: string;
	mimeType: string;
	segmentCount: number;
}
interface FetchVideoChunkedSuccess {
	ok: true;
	kind: 'video';
	inline: false;
	transferId: string;
	totalBytes: number;
	mimeType: string;
	segmentCount: number;
}
type FetchVideoSuccess = FetchVideoInlineSuccess | FetchVideoChunkedSuccess;

interface ReadChunkSuccess {
	ok: true;
	base64: string;
	done: boolean;
	/**
	 * Absolute byte offset the next `sbpx-read-chunk` should ask for. Always
	 * `start + chunkSize` capped at `totalBytes`. Lets the content script
	 * pipeline the next request without knowing the SW-internal chunk size
	 * (which can be flipped at runtime via the test override).
	 */
	nextOffset: number;
}
interface ReleaseSuccess {
	ok: true;
}
interface FetchFailure {
	ok: false;
	error: string;
}
type ResponseEnvelope = FetchPhotoSuccess | FetchVideoSuccess | ReadChunkSuccess | ReleaseSuccess | FetchFailure;

function isIncomingRequest(x: unknown): x is IncomingRequest {
	if (typeof x !== 'object' || x === null) return false;
	const t = (x as { type?: unknown }).type;
	return (
		t === 'sbpx-fetch-photo' ||
		t === 'sbpx-fetch-video' ||
		t === 'sbpx-read-chunk' ||
		t === 'sbpx-release-transfer' ||
		t === 'sbpx-abort'
	);
}

// Clicking the extension's toolbar icon opens the options page.
chrome.action.onClicked.addListener(() => {
	void chrome.runtime.openOptionsPage();
});

chrome.runtime.onMessage.addListener((req: unknown, _sender, sendResponse: (resp: ResponseEnvelope) => void) => {
	if (!isIncomingRequest(req)) return false;
	void (async () => {
		try {
			switch (req.type) {
				case 'sbpx-fetch-photo':
					sendResponse(await abortable(req.requestId, (signal) => handlePhotoFetch(req, signal)));
					return;
				case 'sbpx-fetch-video':
					sendResponse(await abortable(req.requestId, (signal) => handleVideoFetch(req, signal)));
					return;
				case 'sbpx-abort':
					IN_FLIGHT.get(req.requestId)?.abort();
					sendResponse({ ok: true });
					return;
				case 'sbpx-read-chunk':
					sendResponse(handleReadChunk(req));
					return;
				case 'sbpx-release-transfer':
					sendResponse(handleReleaseTransfer(req));
					return;
			}
		} catch (e) {
			sendResponse({ ok: false, error: e instanceof Error ? e.message : String(e) });
		}
	})();
	// Keep the channel open until the async sendResponse fires.
	return true;
});

// ---------- Cancelling ----------

/** The fetches under way that were given a `requestId`, each with the means to stop it. */
const IN_FLIGHT = new Map<string, AbortController>();

/**
 * Run a fetch handler so that an `sbpx-abort` naming `requestId` stops it:
 * its network requests are aborted and its waits cut short, instead of the
 * worker downloading the rest of a video nobody is waiting for.
 */
async function abortable(
	requestId: string | undefined,
	run: (signal: AbortSignal) => Promise<ResponseEnvelope>,
): Promise<ResponseEnvelope> {
	const controller = new AbortController();
	if (typeof requestId === 'string') IN_FLIGHT.set(requestId, controller);
	try {
		return await run(controller.signal);
	} finally {
		if (typeof requestId === 'string') IN_FLIGHT.delete(requestId);
	}
}

// ---------- Chunked transfer state ----------

/**
 * Default per-message byte limit. `chrome.runtime.sendMessage` caps the
 * payload at 64 MiB; base64 grows the byte count by 4/3, so 24 MiB raw
 * comes out at ~32 MiB base64 - comfortably under the cap even with the
 * envelope overhead.
 */
const DEFAULT_CHUNK_SIZE = 24 * 1024 * 1024;

const TRANSFERS = new TransferStore();

/**
 * Allow tests to lower the chunk threshold so the chunked path can be
 * exercised with a small fixture instead of a 24 MiB payload.
 *
 *   self.__sbpx_chunk_size_override = 256;
 *
 * Read at every response build so a test can flip it on, run, flip it off.
 */
function getChunkSize(): number {
	const o = (globalThis as { __sbpx_chunk_size_override?: number }).__sbpx_chunk_size_override;
	return typeof o === 'number' && o > 0 ? o : DEFAULT_CHUNK_SIZE;
}

/** Said when the store stayed full for the whole wait. */
const NO_ROOM: FetchFailure = {
	ok: false,
	error: 'Too many large downloads at once (other Strava tabs?). Wait for them to finish, then try again.',
};

/** How long a fetched payload waits for room in the store, and how often it looks. */
const ROOM_WAIT_MS = 60_000;
const ROOM_POLL_MS = 500;

/**
 * Hold `bytes` for the content script to drain, waiting for room if the
 * store is full of other downloads' payloads (another tab's, usually).
 * The wait happens here, with the bytes in hand: answering "busy" and having
 * the content script ask again would download the whole file once more per
 * attempt. Null if there is still no room after a minute.
 */
async function stashWhenRoom(bytes: Uint8Array, signal: AbortSignal): Promise<string | null> {
	const deadline = Date.now() + ROOM_WAIT_MS;
	for (;;) {
		const transferId = TRANSFERS.stash(bytes);
		if (transferId !== null) {
			scheduleTransferGc();
			return transferId;
		}
		if (Date.now() >= deadline) return null;
		await sleep(ROOM_POLL_MS, signal);
		signal.throwIfAborted();
	}
}

/**
 * Build the right response envelope for a finished fetch. Inline if the
 * bytes fit in one message; otherwise stash them under a new transferId
 * for the content script to drain in chunks.
 */
async function buildPhotoResponse(
	bytes: Uint8Array,
	mimeType: string,
	fetchedUrl: string,
	signal: AbortSignal,
): Promise<FetchPhotoInlineSuccess | FetchPhotoChunkedSuccess | FetchFailure> {
	if (bytes.length <= getChunkSize()) {
		return { ok: true, kind: 'photo', inline: true, base64: bytesToBase64(bytes), mimeType, fetchedUrl };
	}
	const transferId = await stashWhenRoom(bytes, signal);
	if (transferId === null) return NO_ROOM;
	return { ok: true, kind: 'photo', inline: false, transferId, totalBytes: bytes.length, mimeType, fetchedUrl };
}

async function buildVideoResponse(
	bytes: Uint8Array,
	mimeType: string,
	segmentCount: number,
	signal: AbortSignal,
): Promise<FetchVideoInlineSuccess | FetchVideoChunkedSuccess | FetchFailure> {
	if (bytes.length <= getChunkSize()) {
		return { ok: true, kind: 'video', inline: true, base64: bytesToBase64(bytes), mimeType, segmentCount };
	}
	const transferId = await stashWhenRoom(bytes, signal);
	if (transferId === null) return NO_ROOM;
	return { ok: true, kind: 'video', inline: false, transferId, totalBytes: bytes.length, mimeType, segmentCount };
}

let gcScheduled = false;
/**
 * Periodically prune expired transfers. Cheap: O(map size) once a minute,
 * and the map is empty whenever no large payload is in flight.
 */
function scheduleTransferGc(): void {
	if (gcScheduled) return;
	gcScheduled = true;
	setTimeout(() => {
		gcScheduled = false;
		TRANSFERS.prune();
		if (TRANSFERS.size > 0) scheduleTransferGc();
	}, 60 * 1000);
}

function handleReadChunk(req: ReadChunkRequest): ReadChunkSuccess | FetchFailure {
	const chunk = TRANSFERS.read(req.transferId, req.offset, getChunkSize());
	// MV3 service workers can be evicted between messages; when that happens
	// mid-drain the held bytes are gone and the content script's only safe
	// recovery is a full reload (the inline-or-stash decision was made by a
	// now-dead SW instance, so re-asking for the same transferId can't work).
	if (!chunk)
		return {
			ok: false,
			error: 'Download transfer lost (extension service worker was restarted). Reload the page and try again.',
		};
	return { ok: true, base64: bytesToBase64(chunk.slice), done: chunk.done, nextOffset: chunk.nextOffset };
}

function handleReleaseTransfer(req: ReleaseTransferRequest): ReleaseSuccess {
	TRANSFERS.release(req.transferId);
	return { ok: true };
}

// ---------- Network helpers ----------

/**
 * Retry on transient HTTP statuses (429 + 5xx) and network errors.
 * 4xx responses pass straight through so the caller can try the next
 * URL candidate (the bare → sized photo fallback relies on seeing 404s).
 * An aborted `signal` ends it at once, with the fetch's AbortError.
 *
 * Defaults: one retry, after 500 ms - or after the response's Retry-After
 * when it has one (1-60 s).
 */
async function fetchWithRetry(
	url: string,
	signal: AbortSignal,
	{ retries = 1, baseDelayMs = 500 }: { retries?: number; baseDelayMs?: number } = {},
): Promise<Response> {
	for (let attempt = 0; ; attempt++) {
		let delayMs = baseDelayMs * 2 ** attempt;
		try {
			const res = await fetch(url, { credentials: 'omit', signal });
			if (res.ok || (res.status !== 429 && res.status < 500) || attempt >= retries) return res;
			// The CDN says when to come back: wait that long, not our guess.
			delayMs = retryDelayMs(res, attempt, baseDelayMs);
		} catch (e) {
			if (signal.aborted || attempt >= retries) throw e;
		}
		await sleep(delayMs, signal);
		signal.throwIfAborted();
	}
}

// ---------- Photo fetch ----------

async function handlePhotoFetch(req: FetchPhotoRequest, signal: AbortSignal): Promise<ResponseEnvelope> {
	let lastError = 'no candidates';
	for (const url of req.urlCandidates) {
		try {
			const res = await fetchWithRetry(url, signal);
			if (!res.ok) {
				lastError = `HTTP ${res.status}`;
				continue;
			}
			const blob = await res.blob();
			const buf = await blob.arrayBuffer();
			let bytes = new Uint8Array(buf);
			// Trust the server's MIME if it gave us a non-empty one; otherwise
			// sniff the first 4 bytes; otherwise punt to octet-stream. We
			// can't use `??` for blob.type because the fallback condition is
			// "empty string", not "null/undefined".
			const sniffed = guessMimeFromBytes(bytes.subarray(0, 4));
			const mimeType = blob.type !== '' ? blob.type : (sniffed ?? 'application/octet-stream');
			// Only attempt EXIF injection on real JPEGs. piexifjs silently
			// produces a broken file if you hand it PNG/HEIC/etc.
			if (req.metadata && isJpeg(bytes.subarray(0, 3))) {
				bytes = injectExif(bytes, req.metadata);
			}
			return await buildPhotoResponse(bytes, mimeType, url, signal);
		} catch (e) {
			// Cancelled: the next candidate isn't wanted either.
			if (signal.aborted) throw e;
			lastError = e instanceof Error ? e.message : String(e);
		}
	}
	return { ok: false, error: lastError };
}

function guessMimeFromBytes(firstBytes: Uint8Array): string | null {
	if (isJpeg(firstBytes)) return 'image/jpeg';
	if (firstBytes[0] === 0x89 && firstBytes[1] === 0x50 && firstBytes[2] === 0x4e && firstBytes[3] === 0x47)
		return 'image/png';
	if (firstBytes[0] === 0x47 && firstBytes[1] === 0x49 && firstBytes[2] === 0x46) return 'image/gif';
	if (firstBytes[0] === 0x52 && firstBytes[1] === 0x49 && firstBytes[2] === 0x46 && firstBytes[3] === 0x46)
		return 'image/webp';
	return null;
}

// ---------- HLS video fetch ----------

async function handleVideoFetch(req: FetchVideoRequest, signal: AbortSignal): Promise<ResponseEnvelope> {
	const { bytes, segmentCount } = await fetchHls(req.masterUrl, signal);
	return await buildVideoResponse(bytes, 'video/mp2t', segmentCount, signal);
}

/**
 * Download an HLS stream as a single MPEG-TS blob:
 *   1. Fetch the playlist Strava points us at.
 *   2. If it's a master playlist, pick the highest-bandwidth variant and
 *      fetch THAT playlist.
 *   3. Fetch every `.ts` segment, concatenate them in order.
 *
 * The output container is MPEG-TS (`video/mp2t`). Most desktop video players
 * (VLC, mpv, QuickTime with the right extension) play this directly;
 * `ffmpeg -i out.ts -c copy out.mp4` is a lossless remux to MP4.
 */
async function fetchHls(
	initialUrl: string,
	signal: AbortSignal,
): Promise<{ bytes: Uint8Array<ArrayBuffer>; segmentCount: number }> {
	const firstRes = await fetchWithRetry(initialUrl, signal);
	if (!firstRes.ok) throw new Error(`HTTP ${firstRes.status}`);
	const firstText = await firstRes.text();
	let parsed = parseM3u8(firstText, initialUrl);

	if (parsed.variants.length > 0 && parsed.segments.length === 0) {
		// Master playlist - resolve to a media playlist.
		const best = parsed.variants.reduce((a, b) => (a.bandwidth >= b.bandwidth ? a : b));
		const mediaRes = await fetchWithRetry(best.url, signal);
		if (!mediaRes.ok) throw new Error(`HTTP ${mediaRes.status}`);
		const mediaText = await mediaRes.text();
		parsed = parseM3u8(mediaText, best.url);
	}

	if (parsed.segments.length === 0) {
		throw new Error('no HLS segments found');
	}

	// Fetch all segments in parallel with a small concurrency cap so a
	// minute-long video at ~6 s segments doesn't pay 10× the round-trip
	// time it has to. Pre-sized array + indexed writes preserve playback
	// order regardless of completion order; a single shared cursor feeds
	// the workers so we don't burn workers on already-claimed segments.
	const totalSegments = parsed.segments.length;
	const chunks: Uint8Array[] = new Array<Uint8Array>(totalSegments);
	const segmentConcurrency = Math.min(4, totalSegments);
	let segmentCursor = 0;
	// One failed segment fails the video, so the other workers' requests are
	// stopped with it rather than left to fetch the rest for nothing. `group`
	// also ends when the caller's signal does.
	const group = new AbortController();
	const onAbort = (): void => group.abort(signal.reason);
	signal.addEventListener('abort', onAbort, { once: true });
	if (signal.aborted) onAbort();
	try {
		await Promise.all(
			Array.from({ length: segmentConcurrency }, async () => {
				while (segmentCursor < totalSegments) {
					group.signal.throwIfAborted();
					const i = segmentCursor++;
					const url = parsed.segments[i]!;
					const res = await fetchWithRetry(url, group.signal);
					if (!res.ok) throw new Error(`segment HTTP ${res.status}`);
					const buf = await res.arrayBuffer();
					chunks[i] = new Uint8Array(buf);
				}
			}),
		);
	} catch (e) {
		group.abort();
		throw e;
	} finally {
		signal.removeEventListener('abort', onAbort);
	}
	let total = 0;
	for (const c of chunks) total += c.byteLength;
	const merged = new Uint8Array(total);
	let offset = 0;
	for (const c of chunks) {
		merged.set(c, offset);
		offset += c.byteLength;
	}
	return { bytes: merged, segmentCount: parsed.segments.length };
}

// ---------- base64 helpers ----------

/**
 * Encode a Uint8Array as base64 using `btoa` on a binary string. We chunk
 * the conversion because `String.fromCharCode(...verylargearray)` blows
 * Chrome's argument-count limit on multi-megabyte payloads.
 */
function bytesToBase64(bytes: Uint8Array): string {
	const chunkSize = 0x8000;
	const parts: string[] = [];
	for (let i = 0; i < bytes.length; i += chunkSize) {
		parts.push(String.fromCharCode(...bytes.subarray(i, i + chunkSize)));
	}
	return btoa(parts.join(''));
}
