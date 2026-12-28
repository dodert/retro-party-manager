import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { avatars } from '../src/avatars.js';
import { LANGUAGES, translators } from '../src/i18n.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const catalogs = Object.keys(LANGUAGES).filter((lang) => lang !== 'en').map((lang) =>
  [lang, JSON.parse(fs.readFileSync(path.join(ROOT, `locales/${lang}.json`), 'utf8'))]);
const sources = ['src', 'views'].flatMap((dir) =>
  fs.readdirSync(path.join(ROOT, dir), { recursive: true })
    .filter((name) => /\.(js|ejs)$/.test(name))
    .map((name) => fs.readFileSync(path.join(ROOT, dir, name), 'utf8')));
const placeholders = (text) => (text.match(/\{\w+\}/g) ?? []).sort();

test('every text used directly by a view or an error is translated to every language', () => {
  const used = sources.flatMap((source) =>
    // Direct calls, and whole sentences such as the ones shown after saving a form.
    [...source.matchAll(/(?:\bt|UserError|onDuplicateName)\('([^']+)'|(?<=, )'([A-Z{][^']+[.!])'/g)].map((m) => (m[1] ?? m[2]).replaceAll('\\n', '\n')));
  assert.ok(used.length > 100);
  used.push(...avatars.map((avatar) => avatar.name));
  for (const [lang, catalog] of catalogs) {
    assert.deepEqual(used.filter((text) => !(text in catalog)), [], lang);
  }
});

test('every translation is used and keeps its placeholders', () => {
  const code = sources.join('\n').replaceAll('\\n', '\n');
  for (const [lang, catalog] of catalogs) {
    for (const [text, translation] of Object.entries(catalog)) {
      assert.ok(code.includes(`'${text}'`), `${lang}, unused: ${text}`);
      assert.deepEqual(placeholders(translation), placeholders(text), `${lang}: ${text}`);
    }
  }
});

test('positions and numbers follow the language', () => {
  const { es, en } = translators;
  assert.deepEqual([1, 2, 3, 4, 11, 22].map(en.ordinal), ['1st', '2nd', '3rd', '4th', '11th', '22nd']);
  assert.equal(es.ordinal(1), '1.º');
  assert.equal(es.resultValue('points', 15000), '15.000 pts');
  assert.equal(en.resultValue('points', 15000), '15,000 pts');
});
