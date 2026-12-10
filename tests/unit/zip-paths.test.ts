// Unit tests for zip entry paths: the filename template and its sanitising.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_FILENAME_TEMPLATE, renderFilenameTemplate } from '../../src/filename-template.ts';
import { applyFilenameTemplate, sanitizeFilename } from '../../src/zip-paths.ts';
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
