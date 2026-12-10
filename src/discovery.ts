// Media discovery: turning the HTML of a Strava activity page into the list
// of photos and videos attached to it. Nothing here touches the network or
// the extension APIs, so it runs under Node for the unit tests.
//
// Strava embeds activity-level media as a JSON array inside an HTML attribute
// (the React props of the photo gallery). The DOM path parses that directly;
// a scan of the raw HTML covers pages that embed the JSON elsewhere.

import { dbg } from './debug.ts';
import type { ActivityRow, MediaRef } from './types.ts';

// ---------- URL classification ----------

/**
 * CloudFront host that serves Strava activity photos.
 *
 *   - `dgtzuqphqg23d.cloudfront.net` - activity photos.
 *   - `d35tn3x5zm6xrc.cloudfront.net` - video thumbnails + HLS streams
 *     (used by the video flow; not a "photo" host per se, but we'll
 *     accept thumbnails on this CDN).
 *   - `d3nn82uaxijpm6.cloudfront.net` - static assets (CSS, JS, icons).
 *     EXPLICITLY excluded.
 *   - `dgalywyr863hv.cloudfront.net` - athlete profile pictures.
 *     EXPLICITLY excluded.
 *
 * Manifest `host_permissions` must include any host we plan to fetch from.
 */
const PHOTO_HOSTS = ['dgtzuqphqg23d.cloudfront.net'] as const;
const VIDEO_HOSTS = ['d35tn3x5zm6xrc.cloudfront.net'] as const;

/** Trailing size suffix like `-768x768.jpg` or `-2048x2048` (no extension). */
const SIZE_SUFFIX_RE = /-(\d+)x(\d+)(\.[a-z0-9]+)?$/i;

export function isPhotoCdnUrl(url: string): boolean {
	try {
		return (PHOTO_HOSTS as readonly string[]).includes(new URL(url).host);
	} catch {
		return false;
	}
}
export function isVideoCdnUrl(url: string): boolean {
	try {
		return (VIDEO_HOSTS as readonly string[]).includes(new URL(url).host);
	} catch {
		return false;
	}
}

/** Guess a file extension from a URL's pathname. Defaults to `jpg`. */
function extensionFromUrl(url: string, fallback = 'jpg'): string {
	try {
		const m = /\.([a-z0-9]+)$/i.exec(new URL(url).pathname);
		return (m?.[1] ?? fallback).toLowerCase();
	} catch {
		return fallback;
	}
}

/** Normalize an empty string to `undefined`. Used for trimmed Strava captions. */
function emptyToUndefined(s: string | undefined): string | undefined {
	return s === undefined || s === '' ? undefined : s;
}

/**
 * Strip the `-WxH` size suffix from a photo URL. Strava's photo CDN often
 * (but not always) serves the original-resolution upload at the bare URL.
 * If the bare URL 404s the service worker falls back to the sized URL
 * automatically.
 */
export function stripSizeSuffix(url: string): string {
	try {
		const u = new URL(url);
		const stripped = u.pathname.replace(SIZE_SUFFIX_RE, '$3');
		return `${u.origin}${stripped}${u.search}${u.hash}`;
	} catch {
		return url;
	}
}

/**
 * Build the candidate URL list the service worker should try in order.
 * `bare URL` first (the best chance at original-resolution upload); page-URL
 * fallback last, so we always get *something* even if Strava never serves
 * a bare URL on this account.
 */
export function urlCandidates(pageUrl: string): string[] {
	const bare = stripSizeSuffix(pageUrl);
	return bare !== pageUrl ? [bare, pageUrl] : [pageUrl];
}

// ---------- Discovery: parse Strava's embedded JSON ----------

/**
 * Strava embeds activity-level photo data as a JSON array inside an HTML
 * attribute on the activity page (the React props for the photo gallery
 * component). This is the canonical shape we look for:
 *
 *   [{
 *      photo_id: "9F069920-…",
 *      id:        11370227372,
 *      media_type: 1,                            // 1 = photo, 2 = video
 *      activity_id: 18437723885,
 *      thumbnail: "https://…cloudfront.net/<hash>-2048x1152.jpg",
 *      large:     "https://…cloudfront.net/<hash>-2048x1152.jpg",
 *      video:     null,                          // .m3u8 URL for videos
 *      lat:       45.95981…,
 *      lng:       16.24295…,
 *      caption_escaped: "",
 *      dimensions: { large: { width, height }, thumbnail: {…} },
 *      …
 *   }, …]
 *
 * The fields we actually need are `media_type`, `large` (or `thumbnail`
 * as a fallback), `video`, `lat`, `lng`, `caption_escaped`, `id`.
 */
