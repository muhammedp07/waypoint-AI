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

export const LOCATION_WORDS = [
  'st',
  'saint',
  "john's",
  'johns',
  'nl',
  'newfoundland',
  'labrador',
  'canada',
  'near',
  'in',
  'at',
  'the',
  'a',
  'an',
  'to',
  'of',
  'me',
  'take',
  'and',
  'stop',
  'for',
  'on',
  'way',
];

const LOCATION_WORD_SET = new Set(LOCATION_WORDS);
const GENERIC_TERM_SET = new Set(GENERIC_TERMS);
const GENERIC_TERMS_BY_LENGTH = GENERIC_TERMS.slice().sort((a, b) => b.length - a.length);
const LEADING_MODIFIER_RE = /^(?:the|a|an|nearest|closest|my)\s+/;

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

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

export function tokens(s) {
  if (typeof s !== 'string') return [];
  return s
    .toLowerCase()
    .split(/[^a-z']+/)
    .map((t) => t.replace(/^'+|'+$/g, ''))
    .filter((t) => t.length >= 2 && !LOCATION_WORD_SET.has(t));
}

export function addsUngroundedName({ query, userText, originLabel }) {
  const queryTokens = tokens(query);
  if (queryTokens.length === 0) return false;
  const grounded = new Set([...tokens(userText), ...tokens(originLabel)]);
  return queryTokens.some((t) => !grounded.has(t));
}

// Every generic term in the text, longest first (e.g. "gas station" before "gas").
export function extractGenericTerms(userText) {
  if (typeof userText !== 'string' || !userText.trim()) return [];
  const lower = userText.toLowerCase();
  return GENERIC_TERMS_BY_LENGTH.filter((term) => new RegExp(`\\b${escapeRegExp(term)}\\b`).test(lower));
}

export function extractGenericTerm(userText) {
  if (typeof userText !== 'string' || !userText.trim()) return null;
  const lower = userText.toLowerCase();
  for (const term of GENERIC_TERMS_BY_LENGTH) {
    const re = new RegExp(`\\b${escapeRegExp(term)}\\b`);
    if (re.test(lower)) return term;
  }
  return null;
}
