// Media discovery + bulk download for Strava activity photos and (optionally)
// videos.
//
// Discovery: fetch `/activities/<id>` and parse Strava's embedded React
// props blob to get a structured list of media items - URLs, GPS coords,
// captions, photo/video distinction, etc. Falls back to a regex sweep
// across the raw HTML if the structured parse misses (covers A/B test
// buckets, partial JSON blobs).
//
// Downloading: all cross-origin fetches happen in the extension's service
// worker (see src/background.ts). MV3 content scripts inherit the host
// page's CORS context even with host_permissions, so the page-context
// code here only handles discovery and progress orchestration. The SW
// also injects EXIF metadata into JPEGs and concatenates HLS .ts segments
// into a single video file before sending bytes back.

import JSZip from 'jszip';
import { localDate } from './dates.ts';
import { dbg, stashLastMedia, stashLastResponse } from './debug.ts';
import { parseActivityMedia, urlCandidates } from './discovery.ts';
import { retryDelayMs, sleep } from './retry.ts';
import { loadFilenameTemplate, loadSavedMediaIds, markMediaIdsSaved } from './storage.ts';
import { applyFilenameTemplate, sanitizeFilename, uniquePath } from './zip-paths.ts';
import type { ActivityRow, BulkResult, DownloadOptions, MediaRef, ProgressCallback } from './types.ts';

/** Retry a throttled (HTTP 429) activity page at most this many times before giving up on it. */
const MAX_THROTTLE_RETRIES = 3;
/** First wait when Strava throttles without saying for how long; doubles each time. */
const THROTTLE_BACKOFF_MS = 5000;

/**
 * The pause shared by the page requests of one run: once Strava throttles
 * one request the others would hit the same limit, so nobody fetches before
 * `resumeAt`.
 */
export interface Throttle {
	resumeAt: number;
}

/**
 * Fetch an activity page, waiting out Strava's rate limit: a 429 pauses
 * everything sharing `throttle` for Strava's Retry-After, then the request
 * is retried - up to {@link MAX_THROTTLE_RETRIES} times, after which the 429
 * is returned like any other response.
 */
async function fetchActivityPage(
	url: string,
	throttle: Throttle,
	signal?: AbortSignal,
	onProgress?: ProgressCallback,
): Promise<Response> {
	for (let attempt = 0; ; attempt++) {
		const wait = throttle.resumeAt - Date.now();
		if (wait > 0) await sleep(wait, signal);
		const res = await fetch(url, { method: 'GET', credentials: 'same-origin', redirect: 'follow', signal });
		if (res.status !== 429 || attempt >= MAX_THROTTLE_RETRIES) return res;
		const delayMs = retryDelayMs(res, attempt, THROTTLE_BACKOFF_MS);
		throttle.resumeAt = Math.max(throttle.resumeAt, Date.now() + delayMs);
		onProgress?.({ stage: 'throttled', seconds: Math.ceil(delayMs / 1000) });
	}
}

/**
 * Discover every media item attached to a given activity.
 *
 * Returns photos and videos in the order they appear in Strava's JSON.
 * Callers that only want photos should filter on `mediaType === 'photo'`.
 *
 * HTTP / network errors throw; the caller treats per-activity discovery
 * failures as recoverable.
 */
export async function discoverMediaForActivity(
	activity: ActivityRow,
	signal?: AbortSignal,
	throttle: Throttle = { resumeAt: 0 },
	onProgress?: ProgressCallback,
): Promise<MediaRef[]> {
	const url = `/activities/${activity.id}`;
	dbg('fetch', url);
	const res = await fetchActivityPage(url, throttle, signal, onProgress);
	dbg('  status', res.status, 'final url', res.url);
	const html = await res.text();
	dbg('  response bytes', html.length);
	stashLastResponse(html);
	if (!res.ok) throw new Error(`HTTP ${res.status}`);

	const refs = parseActivityMedia(html, activity);
	dbg('  discovered', refs.length, 'media items');
	stashLastMedia(refs);
	return refs;
}

/**
 * Back-compat alias used by older code paths and tests. Returns ONLY
 * photos; videos are filtered out.
 */