export interface StravaMediaJson {
	photo_id?: string;
	id?: string | number;
	media_type?: number;
	activity_id?: string | number;
	thumbnail?: string;
	large?: string;
	video?: string | null;
	lat?: number | null;
	lng?: number | null;
	caption_escaped?: string;
	/**
	 * Photo creation time as ISO 8601. Strava's web payload exposes this
	 * under either `created_at` (UTC) or `created_at_local` (local TZ);
	 * we accept both. Used as the per-photo EXIF DateTimeOriginal when
	 * present; otherwise we fall back to the activity-level start time.
	 */
	created_at?: string;
	created_at_local?: string;
	dimensions?: { large?: { width?: number; height?: number } };
}

/**
 * Decode the entities Strava emits inside attribute-embedded JSON.
 * `&amp;` MUST be last (re-decoding cascade hazard).
 */
export function decodeHtmlEntities(s: string): string {
	return s
		.replace(/&quot;/g, '"')
		.replace(/&apos;/g, "'")
		.replace(/&lt;/g, '<')
		.replace(/&gt;/g, '>')
		.replace(/&#39;/g, "'")
		.replace(/&#34;/g, '"')
		.replace(/&amp;/g, '&');
}

const NAMED_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0' };

/**
 * A caption as the athlete typed it. Strava sends `caption_escaped`: the
 * text made safe for HTML, so "Tom & Jerry" arrives as "Tom &amp; Jerry".
 * Decodes the named entities HTML escaping produces and numeric ones
 * (`&#39;`, `&#x27;`), each once; anything else that looks like an entity
 * is text and stays.
 */
export function unescapeCaption(escaped: string): string {
	return escaped.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (entity, body: string) => {
		if (body.startsWith('#')) {
			const code = /^#x/i.test(body) ? parseInt(body.slice(2), 16) : Number(body.slice(1));
			return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : entity;
		}
		return NAMED_ENTITIES[body.toLowerCase()] ?? entity;
	});
}

/** Recursively walk a parsed JSON object looking for the photo array. */
function findPhotosArray(obj: unknown): StravaMediaJson[] {
	if (Array.isArray(obj)) {
		// Heuristic: an array of objects where every (or at least one)
		// element has `media_type` is the photo array. We use "at least
		// one" so a partial/inconsistent payload still works.
		if (obj.some((item) => typeof item === 'object' && item !== null && 'media_type' in item)) {
			return obj.filter((item): item is StravaMediaJson => typeof item === 'object' && item !== null);
		}
	}
	if (typeof obj === 'object' && obj !== null) {
		for (const value of Object.values(obj as Record<string, unknown>)) {
			const found = findPhotosArray(value);
			if (found.length > 0) return found;
		}
	}
	return [];
}

/**
 * DOM-based primary path: walk every element with a `data-*` attribute
 * whose value looks like JSON containing a `media_type` marker and try
 * to parse it. The first parse that yields a non-empty photos array wins.
 */
export function discoverMediaViaDom(html: string): StravaMediaJson[] {
	try {
		const doc = new DOMParser().parseFromString(html, 'text/html');
		for (const el of doc.querySelectorAll('[data-react-props], [data-props], [data-photos], [data-photo-gallery]')) {
			for (const attr of Array.from(el.attributes)) {
				if (!attr.name.startsWith('data-')) continue;
				const value = attr.value;
				if (!value.includes('media_type')) continue;
				try {
					// DOMParser already entity-decoded the attribute, so
					// this should be valid JSON as-is.
					const parsed: unknown = JSON.parse(value);
					const photos = findPhotosArray(parsed);
					if (photos.length > 0) {
						dbg('  discovery: DOM path matched on', el.tagName, attr.name, '- items:', photos.length);
						return photos;
					}
				} catch {
					/* not JSON / wrong shape */
				}
			}
		}
	} catch {
		/* DOMParser unavailable or parse error */
	}
	return [];
}

/** How many `"media_type"` mentions the scan looks at before giving up on a page. */
const MAX_SCAN_HITS = 50;
/** How many `[` it tries, walking outwards from a mention, to find the array holding it. */
const MAX_ENCLOSING_ARRAYS = 8;

/**
 * Fallback: scan the entity-decoded HTML for a JSON array whose items
 * mention `media_type`. Less reliable than the DOM walk but catches cases
 * where Strava embeds the JSON outside the standard `data-*` attributes
 * (script tag, comment, etc.).
 *
 * For each mention, the `[` before it are tried from the nearest outwards:
 * one whose `]` comes before the mention belongs to an earlier, already
 * closed array (`"sizes":[1,2],"media_type":1`) and is skipped. The cursor
 * only ever moves forward, and both loops are bounded, so a page that
 * mentions `media_type` without holding a media list ends the scan.
 */
export function discoverMediaViaRegex(html: string): StravaMediaJson[] {
	const decoded = decodeHtmlEntities(html);
	let cursor = 0;
	for (let hits = 0; hits < MAX_SCAN_HITS; hits++) {
		const hit = decoded.indexOf('"media_type"', cursor);
		if (hit < 0) break;
		cursor = hit + 1;
		let open = decoded.lastIndexOf('[', hit);
		for (let tries = 0; open >= 0 && tries < MAX_ENCLOSING_ARRAYS; tries++) {
			const close = findMatching(decoded, open, '[', ']');
			if (close > hit) {
				try {
					const parsed: unknown = JSON.parse(decoded.slice(open, close + 1));
					const photos = findPhotosArray(parsed);
					if (photos.length > 0) {
						dbg('  discovery: regex path matched array - items:', photos.length);
						return photos;
					}
				} catch {
					/* not JSON - try the next array out */
				}
			}
			open = open > 0 ? decoded.lastIndexOf('[', open - 1) : -1;
		}
	}
	return [];
}

/**
 * Pull the activity's start time out of the page. Tried in order:
 *
 *   1. `start_date_local` / `start_date` / `start_time` inside the
 *      React-props JSON (matches Strava's web payload shape, where the
 *      activity-detail blob carries `start_date_local: "2024-05-14T10:30:00"`).
 *      `_local` is preferred because EXIF DateTimeOriginal is a local-time
 *      field (no TZ).
 *   2. The `datetime="…"` attribute on any `<time>` element inside the
 *      activity heading - Strava renders one near the activity title with
 *      the time in machine-readable ISO form.
 *
 * Falls through to undefined if neither shows up. We do not try to parse
 * the human-readable inner text of `<time>` (e.g. "09:16 on Wednesday, 6
 * May 2026") because the format varies per Chrome locale and is brittle
 * to localize across.
 */
export function extractActivityStartTime(html: string): string | undefined {
	const decoded = decodeHtmlEntities(html);
	const jsonMatch =
		/"start_date_local"\s*:\s*"([^"]+)"/.exec(decoded) ??
		/"start_date"\s*:\s*"([^"]+)"/.exec(decoded) ??
		/"start_time"\s*:\s*"([^"]+)"/.exec(decoded);
	if (jsonMatch?.[1]) return jsonMatch[1];
	const attrMatch = /<time[^>]*\bdatetime\s*=\s*"([^"]+)"/i.exec(html);
	return attrMatch?.[1] ?? undefined;
}

