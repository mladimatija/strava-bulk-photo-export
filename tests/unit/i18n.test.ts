// Unit tests keeping the message files honest: the generated English
// fallback matches `_locales/en/messages.json`, and every locale has every
// message with the same placeholders.

import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { EN_MESSAGES } from '../../src/i18n-messages.ts';
import { t, tn } from '../../src/i18n.ts';

interface Message {
	message: string;
	placeholders?: Record<string, { content: string }>;
}
type Messages = Record<string, Message>;

const localesDir = path.resolve(import.meta.dirname, '../../_locales');

function load(locale: string): Messages {
	return JSON.parse(readFileSync(path.join(localesDir, locale, 'messages.json'), 'utf8')) as Messages;
}

/** A message as Chrome compiles it: `$NAME$` → its placeholder's `$1`, `$$` → `$`. */
function compiled(entry: Message): string {
	const placeholders = Object.fromEntries(
		Object.entries(entry.placeholders ?? {}).map(([name, p]) => [name.toLowerCase(), p.content]),
	);
	return entry.message.replace(/\$([A-Za-z0-9_@]+)\$|\$\$/g, (token: string, name?: string) =>
		token === '$$' ? '$' : (placeholders[(name ?? '').toLowerCase()] ?? token),
	);
}

const en = load('en');
const locales = readdirSync(localesDir, { withFileTypes: true })
	.filter((entry) => entry.isDirectory())
	.map((entry) => entry.name);

void test('the generated English fallback is up to date (run `npm run i18n`)', () => {
	const expected = Object.fromEntries(Object.entries(en).map(([key, entry]) => [key, compiled(entry)]));
	assert.deepEqual({ ...EN_MESSAGES }, expected);
});

void test('without chrome.i18n, t() falls back to English and substitutes', () => {
	assert.equal(t('selectedCount', '3'), '3 selected');
	assert.equal(t('downloadingProgress', ['12', '47']), 'Downloading 12 / 47 photos…');
	assert.equal(t('cancel'), 'Cancel');
});

void test('every locale has every message, and no others', () => {
	assert.ok(locales.length >= 15);
	for (const locale of locales) {
		assert.deepEqual(Object.keys(load(locale)).sort(), Object.keys(en).sort(), locale);
	}
});

void test('every translation uses exactly the placeholders of the English message', () => {
	const tokens = (message: string): string[] =>
		[...new Set(message.match(/\$[A-Za-z0-9_@]+\$/g) ?? [])].map((token) => token.toUpperCase()).sort();
	for (const locale of locales) {
		for (const [key, entry] of Object.entries(load(locale))) {
			assert.deepEqual(tokens(entry.message), tokens(en[key]!.message), `${locale}: ${key}`);
			for (const token of tokens(entry.message)) {
				const name = token.slice(1, -1).toLowerCase();
				const content = Object.entries(entry.placeholders ?? {}).find(([n]) => n.toLowerCase() === name)?.[1].content;
				assert.ok(content, `${locale}: ${key} has no placeholder for ${token}`);
			}
		}
	}
});

void test('the store description fits the Chrome Web Store limit in every locale', () => {
	for (const locale of locales) {
		const length = load(locale).extensionDescription!.message.length;
		assert.ok(length <= 132, `${locale}: ${length} characters`);
	}
});

void test('counted messages use the singular wording for one, the plural otherwise', () => {
	assert.equal(tn('savedPhotosSingle', 1), 'Saved 1 photo.');
	assert.equal(tn('savedPhotosSingle', 2), 'Saved 2 photos.');
	assert.equal(tn('savedPhotosSingle', 0), 'Saved 0 photos.');
	assert.equal(tn('savedPhotosSingle', 21), 'Saved 21 photos.');
	assert.equal(tn('savedSingleWithSkipped', 1, ['4']), 'Saved 1 photo (4 already saved).');
	assert.equal(tn('preparingDownloads', 1), 'Preparing 1 activity…');
	assert.equal(tn('preparingDownloads', 12), 'Preparing 12 activities…');
});

void test('every singular message has its plural, and each locale names a language Intl knows', () => {
	for (const key of Object.keys(en).filter((k) => k.endsWith('One'))) {
		assert.ok(en[key.slice(0, -3)], `${key} has no plural counterpart`);
	}
	for (const locale of locales) {
		const tag = load(locale).pluralLocale!.message;
		assert.equal(tag, locale.replace('_', '-'), locale);
		assert.deepEqual(Intl.PluralRules.supportedLocalesOf(tag), [tag], locale);
	}
});

void test('each language reads right for the counts its singular covers', () => {
	const say = (locale: string, key: string, count: number): string => {
		const messages = load(locale);
		const one = new Intl.PluralRules(messages.pluralLocale!.message).select(count) === 'one';
		return messages[one ? `${key}One` : key]!.message.replace('$COUNT$', String(count));
	};
	assert.equal(say('de', 'savedPhotosSingle', 1), '1 Foto gespeichert.');
	assert.equal(say('de', 'savedPhotosSingle', 5), '5 Fotos gespeichert.');
	// French counts zero as singular.
	assert.equal(say('fr', 'savedPhotosSingle', 0), '0 photo enregistrée.');
	// Russian counts 21 as "one"; its wording is count-neutral either way.
	assert.equal(say('ru', 'savedPhotosSingle', 21), 'Сохранено фото: 21.');
	assert.equal(say('ru', 'preparingDownloads', 21), 'Подготовка тренировок: 21…');
	// Czech and Polish have a third form for 2-4; the plural wording avoids needing it.
	assert.equal(say('cs', 'savedPhotosSingle', 3), 'Uloženo fotek: 3.');
	assert.equal(say('pl', 'savedPhotosSingle', 1), 'Zapisano 1 zdjęcie.');
	assert.equal(say('pl', 'savedPhotosSingle', 3), 'Zapisano zdjęć: 3.');
	// Japanese has no plural forms.
	assert.equal(say('ja', 'savedPhotosSingle', 1), say('ja', 'savedPhotosSingle', 2).replace('2', '1'));
});
