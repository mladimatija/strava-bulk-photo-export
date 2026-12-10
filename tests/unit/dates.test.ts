// Unit tests for file-name dates.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { localDate } from '../../src/dates.ts';

void test('a file name carries the local calendar day, not the UTC one', () => {
	// Built from local fields, so these hold in any time zone the tests run in:
	// just after midnight and just before it are the two ends UTC gets wrong.
	assert.equal(localDate(new Date(2026, 0, 5, 0, 30)), '2026-01-05');
	assert.equal(localDate(new Date(2026, 11, 31, 23, 30)), '2026-12-31');
	assert.match(localDate(), /^\d{4}-\d{2}-\d{2}$/);
});
