// Unit tests for EXIF injection, reading the result back with piexifjs.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import piexif from 'piexifjs';
import { binaryStringToBytes, exifText, formatExifDate, injectExif, isJpeg } from '../../src/exif.ts';
import { exifString, minimalJpeg, readExif, withExif } from './helpers/jpeg.ts';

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

void test('text outside Latin-1 survives the round trip', () => {
	for (const text of ['Vožnja do Šestina & čaj', '朝のラン 🏃', 'Été à Besançon']) {
		const exif = readExif(injectExif(minimalJpeg(), { caption: text }));
		assert.equal(exifString(exif['0th']![piexif.ImageIFD.ImageDescription]), text);
	}
});

void test('a long description is cut between characters, within the byte limit', () => {
	const exif = readExif(injectExif(minimalJpeg(), { caption: 'č'.repeat(2000) }));
	const raw = String(exif['0th']![piexif.ImageIFD.ImageDescription]);
	assert.ok(raw.length <= 1024, `${raw.length} bytes`);
	assert.match(exifString(raw), /^č+\.\.\.$/);
	assert.equal(exifText('abcdef', 5), 'ab...');
	assert.equal(exifText('abcde', 5), 'abcde');
});

void test('a string with a char above 0xff is not a binary string', () => {
	assert.throws(() => binaryStringToBytes('a\u010d'));
	assert.deepEqual([...binaryStringToBytes('a\u00ff')], [0x61, 0xff]);
});

void test('EXIF the file already has is kept', () => {
	const fromCamera = withExif(minimalJpeg(), {
		'0th': {
			[piexif.ImageIFD.Make]: 'Canon',
			[piexif.ImageIFD.Orientation]: 6,
			[piexif.ImageIFD.ImageDescription]: 'OLYMPUS DIGITAL CAMERA',
		},
		Exif: { [piexif.ExifIFD.DateTimeOriginal]: '2024:05:14 09:59:58', [piexif.ExifIFD.FNumber]: [28, 10] },
	});
	const exif = readExif(
		injectExif(fromCamera, { lat: 45.8, lng: 15.97, caption: 'Sljeme', dateTimeOriginal: '2024-05-14T10:30:00' }),
	);
	assert.equal(exif['0th']![piexif.ImageIFD.Make], 'Canon');
	assert.equal(exif['0th']![piexif.ImageIFD.Orientation], 6);
	assert.deepEqual(exif.Exif![piexif.ExifIFD.FNumber], [28, 10]);
	// The camera's capture time stays; the caption and the position are ours.
	assert.equal(exif.Exif![piexif.ExifIFD.DateTimeOriginal], '2024:05:14 09:59:58');
	assert.equal(exif['0th']![piexif.ImageIFD.ImageDescription], 'Sljeme');
	assert.equal(exif.GPS![piexif.GPSIFD.GPSLatitudeRef], 'N');
	assert.equal(exif['0th']![piexif.ImageIFD.Software], 'Strava Bulk Photo Export');
});

void test('a position the file already has is not replaced', () => {
	const located = withExif(minimalJpeg(), {
		GPS: {
			[piexif.GPSIFD.GPSLatitudeRef]: 'S',
			[piexif.GPSIFD.GPSLatitude]: piexif.GPSHelper.degToDmsRational(33.8688),
			[piexif.GPSIFD.GPSLongitudeRef]: 'E',
			[piexif.GPSIFD.GPSLongitude]: piexif.GPSHelper.degToDmsRational(151.2093),
		},
	});
	assert.equal(injectExif(located, { lat: 45.8, lng: 15.97 }), located);
	const exif = readExif(injectExif(located, { lat: 45.8, lng: 15.97, caption: 'x' }));
	assert.equal(exif.GPS![piexif.GPSIFD.GPSLatitudeRef], 'S');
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