export async function discoverPhotosForActivity(activity: ActivityRow): Promise<MediaRef[]> {
	const all = await discoverMediaForActivity(activity);
	return all.filter((m) => m.mediaType === 'photo');
}

// ---------- Service-worker proxy helpers ----------

// Two-shape success envelope. `chrome.runtime.sendMessage` JSON-serializes
// in MV3 (so typed arrays don't survive) AND caps a single message at
// 64 MiB. The SW therefore inlines small payloads as base64 and hands
// back a `transferId` for anything larger; we drain the bytes in chunks.
interface FetchInlineSuccess {
	ok: true;
	kind: 'photo' | 'video';
	inline: true;
	base64: string;
	mimeType: string;
}
interface FetchChunkedSuccess {
	ok: true;
	kind: 'photo' | 'video';
	inline: false;
	transferId: string;
	totalBytes: number;
	mimeType: string;
}
interface ReadChunkSuccess {
	ok: true;
	base64: string;
	done: boolean;
	/** Absolute byte offset the NEXT `sbpx-read-chunk` request should ask for. */
	nextOffset: number;
}
type FetchSuccess = FetchInlineSuccess | FetchChunkedSuccess;
type FetchResponse = FetchSuccess | { ok: false; error: string; busy?: true };
type ReadChunkResponse = ReadChunkSuccess | { ok: false; error: string };

/**
 * Decode a base64 string to a Uint8Array, the inverse of bytesToBase64 in
 * the SW. Pinned to `Uint8Array<ArrayBuffer>` so the result satisfies
 * `Blob`'s `BufferSource` constraint under TS 6's stricter generics
 * (which exclude `SharedArrayBuffer`-backed views from BlobPart).
 */
function base64ToBytes(base64: string): Uint8Array<ArrayBuffer> {
	const binStr = atob(base64);
	const bytes = new Uint8Array(binStr.length);
	for (let i = 0; i < binStr.length; i++) bytes[i] = binStr.charCodeAt(i);
	return bytes;
}

/**
 * Materialize a SW response into a Blob.
 *
 * Inline path: a single base64 decode → Blob. Chunked path: drain the SW
 * in slices, pipelining the next chunk's request before decoding the
 * current one so we never block the SW round-trip on the CPU work of a
 * base64 decode. For a 100 MiB video (~4 chunks at 24 MiB each) that
 * roughly halves the effective transport overhead.
 *
 * However the drain ends - done, a failed chunk, a lost worker - the
 * transfer is released, so the SW reclaims its held bytes at once instead
 * of waiting out the 5-minute TTL.
 */
async function materializeBlob(res: FetchSuccess): Promise<Blob> {
	if (res.inline) {
		return new Blob([base64ToBytes(res.base64)], { type: res.mimeType });
	}
	const readChunk = (offset: number): Promise<ReadChunkResponse | undefined> =>
		chrome.runtime.sendMessage({ type: 'sbpx-read-chunk', transferId: res.transferId, offset });
	const parts: Uint8Array<ArrayBuffer>[] = [];
	try {
		// Prime the pipeline with the first request, then on each iteration
		// dispatch the next request BEFORE decoding the current chunk's bytes.
		let pending = readChunk(0);
		while (true) {
			const chunk = await pending;
			if (!chunk) throw new Error('Extension service worker unavailable - try reloading the page.');
			if (!chunk.ok) throw new Error(chunk.error);
			if (!chunk.done) pending = readChunk(chunk.nextOffset);
			parts.push(base64ToBytes(chunk.base64));
			if (chunk.done) break;
		}
	} finally {
		// The SW releases a transfer itself when its last chunk is read, so
		// this matters on the other paths. Fire-and-forget: a failure here
		// (the worker is gone, and its transfers with it) changes nothing.
		void releaseTransfer(res.transferId);
	}
	return new Blob(parts, { type: res.mimeType });
}

function releaseTransfer(transferId: string): Promise<void> {
	return sendQuietly({ type: 'sbpx-release-transfer', transferId });
}

/** How long to wait before asking again when the SW's transfer store is full. */
const BUSY_RETRY_MS = 2000;
/** How many times to ask again (a minute in all) before reporting the item as failed. */
const MAX_BUSY_RETRIES = 30;

