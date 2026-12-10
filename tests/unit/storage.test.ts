// Unit tests for the saved-history store, over a stand-in for
// chrome.storage.local whose reads and writes take a moment - as the real
// ones do, which is what lets two writes overlap.

import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { loadSavedMediaIds, markMediaIdsSaved, parseSavedMap, resetSavedHistory } from '../../src/storage.ts';

const KEY = 'sbpx_saved_v1';
const DAY = 24 * 60 * 60 * 1000;
let stored: Record<string, unknown> = {};
let failNextSet = false;

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 1));
const local = {
	async get(key: string): Promise<Record<string, unknown>> {
		// A snapshot, as the real API returns: later writes don't change it.
		const snapshot = structuredClone(stored);
		await tick();
		return key in snapshot ? { [key]: snapshot[key] } : {};
	},
	async set(items: Record<string, unknown>): Promise<void> {
		await tick();
		if (failNextSet) {
			failNextSet = false;
			throw new Error('QUOTA_BYTES quota exceeded');
		}
		stored = { ...stored, ...structuredClone(items) };
	},
	async remove(key: string): Promise<void> {
		await tick();
		const { [key]: _removed, ...rest } = stored;
		stored = rest;
	},
};
(globalThis as { chrome?: unknown }).chrome = { storage: { local } };

beforeEach(() => {
	stored = {};
	failNextSet = false;
});

void test('saved items are remembered', async () => {
	await markMediaIdsSaved([
		{ mediaId: 'A', activityId: '1' },
		{ mediaId: 'B', activityId: '1' },
	]);
	assert.deepEqual([...(await loadSavedMediaIds())].sort(), ['A', 'B']);
});

void test('writes started together all land', async () => {
	await Promise.all([
		markMediaIdsSaved([{ mediaId: 'A', activityId: '1' }]),
		markMediaIdsSaved([{ mediaId: 'B', activityId: '2' }]),
		markMediaIdsSaved([{ mediaId: 'C', activityId: '3' }]),
	]);
	assert.deepEqual([...(await loadSavedMediaIds())].sort(), ['A', 'B', 'C']);
});

void test('a failed write is swallowed and does not block the next', async () => {
	failNextSet = true;
	await markMediaIdsSaved([{ mediaId: 'A', activityId: '1' }]);
	await markMediaIdsSaved([{ mediaId: 'B', activityId: '2' }]);
	assert.deepEqual([...(await loadSavedMediaIds())], ['B']);
});

void test('a reset waits for the writes before it', async () => {
	const write = markMediaIdsSaved([{ mediaId: 'A', activityId: '1' }]);
	const reset = resetSavedHistory();
	await Promise.all([write, reset]);
	assert.equal((await loadSavedMediaIds()).size, 0);
});

void test('stale and malformed entries count as not saved, and the next write drops them', async () => {
	const now = Date.now();
	stored = {
		[KEY]: {
			fresh: { savedAt: now - DAY, activityId: '1' },
			stale: { savedAt: now - 31 * DAY, activityId: '1' },
			noTime: { activityId: '1' },
			text: 'yes',
			nothing: null,
		},
	};
	assert.deepEqual([...(await loadSavedMediaIds())], ['fresh']);
	await markMediaIdsSaved([{ mediaId: 'new', activityId: '2' }]);
	assert.deepEqual(Object.keys(stored[KEY] as object).sort(), ['fresh', 'new']);
});

void test('a stored value of the wrong shape is an empty history', () => {
	for (const value of [undefined, null, 'x', 7, []]) assert.deepEqual(parseSavedMap(value, Date.now()), {});
});
