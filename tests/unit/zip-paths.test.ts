// Unit tests for zip entry paths: the filename template and its sanitising.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_FILENAME_TEMPLATE, renderFilenameTemplate } from '../../src/filename-template.ts';
import { applyFilenameTemplate, sanitizeFilename, uniquePath } from '../../src/zip-paths.ts';
import type { ActivityRow, MediaRef } from '../../src/types.ts';

const ACTIVITY: ActivityRow = { id: '123', name: '12/5: long run?', sport_type: 'Run' };
const ITEM: MediaRef = {
	activityId: '123',
	mediaId: 'A',
	mediaType: 'photo',
	url: 'https://dgtzuqphqg23d.cloudfront.net/a.jpg',
	dateTimeOriginal: '2024-05-14T10:30:00Z',
	kindIndex: 3,
	ext: 'jpg',
	suggestedFilename: '123/photo-03.jpg',
};

void test('the default template is <activity id>/<kind>-<index>.<ext>', () => {
	assert.equal(applyFilenameTemplate(DEFAULT_FILENAME_TEMPLATE, ITEM, ACTIVITY), '123/photo-03.jpg');
});

void test('every placeholder is filled, and values cannot add path segments', () => {
	assert.equal(
		applyFilenameTemplate('{date}/{sport}/{activity_name}-{date_long}-{index:4}.{ext}', ITEM, ACTIVITY),
		'2024-05-14/Run/12_5_ long run_-2024-05-14-10-30-00-0003.jpg',
	);
});

void test('unknown placeholders stay visible, and an empty result falls back', () => {
	assert.equal(applyFilenameTemplate('{actvity_id}.{ext}', ITEM, ACTIVITY), '{actvity_id}.jpg');
	assert.equal(applyFilenameTemplate('   ', ITEM, ACTIVITY), '123/photo-03.jpg');
});

void test('the index width is clamped to 1-6', () => {
	const ctx = {
		activityId: '1',
		activityName: '',
		sport: '',
		date: '',
		dateLong: '',
		kind: 'video',
		index: 7,
		ext: 'ts',
	} as const;
	assert.equal(renderFilenameTemplate('{index:0}|{index:9}|{index}', ctx), '7|000007|07');
});

void test('empty, . and .. segments are dropped from a path', () => {
	assert.equal(sanitizeFilename('/../a/./b//c.jpg'), 'a/b/c.jpg');
	assert.equal(sanitizeFilename('a<b>:c.jpg'), 'a_b__c.jpg');
	assert.equal(sanitizeFilename('../..'), 'file');
});

void test('a path that is taken gets a number before its extension', () => {
	const used = new Set<string>();
	assert.equal(uniquePath('Morning Run/photo-01.jpg', used), 'Morning Run/photo-01.jpg');
	assert.equal(uniquePath('Morning Run/photo-01.jpg', used), 'Morning Run/photo-01-2.jpg');
	assert.equal(uniquePath('Morning Run/photo-01.jpg', used), 'Morning Run/photo-01-3.jpg');
	// Case-insensitive file systems would merge these two.
	assert.equal(uniquePath('morning run/PHOTO-01.JPG', used), 'morning run/PHOTO-01-4.JPG');
	// The numbered name may itself be taken.
	assert.equal(uniquePath('Morning Run/photo-01-2.jpg', used), 'Morning Run/photo-01-2-2.jpg');
});

void test('the number goes at the end when there is no extension', () => {
	const used = new Set(['a.b/file', 'dir/.hidden']);
	assert.equal(uniquePath('a.b/file', used), 'a.b/file-2');
	assert.equal(uniquePath('dir/.hidden', used), 'dir/.hidden-2');
});

void test('two activities with the same name keep all their files', () => {
	const used = new Set<string>();
	const second: ActivityRow = { ...ACTIVITY, id: '456' };
	const paths = [ACTIVITY, second].map((activity) =>
		uniquePath(
			sanitizeFilename(
				applyFilenameTemplate('{activity_name}/{kind}-{index}.{ext}', { ...ITEM, activityId: activity.id }, activity),
			),
			used,
		),
	);
	assert.deepEqual(paths, ['12_5_ long run_/photo-03.jpg', '12_5_ long run_/photo-03-2.jpg']);
});
