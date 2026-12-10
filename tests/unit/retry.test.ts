// Unit tests for retry timing.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { retryDelayMs, sleep } from '../../src/retry.ts';

const res = (retryAfter?: string): Pick<Response, 'headers'> => ({
	headers: new Headers(retryAfter === undefined ? {} : { 'retry-after': retryAfter }),
});

void test('without Retry-After the wait doubles from the base, up to a minute', () => {
	assert.equal(retryDelayMs(res(), 0, 500), 500);
	assert.equal(retryDelayMs(res(), 1, 500), 1000);
	assert.equal(retryDelayMs(res(), 2, 5000), 20_000);
	assert.equal(retryDelayMs(res(), 10, 5000), 60_000);
});

void test('Retry-After wins, as seconds or as a date, within 1-60 s', () => {
	assert.equal(retryDelayMs(res('7'), 0, 500), 7000);
	assert.equal(retryDelayMs(res(' 0 '), 3, 500), 1000);
	assert.equal(retryDelayMs(res('900'), 0, 500), 60_000);
	const now = Date.parse('2026-12-10T10:00:00Z');
	assert.equal(retryDelayMs(res('Thu, 10 Dec 2026 10:00:12 GMT'), 0, 500, now), 12_000);
	// A date already past still waits the minimum.
	assert.equal(retryDelayMs(res('Thu, 10 Dec 2026 09:00:00 GMT'), 0, 500, now), 1000);
});

void test('a Retry-After that is neither falls back to the backoff', () => {
	assert.equal(retryDelayMs(res('soon'), 1, 500), 1000);
});

void test('sleep ends early when its signal aborts', async () => {
	const controller = new AbortController();
	const started = Date.now();
	setTimeout(() => controller.abort(), 10);
	await sleep(5000, controller.signal);
	assert.ok(Date.now() - started < 1000);
	await sleep(5000, controller.signal);
	assert.ok(Date.now() - started < 1000);
});
