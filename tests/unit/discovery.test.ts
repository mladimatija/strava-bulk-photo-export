// Unit tests for media discovery: Strava's embedded JSON → MediaRef[].
// Node has no DOMParser, so these exercise the raw-HTML scan, which is also
// what runs in the browser when the DOM path finds nothing.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
	decodeHtmlEntities,
	discoverMediaViaRegex,
	extractActivityStartTime,
	parseActivityMedia,
	unescapeCaption,
	urlCandidates,
} from '../../src/discovery.ts';
import type { ActivityRow } from '../../src/types.ts';

const PHOTO_CDN = 'https://dgtzuqphqg23d.cloudfront.net';
const VIDEO_CDN = 'https://d35tn3x5zm6xrc.cloudfront.net';
const ACTIVITY: ActivityRow = { id: '123', name: 'Morning Run', sport_type: 'Run' };

/** An activity page with `items` as the gallery's React props, entity-encoded as Strava does. */
function page(items: unknown[], extra = ''): string {
	const props = JSON.stringify({ photos: items }).replace(/&/g, '&amp;').replace(/"/g, '&quot;');
	return `<html><body>${extra}<div data-react-class="MediaThumbnailList" data-react-props="${props}"></div></body></html>`;
}

void test('photos and videos are numbered separately, in page order', () => {
	const refs = parseActivityMedia(
		page([
			{ photo_id: 'A', media_type: 1, large: `${PHOTO_CDN}/a-2048x1152.jpg`, lat: 45.9, lng: 16.2 },
			{ photo_id: 'V', media_type: 2, video: `${VIDEO_CDN}/v/master.m3u8`, thumbnail: `${VIDEO_CDN}/v/t.jpg` },
			{ photo_id: 'B', media_type: 1, large: `${PHOTO_CDN}/b-1024x768.png` },
		]),
		ACTIVITY,
	);
	assert.deepEqual(
		refs.map((r) => [r.mediaId, r.mediaType, r.kindIndex, r.ext, r.suggestedFilename]),
		[
			['A', 'photo', 1, 'jpg', '123/photo-01.jpg'],
			['V', 'video', 1, 'ts', '123/video-01.ts'],
			['B', 'photo', 2, 'png', '123/photo-02.png'],
		],
	);
	assert.equal(refs[0]!.lat, 45.9);
	assert.equal(refs[0]!.lng, 16.2);
});

void test('an item listed twice is kept once, and other hosts are left out', () => {
	const refs = parseActivityMedia(
		page([
			{ photo_id: 'A', media_type: 1, large: `${PHOTO_CDN}/a.jpg` },
			{ photo_id: 'A', media_type: 1, large: `${PHOTO_CDN}/a.jpg` },
			{ photo_id: 'X', media_type: 1, large: 'https://example.com/x.jpg' },
			{ photo_id: 'W', media_type: 2, video: 'https://example.com/master.m3u8' },
		]),
		ACTIVITY,
	);
	assert.deepEqual(
		refs.map((r) => r.mediaId),
		['A'],
	);
});

void test('items without an id of their own are told apart by activity', () => {
	const html = page([
		{ media_type: 1, large: `${PHOTO_CDN}/a.jpg` },
		{ media_type: 1, large: `${PHOTO_CDN}/b.jpg` },
		{ media_type: 2, video: `${VIDEO_CDN}/v/master.m3u8` },
		{ id: 77, media_type: 1, large: `${PHOTO_CDN}/c.jpg` },
	]);
	const ids = (activity: ActivityRow): string[] => parseActivityMedia(html, activity).map((r) => r.mediaId);
	assert.deepEqual(ids(ACTIVITY), ['123:p-0', '123:p-1', '123:v-0', '77']);
	assert.deepEqual(ids({ ...ACTIVITY, id: '456' }), ['456:p-0', '456:p-1', '456:v-0', '77']);
});

void test('captions come out as typed, not HTML-escaped', () => {
	assert.equal(
		unescapeCaption('Tom &amp; Jerry &lt;3 &quot;hills&quot; &#39;n&#x27; all'),
		'Tom & Jerry <3 "hills" \'n\' all',
	);
	// Decoded once: text that was itself an entity stays one.
	assert.equal(unescapeCaption('&amp;lt;b&amp;gt;'), '&lt;b&gt;');
	assert.equal(unescapeCaption('R&D; 5 &unknown; &#0; &#x110000;'), 'R&D; 5 &unknown; &#0; &#x110000;');
	const [ref, blank] = parseActivityMedia(
		page([
			{ photo_id: 'A', media_type: 1, large: `${PHOTO_CDN}/a.jpg`, caption_escaped: ' Sljeme &amp; back ' },
			{ photo_id: 'B', media_type: 1, large: `${PHOTO_CDN}/b.jpg`, caption_escaped: ' &nbsp; ' },
		]),
		ACTIVITY,
	);
	assert.equal(ref!.caption, 'Sljeme & back');
	assert.equal(blank!.caption, undefined);
});

void test('a photo takes its own time, else the activity start', () => {
	const refs = parseActivityMedia(
		page(
			[
				{ photo_id: 'A', media_type: 1, large: `${PHOTO_CDN}/a.jpg`, created_at_local: '2024-05-14T11:02:03' },
				{ photo_id: 'B', media_type: 1, large: `${PHOTO_CDN}/b.jpg` },
			],
			'<script>{"start_date_local":"2024-05-14T10:30:00"}</script>',
		),
		ACTIVITY,
	);
	assert.equal(refs[0]!.dateTimeOriginal, '2024-05-14T11:02:03');
	assert.equal(refs[1]!.dateTimeOriginal, '2024-05-14T10:30:00');
});

void test('the activity start falls back to a <time datetime>', () => {
	assert.equal(extractActivityStartTime('<time datetime="2024-05-14T10:30:00Z">x</time>'), '2024-05-14T10:30:00Z');
	assert.equal(extractActivityStartTime('<p>nothing</p>'), undefined);
});

void test('a page without media yields nothing', () => {
	assert.deepEqual(parseActivityMedia('<html><body><p>No photos here.</p></body></html>', ACTIVITY), []);
	assert.deepEqual(discoverMediaViaRegex(''), []);
});

void test('an array that closes before media_type does not stall the scan', () => {
	const item = `{"photo_id":"A","sizes":[1,2],"media_type":1,"large":"${PHOTO_CDN}/a.jpg"}`;
	const refs = parseActivityMedia(`<script>var gallery = [${item}];</script>`, ACTIVITY);
	assert.deepEqual(
		refs.map((r) => r.mediaId),
		['A'],
	);
});

void test('a media_type mention with no media list ends the scan', () => {
	assert.deepEqual(discoverMediaViaRegex('<a href="#">[edit]</a><script>{"media_type":"x"}</script>'), []);
	assert.deepEqual(discoverMediaViaRegex('[1,2] "media_type" '.repeat(500)), []);
	assert.deepEqual(discoverMediaViaRegex('["media_type"'), []);
});

void test('the bare URL is tried before the sized one', () => {
	assert.deepEqual(urlCandidates(`${PHOTO_CDN}/a-2048x1152.jpg?x=1`), [
		`${PHOTO_CDN}/a.jpg?x=1`,
		`${PHOTO_CDN}/a-2048x1152.jpg?x=1`,
	]);
	assert.deepEqual(urlCandidates(`${PHOTO_CDN}/a.jpg`), [`${PHOTO_CDN}/a.jpg`]);
});

void test('entities are decoded once, &amp; last', () => {
	assert.equal(decodeHtmlEntities('&quot;a&quot; &amp;lt; &#39;b&#39;'), '"a" &lt; \'b\'');
});