/**
 * Ask the SW for a photo or video and turn its answer into a Blob. Throws on
 * failure. "Busy" isn't one: the SW holds large payloads for other downloads
 * (another tab's, usually) and has no room for this one yet, so we wait and
 * ask again.
 */
async function fetchViaWorker(message: object, signal?: AbortSignal): Promise<Blob> {
	for (let attempt = 0; ; attempt++) {
		signal?.throwIfAborted();
		const res = await askWorker(message, signal);
		if (!res) throw new Error('Extension service worker unavailable - try reloading the page.');
		if (res.ok) return await materializeBlob(res);
		if (!res.busy || attempt >= MAX_BUSY_RETRIES) throw new Error(res.error);
		await sleep(BUSY_RETRY_MS, signal);
	}
}

/**
 * Send the SW a fetch request and wait for its answer - or for `signal`:
 * on Cancel this rejects at once with the signal's AbortError rather than
 * when the SW is done, and tells the SW to stop the fetch (a video is many
 * requests, and it would otherwise download the rest for nobody).
 */
function askWorker(message: object, signal?: AbortSignal): Promise<FetchResponse | undefined> {
	const requestId = crypto.randomUUID();
	// Annotate at the declaration so typescript-eslint's no-unsafe-assignment
	// is happy - bare `chrome.runtime.sendMessage(…)` returns `Promise<any>`.
	const answer: Promise<FetchResponse | undefined> = chrome.runtime.sendMessage({ ...message, requestId });
	if (!signal) return answer;
	return new Promise((resolve, reject) => {
		const onAbort = (): void => {
			void sendQuietly({ type: 'sbpx-abort', requestId });
			// The abort may reach the SW after it finished: if what it then
			// answers is a held transfer, nobody will drain it - release it.
			void answer.then(
				(late) => {
					if (late?.ok && !late.inline) void releaseTransfer(late.transferId);
				},
				() => undefined,
			);
			reject(signal.reason as Error);
		};
		signal.addEventListener('abort', onAbort, { once: true });
		answer.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
	});
}

/** Send the SW a message whose answer, or failure, doesn't matter. */
async function sendQuietly(message: object): Promise<void> {
	try {
		await chrome.runtime.sendMessage(message);
	} catch {
		/* the worker is gone, and whatever the message was about with it */
	}
}

/**
 * Fetch a photo (with URL fallback + EXIF injection) through the SW.
 * Throws on failure; returns the bytes as a Blob.
 */
function fetchPhotoViaWorker(
	url: string,
	metadata: { lat?: number; lng?: number; caption?: string; activityName?: string; dateTimeOriginal?: string },
	signal?: AbortSignal,
): Promise<Blob> {
	return fetchViaWorker({ type: 'sbpx-fetch-photo', urlCandidates: urlCandidates(url), metadata }, signal);
}

/**
 * Fetch an HLS video (master .m3u8 → media playlist → segments →
 * concatenate) through the SW. Returns a Blob with `video/mp2t` MIME.
 */
function fetchVideoViaWorker(masterUrl: string, signal?: AbortSignal): Promise<Blob> {
	return fetchViaWorker({ type: 'sbpx-fetch-video', masterUrl }, signal);
}

// ---------- Bulk download orchestration ----------

