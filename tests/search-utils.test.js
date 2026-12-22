const assert = require('node:assert/strict');
const test = require('node:test');
const {
  buildMapUrl,
  isRowNumberQuery,
  matchesRowNumber,
  normalizeArabic
} = require('../search-utils');

test('normalizes Arabic-Indic and Eastern Arabic-Indic numerals to ASCII', () => {
  assert.equal(normalizeArabic('منطقة ١٢٣'), 'منطقه123');
  assert.equal(normalizeArabic('District ۱۲'), 'district12');
  assert.equal(normalizeArabic(0), '0');
});

test('recognizes and matches row numbers written with either Arabic numeral set', () => {
  assert.equal(isRowNumberQuery('١٢'), true);
  assert.equal(isRowNumberQuery('C۱۲'), true);
  assert.equal(matchesRowNumber('12', '١٢'), true);
  assert.equal(matchesRowNumber('C12', 'c۱۲'), true);
  assert.equal(isRowNumberQuery('منطقة ١٢'), false);
});

test('keeps Arabic text normalization for search', () => {
  assert.equal(normalizeArabic('آية يحيى'), 'ايهيحيي');
  assert.equal(normalizeArabic(null), '');
});

test('builds a Google Maps search URL with area and New Cairo, Egypt context', () => {
  const url = new URL(buildMapUrl({ ar: 'المستثمرين الشمالية', en: 'North Investors' }));

  assert.equal(url.origin, 'https://www.google.com');
  assert.equal(url.pathname, '/maps/search/');
  assert.equal(url.searchParams.get('api'), '1');
  assert.equal(url.searchParams.get('hl'), 'ar');
  assert.equal(url.searchParams.get('query'), 'المستثمرين الشمالية، القاهرة الجديدة، مصر');
});

test('falls back to the English area name and safely encodes query punctuation', () => {
  const url = new URL(buildMapUrl({ ar: '  ', en: 'District 4 & 5' }));

  assert.equal(url.searchParams.get('query'), 'District 4 & 5، القاهرة الجديدة، مصر');
});
