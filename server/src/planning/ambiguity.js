export const GENERIC_TERMS = [
  'mall',
  'shopping centre',
  'shopping center',
  'plaza',
  'hospital',
  'airport',
  'university',
  'college',
  'school',
  'park',
  'beach',
  'gas station',
  'gas',
  'pharmacy',
  'drugstore',
  'coffee shop',
  'cafe',
  'coffee',
  'grocery store',
  'supermarket',
  'restaurant',
  'hotel',
  'library',
  'gym',
  'bank',
  'downtown',
];

const GENERIC_TERM_SET = new Set(GENERIC_TERMS);
const LEADING_MODIFIER_RE = /^(?:the|a|an|nearest|closest|my)\s+/;

export function normalizeQuery(query) {
  if (typeof query !== 'string') return '';
  let text = query.trim().toLowerCase();
  while (LEADING_MODIFIER_RE.test(text)) {
    text = text.replace(LEADING_MODIFIER_RE, '').trim();
  }
  return text;
}

export function isGenericQuery(query) {
  return GENERIC_TERM_SET.has(normalizeQuery(query));
}

export function needsClarification({ query, results }) {
  return isGenericQuery(query) && Array.isArray(results) && results.length >= 2;
}
