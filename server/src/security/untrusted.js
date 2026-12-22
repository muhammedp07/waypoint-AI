// Pure helpers for text that comes from third parties (e.g. place descriptions).
// This regex detector is a last line of defence; it can be bypassed. The primary
// controls are the tool allow-list and refs-not-coordinates in the planner.

export const INJECTION_PATTERNS = [
  { name: 'ignore_instructions', re: /ignore (all |any )?(previous|prior|above) instructions/i },
  { name: 'disregard_instructions', re: /disregard .*instructions/i },
  { name: 'you_are_now', re: /you are now/i },
  { name: 'system_prompt', re: /system prompt/i },
  { name: 'developer_mode', re: /developer mode/i },
  { name: 'send_data', re: /send .*(location|coordinates|data)/i },
  { name: 'url', re: /https?:\/\//i },
  { name: 'api_key', re: /api[_ -]?key/i },
  { name: 'password', re: /password/i },
  { name: 'reveal', re: /reveal/i },
];

export const REMOVED_TEXT = '[removed: text contained instructions]';

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u200B-\u200F\u2028-\u202E\u2060-\u206F\uFEFF]/g;

export function sanitizeUntrusted(text, maxLen = 300) {
  if (text == null) return { text: null, injectionSuspected: false, matched: [] };
  const cleaned = String(text)
    .replace(CONTROL_CHARS, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  // Detect on the full cleaned text so truncation cannot hide a payload.
  const matched = INJECTION_PATTERNS.filter((p) => p.re.test(cleaned)).map((p) => p.name);
  if (matched.length > 0) {
    return { text: REMOVED_TEXT, injectionSuspected: true, matched };
  }
  return { text: cleaned.slice(0, maxLen), injectionSuspected: false, matched: [] };
}

const URL_RE = /\b(?:https?:\/\/|www\.)\S+/gi;

// Removes URLs from model-authored text shown to the user (e.g. plan notes).
export function stripUrls(text) {
  if (text == null) return text;
  return String(text).replace(URL_RE, '').replace(/\s+/g, ' ').trim();
}