/** Find the index of the matching close character, respecting strings + nesting. */
function findMatching(s: string, open: number, openCh: string, closeCh: string): number {
	let depth = 0;
	let inStr = false;
	let escape = false;
	for (let i = open; i < s.length; i++) {
		const c = s[i];
		if (escape) {
			escape = false;
			continue;
		}
		if (c === '\\') {
			escape = true;
			continue;
		}
		if (c === '"') {
			inStr = !inStr;
			continue;
		}
		if (inStr) continue;
		if (c === openCh) depth++;
		else if (c === closeCh) {
			depth--;
			if (depth === 0) return i;
		}
	}
	return -1;
}

function captionOf(raw: StravaMediaJson): string | undefined {
	return typeof raw.caption_escaped === 'string'
		? emptyToUndefined(unescapeCaption(raw.caption_escaped).trim())
		: undefined;
}

/**
 * The id an item is known by, in this run and in the saved history: Strava's
 * own when it gives one. An item without one is identified by its place in
 * its activity - with the activity's id in front, because the history is
 * keyed by this alone and "p-0" would otherwise be the first photo of every
 * activity, and saving one would mark them all as saved.
 */
function mediaIdOf(raw: StravaMediaJson, activity: ActivityRow, place: string): string {
	const own = raw.photo_id ?? raw.id;
	return own !== undefined ? String(own) : `${activity.id}:${place}`;
}

