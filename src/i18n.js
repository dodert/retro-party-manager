import fs from 'node:fs';
import path from 'node:path';

// The code holds the English text, which is also the key of its translation in locales/<lang>.json.
const LOCALES = { es: 'es-ES', en: 'en-GB' };
export const LANGUAGES = { es: 'Español', en: 'English' };

const loadCatalog = (lang) =>
  JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, `../locales/${lang}.json`), 'utf8'));

function englishOrdinal(n) {
  const suffixes = { one: 'st', two: 'nd', few: 'rd', other: 'th' };
  return n + suffixes[new Intl.PluralRules('en', { type: 'ordinal' }).select(n)];
}

/** Text and format helpers of one language, for the views and the messages. */
function createTranslator(lang, catalog) {
  const locale = LOCALES[lang];
  const numberFormat = new Intl.NumberFormat(locale, { maximumFractionDigits: 1, useGrouping: 'always' });
  const dateTimeFormat = new Intl.DateTimeFormat(locale, { dateStyle: 'short', timeStyle: 'short' });
  const dateFormat = new Intl.DateTimeFormat(locale, { dateStyle: 'long', timeZone: 'UTC' });
  const listFormat = new Intl.ListFormat(locale);

  const t = (text, params = {}) =>
    (catalog[text] ?? text).replace(/\{(\w+)\}/g, (placeholder, name) => params[name] ?? placeholder);
  const number = (n) => numberFormat.format(n);
  const ordinal = (n) => (lang === 'es' ? `${n}.º` : englishOrdinal(n));

  return {
    lang,
    t,
    number,
    ordinal,
    dateTime: (iso) => dateTimeFormat.format(new Date(iso)),
    date: (iso) => dateFormat.format(new Date(iso)),
    list: (items) => listFormat.format(items),
    resultValue: (type, value) => (type === 'points' ? t('{points} pts', { points: number(value) }) : ordinal(value)),
  };
}

export const translators = {
  es: createTranslator('es', loadCatalog('es')),
  en: createTranslator('en', {}),
};