/** Tell the browser to download a Blob with our chosen filename. */
function downloadBlob(filename: string, blob: Blob): void {
	const url = URL.createObjectURL(blob);
	const a = document.createElement('a');
	a.href = url;
	a.download = filename;
	document.body.appendChild(a);
	a.click();
	a.remove();
	setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** Final result of a bulk run, plus the counts split by media type. */
export interface BulkResultDetailed extends BulkResult {
	photos: number;
	videos: number;
}

/**
 * Bulk download orchestrator. Discovers media across the selected
 * activities, fetches each item via the service worker, zips, and emits
 * the zip via a synthetic anchor click.
 *
 * Progress events fire as `{ stage: 'discovering' | 'downloading' | 'zipping' }`
 * exactly as before; the `downloading` counter spans both photos and
 * videos when `includeVideos` is true.
 *
 * Resolves with detailed per-kind counts. Returns `{ ok: 0, … }` when
 * no media was found (UI surfaces a "nothing found" warning).
 * Throws only if every fetched item failed.
 */
export async function downloadBulkPhotos(
	activities: ActivityRow[],
	{ includeVideos = false, onProgress, signal, forceFresh = false }: DownloadOptions = {},
): Promise<BulkResultDetailed> {
	if (activities.length === 0) return { ok: 0, photos: 0, videos: 0, activities: 0, failed: [], skippedHistory: 0 };

	// Load the saved-history set in parallel with discovery - it's a
	// single round-trip to chrome.storage.local that almost always
	// finishes before discovery's first /activities/<id> fetch. When
	// forceFresh is true we skip the storage read entirely so the bulk
	// run touches no metadata at all.
	const savedHistoryPromise: Promise<Set<string>> = forceFresh ? Promise.resolve(new Set()) : loadSavedMediaIds();
	// The filename template lives in chrome.storage.sync. Load it in
	// parallel with everything else; the value is rendered per-item just
	// before the zip add so a misconfigured template doesn't make us
	// drop fetched bytes on the floor.
	const filenameTemplatePromise: Promise<string> = loadFilenameTemplate();

	// Phase 1: discover. Parallel with a small concurrency cap and a
	// pre-sized result array so the final order matches the user's row
	// order in the table (which the per-activity directory naming inside
	// the zip relies on). Per-activity errors stay silent, so one 404 in
	// a 50-activity run doesn't surface as a failure; AbortError from
	// the signal does propagate.
	onProgress?.({ stage: 'discovering', completed: 0, total: activities.length });
	const perActivityItems: MediaRef[][] = new Array<MediaRef[]>(activities.length);
	const discoverConcurrency = Math.min(3, activities.length);
	let discoverCursor = 0;
	const throttle: Throttle = { resumeAt: 0 };
	let discovered = 0;
	await Promise.all(
		Array.from({ length: discoverConcurrency }, async () => {
			while (discoverCursor < activities.length) {
				signal?.throwIfAborted();
				const i = discoverCursor++;
				const activity = activities[i]!;
				try {
					const items = (await discoverMediaForActivity(activity, signal, throttle, onProgress)).filter(
						(m) => m.mediaType === 'photo' || includeVideos,
					);
					perActivityItems[i] = items;
				} catch (e) {
					if ((e as Error)?.name === 'AbortError') throw e;
					perActivityItems[i] = [];
				}
				discovered++;
				onProgress?.({ stage: 'discovering', completed: discovered, total: activities.length });
			}
		}),
	);

	// Wait for the saved-history read to land before filtering. This
	// almost always resolved during discovery's first network round-trip
	// but the await keeps the contract obvious - we never start
	// downloading until we know what to skip.
	const savedHistory = await savedHistoryPromise;
	const filenameTemplate = await filenameTemplatePromise;

	const allMedia: MediaRef[] = [];
	const contributingActivities = new Set<string>();
	let skippedHistory = 0;
	for (let i = 0; i < perActivityItems.length; i++) {
		const items = perActivityItems[i] ?? [];
		if (items.length === 0) continue;
		const fresh: MediaRef[] = [];
		for (const item of items) {
			if (savedHistory.has(item.mediaId)) {
				skippedHistory++;
			} else {
				fresh.push(item);
			}
		}
		if (fresh.length > 0) {
			contributingActivities.add(activities[i]!.id);
			allMedia.push(...fresh);
		}
	}

	if (allMedia.length === 0) {
		return { ok: 0, photos: 0, videos: 0, activities: 0, failed: [], skippedHistory };
	}

	// Phase 2: download.
	const total = allMedia.length;
	const zip = new JSZip();
	const failed: BulkResultDetailed['failed'] = [];
	// Track which items actually landed in the zip so we can persist them
	// to chrome.storage.local after the run finishes. We mark items as
	// saved only AFTER the zip emits successfully, not per-item, so a
	// run that throws on zip generation doesn't leave history entries
	// claiming success.
	const succeededItems: { mediaId: string; activityId: string }[] = [];
	// Index activities by id so the per-item lookup in the download loop is
	// O(1) instead of O(activities). Matters for runs in the 50-activity /
	// 200-photo range where a `find` per item would be 10k comparisons.
	const activityById = new Map(activities.map((a) => [a.id, a] as const));
	// Paths already in the zip, so no file replaces another (see uniquePath).
	const usedPaths = new Set<string>();
	let completed = 0;
	let photoCount = 0;
	let videoCount = 0;
	onProgress?.({ stage: 'downloading', completed, total });

	// Four items at a time, but only one of them a video: the SW builds a
	// whole video in memory before handing it over, and two at once could
	// fill its transfer store and fail each other. Videos queue behind
	// `videoTurn`; the workers waiting on it leave the others to the photos.
	let videoTurn: Promise<unknown> = Promise.resolve();
	const fetchVideoInTurn = (url: string): Promise<Blob> => {
		const fetched = videoTurn.then(() => fetchVideoViaWorker(url, signal));
		videoTurn = fetched.catch(() => undefined);
		return fetched;
	};
	const concurrency = 4;
	let cursor = 0;
	await Promise.all(
		Array.from({ length: concurrency }, async () => {
			while (cursor < total) {
				signal?.throwIfAborted();
				const i = cursor++;
				const item = allMedia[i]!;
				const activity = activityById.get(item.activityId);
				const activityName = activity?.name;
				try {
					const blob =
						item.mediaType === 'video'
							? await fetchVideoInTurn(item.url)
							: await fetchPhotoViaWorker(
									item.url,
									{
										lat: item.lat,
										lng: item.lng,
										caption: item.caption,
										activityName,
										dateTimeOriginal: item.dateTimeOriginal,
									},
									signal,
								);
					// No `await` between choosing the path and adding the file, so two
					// workers can't pick the same one.
					const path = uniquePath(sanitizeFilename(applyFilenameTemplate(filenameTemplate, item, activity)), usedPaths);
					zip.file(path, blob);
					succeededItems.push({ mediaId: item.mediaId, activityId: item.activityId });
					if (item.mediaType === 'video') videoCount++;
					else photoCount++;
				} catch (e) {
					if ((e as Error)?.name === 'AbortError') throw e;
					const message = e instanceof Error ? e.message : String(e);
					failed.push({ activityId: item.activityId, mediaUrl: item.url, reason: message });
				}
				completed++;
				onProgress?.({ stage: 'downloading', completed, total });
			}
		}),
	);

	// Final abort check before we commit to zip generation. If an abort
	// fires here the in-memory `zip` object falls out of scope unreferenced -
	// `generateAsync` never runs, so no archive bytes ever reach `downloadBlob`,
	// and `markMediaIdsSaved` (below) is similarly skipped. The user sees a
	// "Cancelled." status and a re-run picks up where they stopped.
	signal?.throwIfAborted();
	const successCount = total - failed.length;
	if (successCount === 0) {
		throw new Error(`All ${total} downloads failed. First error: ${failed[0]?.reason ?? 'unknown'}`);
	}

	// Phase 3: zip + emit.
	onProgress?.({ stage: 'zipping' });
	const blob = await zip.generateAsync({
		type: 'blob',
		// Photos and videos are already compressed; store-only is faster
		// and yields the same output size as DEFLATE within rounding.
		compression: 'STORE',
	});
	// Filename rules:
	//   - one activity contributed     →  strava_media_<activity-id>.zip
	//   - many activities, photos only →  strava_photos_<date>.zip
	//   - many activities, with videos →  strava_media_<date>.zip
	let filename: string;
	if (contributingActivities.size === 1) {
		const [onlyId] = contributingActivities;
		filename = `strava_media_${onlyId}.zip`;
	} else {
		const date = localDate();
		filename = videoCount > 0 ? `strava_media_${date}.zip` : `strava_photos_${date}.zip`;
	}
	downloadBlob(filename, blob);
	// If chrome.storage is unavailable we silently lose history for these
	// items, which is no worse than the pre-history behaviour.
	void markMediaIdsSaved(succeededItems);
	return {
		ok: successCount,
		photos: photoCount,
		videos: videoCount,
		activities: contributingActivities.size,
		failed,
		skippedHistory,
	};
}