/**
 * Translate a raw Strava JSON entry into the typed MediaRef the
 * downloader uses. Photos and videos take the same shape - the
 * `mediaType` discriminator tells the SW which fetch path to take.
 *
 * Photo and video indices are tracked separately, so filenames inside
 * the zip read as `photo-01.jpg, photo-02.jpg, …` and
 * `video-01.ts, video-02.ts, …` rather than interleaved
 * (`photo-01, photo-03, video-04, photo-05, …`).
 */
export function toMediaRef(
	raw: StravaMediaJson,
	activity: ActivityRow,
	indices: { photo: number; video: number },
	activityStartTime: string | undefined,
): MediaRef | null {
	const mediaType = raw.media_type === 2 ? 'video' : 'photo';
	// Per-photo created_at_local wins over activity-level start time.
	// `_local` is preferred because EXIF DateTimeOriginal has no TZ field
	// and reads any timestamp as local time - matching local-clock
	// semantics avoids photos showing as "off by 9 hours" in Apple Photos
	// for activities recorded abroad.
	const dateTimeOriginal = raw.created_at_local ?? raw.created_at ?? activityStartTime;

	if (mediaType === 'video') {
		const m3u8 = typeof raw.video === 'string' ? raw.video : '';
		if (!m3u8 || !isVideoCdnUrl(m3u8)) return null;
		const kindIndex = indices.video + 1;
		const ext = 'ts';
		return {
			activityId: activity.id,
			mediaId: mediaIdOf(raw, activity, `v-${indices.video}`),
			mediaType,
			url: m3u8,
			thumbnailUrl: typeof raw.thumbnail === 'string' && isVideoCdnUrl(raw.thumbnail) ? raw.thumbnail : undefined,
			lat: typeof raw.lat === 'number' ? raw.lat : undefined,
			lng: typeof raw.lng === 'number' ? raw.lng : undefined,
			caption: captionOf(raw),
			dateTimeOriginal,
			kindIndex,
			ext,
			suggestedFilename: `${activity.id}/video-${String(kindIndex).padStart(2, '0')}.${ext}`,
		};
	}

	// Photo path. Prefer `large` over `thumbnail` (identical on smaller
	// uploads; bigger on larger originals).
	const url = (typeof raw.large === 'string' ? raw.large : raw.thumbnail) ?? '';
	if (!url || !isPhotoCdnUrl(url)) return null;
	const kindIndex = indices.photo + 1;
	const ext = extensionFromUrl(url, 'jpg');
	return {
		activityId: activity.id,
		mediaId: mediaIdOf(raw, activity, `p-${indices.photo}`),
		mediaType,
		url,
		thumbnailUrl: typeof raw.thumbnail === 'string' ? raw.thumbnail : undefined,
		lat: typeof raw.lat === 'number' ? raw.lat : undefined,
		lng: typeof raw.lng === 'number' ? raw.lng : undefined,
		caption: captionOf(raw),
		dateTimeOriginal,
		kindIndex,
		ext,
		suggestedFilename: `${activity.id}/photo-${String(kindIndex).padStart(2, '0')}.${ext}`,
	};
}

/**
 * Every media item in an activity page's HTML, in the order Strava lists
 * them, deduplicated by id. Photos and videos are numbered separately.
 */
export function parseActivityMedia(html: string, activity: ActivityRow): MediaRef[] {
	let raw = discoverMediaViaDom(html);
	if (raw.length === 0) raw = discoverMediaViaRegex(html);

	// Activity-level start time is used as a fallback for photos that
	// don't carry their own `created_at`. We resolve it once per page,
	// not once per photo, since the source HTML is identical.
	const activityStartTime = extractActivityStartTime(html);

	// Dedupe by photo_id/id so a JSON payload that includes a photo twice
	// (lightbox + carousel buckets) doesn't double-fetch.
	const seen = new Set<string>();
	const refs: MediaRef[] = [];
	const indices = { photo: 0, video: 0 };
	for (const item of raw) {
		const ref = toMediaRef(item, activity, indices, activityStartTime);
		if (!ref) continue;
		if (seen.has(ref.mediaId)) continue;
		seen.add(ref.mediaId);
		refs.push(ref);
		if (ref.mediaType === 'video') indices.video++;
		else indices.photo++;
	}
	return refs;
}
