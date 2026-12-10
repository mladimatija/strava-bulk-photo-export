// Unit tests for EXIF injection, reading the result back with piexifjs.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import piexif from 'piexifjs';
import { formatExifDate, injectExif, isJpeg } from '../../src/exif.ts';
import { minimalJpeg, readExif } from './helpers/jpeg.ts';

void test('GPS, description and dates are written', () => {
	const out = injectExif(minimalJpeg(), {
		lat: -33.8688,
		lng: 151.2093,
		caption: 'Harbour loop',
		activityName: 'Morning Run',
		dateTimeOriginal: '2024-05-14T10:30:00Z',
	});
	assert.ok(isJpeg(out));
	const exif = readExif(out);
	assert.equal(exif['0th']![piexif.ImageIFD.ImageDescription], 'Harbour loop');
	assert.equal(exif['0th']![piexif.ImageIFD.DateTime], '2024:05:14 10:30:00');
	assert.equal(exif.Exif![piexif.ExifIFD.DateTimeOriginal], '2024:05:14 10:30:00');
	assert.equal(exif.GPS![piexif.GPSIFD.GPSLatitudeRef], 'S');
	assert.equal(exif.GPS![piexif.GPSIFD.GPSLongitudeRef], 'E');
});

void test('the activity name stands in for a missing caption', () => {
	const exif = readExif(injectExif(minimalJpeg(), { caption: '  ', activityName: 'Morning Run' }));
	assert.equal(exif['0th']![piexif.ImageIFD.ImageDescription], 'Morning Run');
});

void test('with nothing to write, the bytes come back untouched', () => {
	const jpeg = minimalJpeg();
	assert.equal(injectExif(jpeg, {}), jpeg);
	assert.equal(injectExif(jpeg, { dateTimeOriginal: 'yesterday' }), jpeg);
});

void test('bytes that are not a JPEG come back untouched', () => {
	const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
	assert.equal(injectExif(png, { caption: 'x' }), png);
});

void test('ISO timestamps become EXIF dates, time zone dropped', () => {
	assert.equal(formatExifDate('2024-05-14T10:30:00'), '2024:05:14 10:30:00');
	assert.equal(formatExifDate('2024-05-14T10:30:00+02:00'), '2024:05:14 10:30:00');
	assert.equal(formatExifDate('14/05/2024'), null);
});
