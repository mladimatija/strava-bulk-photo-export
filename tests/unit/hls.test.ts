// Unit tests for the HLS playlist parser.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseM3u8 } from '../../src/hls.ts';

const BASE = 'https://d35tn3x5zm6xrc.cloudfront.net/v/master.m3u8';

void test('a master playlist lists its variants with their bandwidth', () => {
	const parsed = parseM3u8(
		'#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360\nlow/index.m3u8\n' +
			'#EXT-X-STREAM-INF:RESOLUTION=1920x1080,BANDWIDTH=5000000\r\nhttps://other.example/high.m3u8\r\n',
		BASE,
	);
	assert.deepEqual(parsed.variants, [
		{ url: 'https://d35tn3x5zm6xrc.cloudfront.net/v/low/index.m3u8', bandwidth: 800000 },
		{ url: 'https://other.example/high.m3u8', bandwidth: 5000000 },
	]);
	assert.deepEqual(parsed.segments, []);
});

void test('a media playlist lists its segments in order, resolved against the playlist', () => {
	const parsed = parseM3u8('#EXTM3U\n#EXTINF:6.0,\nseg0.ts\n#EXTINF:6.0,\n/abs/seg1.ts\n#EXT-X-ENDLIST\n', BASE);
	assert.deepEqual(parsed.segments, [
		'https://d35tn3x5zm6xrc.cloudfront.net/v/seg0.ts',
		'https://d35tn3x5zm6xrc.cloudfront.net/abs/seg1.ts',
	]);
	assert.deepEqual(parsed.variants, []);
});

void test('text that is not a playlist has neither', () => {
	assert.deepEqual(parseM3u8('<html>Access denied</html>', BASE), { variants: [], segments: [] });
});
