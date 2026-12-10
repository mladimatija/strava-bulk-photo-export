// Unit tests for the service worker's store of large payloads.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { TransferStore } from '../../src/transfers.ts';

const bytes = (n: number): Uint8Array => Uint8Array.from({ length: n }, (_, i) => i % 256);

void test('a transfer is read back in chunks and released by its last one', () => {
	const store = new TransferStore();
	const id = store.stash(bytes(10))!;
	const first = store.read(id, 0, 4)!;
	assert.deepEqual([...first.slice], [0, 1, 2, 3]);
	assert.deepEqual([first.done, first.nextOffset], [false, 4]);
	assert.equal(store.read(id, 4, 4)!.nextOffset, 8);
	const last = store.read(id, 8, 4)!;
	assert.deepEqual([...last.slice], [8, 9]);
	assert.deepEqual([last.done, last.nextOffset], [true, 10]);
	assert.equal(store.size, 0);
	assert.equal(store.read(id, 0, 4), null);
});

void test('one transfer is taken whatever its size', () => {
	const store = new TransferStore(100);
	assert.ok(store.stash(bytes(500)));
	assert.equal(store.heldBytes(), 500);
});

void test('a transfer that would take the store over its limit is turned away until there is room', () => {
	const store = new TransferStore(100);
	const first = store.stash(bytes(60))!;
	assert.equal(store.stash(bytes(60)), null);
	assert.ok(store.stash(bytes(40)));
	store.release(first);
	assert.ok(store.stash(bytes(60)));
});

void test('transfers nobody reads expire; reading keeps one alive', () => {
	let now = 0;
	const store = new TransferStore(100, 1000, () => now);
	const read = store.stash(bytes(10))!;
	const idle = store.stash(bytes(10))!;
	now = 900;
	store.read(read, 0, 4);
	now = 1500;
	store.prune();
	assert.equal(store.read(idle, 0, 4), null);
	assert.ok(store.read(read, 4, 4));
});

void test('an expired transfer does not keep a new one out', () => {
	let now = 0;
	const store = new TransferStore(100, 1000, () => now);
	store.stash(bytes(80));
	assert.equal(store.stash(bytes(80)), null);
	now = 1500;
	assert.ok(store.stash(bytes(80)));
	assert.equal(store.heldBytes(), 80);
});
