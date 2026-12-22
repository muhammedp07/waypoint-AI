// Scrubs secrets and precise locations from strings before they reach logs.
const RULES = [
  [/AIza[0-9A-Za-z_-]{20,}/g, '[key]'],
  [/Bearer\s+\S+/g, 'Bearer [token]'],
  [/-?\d{1,3}\.\d{4,}/g, '[coord]'],
];

export function redact(str) {
  if (str == null) return str;
  let out = typeof str === 'string' ? str : String(str);
  for (const [re, replacement] of RULES) out = out.replace(re, replacement);
  return out;
}
