(function (root) {
  function normalizeArabic(text) {
    if (text === null || text === undefined) return "";
    return String(text)
      .replace(/[\u0660-\u0669]/g, digit => String(digit.charCodeAt(0) - 0x0660))
      .replace(/[\u06F0-\u06F9]/g, digit => String(digit.charCodeAt(0) - 0x06F0))
      .replace(/[أإآا]/g, 'ا')
      .replace(/[ىي]/g, 'ي')
      .replace(/ة/g, 'ه')
      .replace(/\s+/g, '')
      .toLowerCase();
  }

  function isRowNumberQuery(query) {
    return /^(?:\d+|c\d+)$/i.test(normalizeArabic(query));
  }

  function matchesRowNumber(rowNumber, query) {
    return normalizeArabic(rowNumber) === normalizeArabic(query);
  }

  function buildMapUrl(item) {
    const area = item || {};
    const areaName = String(area.ar || '').trim() || String(area.en || '').trim();
    const query = [areaName, 'القاهرة الجديدة', 'مصر'].filter(Boolean).join('، ');
    const params = new URLSearchParams({ api: '1', query, hl: 'ar' });
    return `https://www.google.com/maps/search/?${params.toString()}`;
  }

  const searchUtils = { normalizeArabic, isRowNumberQuery, matchesRowNumber, buildMapUrl };
  root.AmaSushiSearch = searchUtils;

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = searchUtils;
  }
})(typeof globalThis !== 'undefined' ? globalThis : window);
