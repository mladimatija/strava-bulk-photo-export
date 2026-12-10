// Unit tests for the zip writer, reading the archive back with fflate.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { unzipSync } from 'fflate';
import { ZipWriter } from '../../src/zip.ts';

async function entries(zip: ZipWriter): Promise<Record<string, Uint8Array>> {
	return unzipSync(new Uint8Array(await zip.finish().arrayBuffer()));
}

void test('files come back byte for byte, under their paths', async () => {
	const zip = new ZipWriter();
	const photo = Uint8Array.from({ length: 70_000 }, (_, i) => (i * 7) % 251);
	zip.add('123/photo-01.jpg', [photo]);
	zip.add('Vožnja do Šestina/朝のラン.jpg', [new Uint8Array([1, 2, 3])]);
	const files = await entries(zip);
	assert.deepEqual(Object.keys(files), ['123/photo-01.jpg', 'Vožnja do Šestina/朝のラン.jpg']);
	assert.deepEqual(files['123/photo-01.jpg'], photo);
	assert.deepEqual([...files['Vožnja do Šestina/朝のラン.jpg']!], [1, 2, 3]);
	assert.equal(zip.bytes, 70_003);
});

void test('a file given in pieces is stored as one', async () => {
	const zip = new ZipWriter();
	zip.add('video-01.ts', [new Uint8Array([1, 2]), new Uint8Array([3]), new Uint8Array([4, 5, 6])]);
	zip.add('empty.jpg', []);
	const files = await entries(zip);
	assert.deepEqual([...files['video-01.ts']!], [1, 2, 3, 4, 5, 6]);
	assert.equal(files['empty.jpg']!.length, 0);
});

void test('entries are stored, not compressed', () => {
	const zip = new ZipWriter();
	const zeros = new Uint8Array(100_000);
	zip.add('zeros.bin', [zeros]);
	const blob = zip.finish();
	assert.ok(blob.size > zeros.length, `${blob.size} bytes`);
	assert.equal(blob.type, 'application/zip');
});
