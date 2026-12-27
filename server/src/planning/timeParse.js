// Deterministic time expressions in the user's words. Code, not the model, decides the deadline
// when the text has one ("in 20 minutes", "within 1 hour", "by 4:30 pm", "before 16:30").
import { deadlineFromLocal, localTimeOf } from './feasibility.js';

const MAX_RELATIVE_MIN = 1440;

// A clock time, a relative time, or an explicit removal. "keep my deadline" is none of these.
const DEADLINE_CHANGE_RES = [
  /\b\d{1,2}:\d{2}\b/,
  /\b\d{1,2}\s*(?:am|pm|a\.m\.|p\.m\.)/i,
  /\b(?:before|by|until)\s+\d{1,2}\b/i,
  /\b(?:in|within)\s+\d+\s*(?:min|mins|minutes|h|hr|hrs|hours?)\b/i,
  /\bno (?:longer (?:a |any )?)?deadline\b/i,
  /\b(?:remove|drop|forget|ignore|cancel|clear)\s+(?:the|my)\s+deadline\b/i,
];

export function changesDeadline(text) {
  const t = String(text ?? '');
  return DEADLINE_CHANGE_RES.some((re) => re.test(t));
}

// "in 20 minutes", "within 1.5 hours", "in 2 hrs", "in 45 mins".
const RELATIVE_RE = /\b(?:in|within)\s+(\d+(?:\.\d+)?)\s*(minutes?|mins?|hours?|hrs?|h)\b/i;
// "by 4:30 pm", "before 5pm", "by 16:30", "until 4:30". A bare hour ("by 5") is too vague: not matched.
const CLOCK_RE = /\b(?:by|before|until)\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm|a\.m\.|p\.m\.)?(?![\w:])/i;

const pad = (n) => String(n).padStart(2, '0');

// "21:52" -> "9:52 PM".
export function formatLocalTime12(localTime) {
  const m = /^(\d{2}):(\d{2})$/.exec(localTime ?? '');
  if (!m) return String(localTime ?? '');
  const h = Number(m[1]);
  return `${h % 12 === 0 ? 12 : h % 12}:${m[2]} ${h < 12 ? 'AM' : 'PM'}`;
}

function minutesOfDay(localTime) {
  const [h, m] = localTime.split(':').map(Number);
  return h * 60 + m;
}

// Deadline `minutes` from now, cut to the whole minute so it matches its "HH:MM" (as stored on the plan).
export function relativeDeadline(minutes, clientNowIso) {
  const now = new Date(clientNowIso);
  if (Number.isNaN(now.getTime()) || !Number.isFinite(minutes)) return null;
  const at = new Date(Math.floor((now.getTime() + minutes * 60_000) / 60_000) * 60_000);
  return { deadline: at, localTime: localTimeOf(at, clientNowIso) };
}

function parseRelative(text, clientNowIso) {
  const m = RELATIVE_RE.exec(text);
  if (!m) return null;
  const value = Number(m[1]);
  const minutes = Math.round(/^h/i.test(m[2]) ? value * 60 : value);
  if (!(minutes >= 1 && minutes <= MAX_RELATIVE_MIN)) return null;
  const rel = relativeDeadline(minutes, clientNowIso);
  if (!rel) return null;
  return {
    kind: 'relative',
    index: m.index,
    minutes,
    phrase: `in ${minutes} min`,
    label: `${minutes} min deadline (${formatLocalTime12(rel.localTime)})`,
    ...rel,
  };
}

function parseClock(text, clientNowIso) {
  const m = CLOCK_RE.exec(text);
  if (!m) return null;
  const rawHour = m[1];
  let hour = Number(rawHour);
  const minute = Number(m[2] ?? 0);
  const meridiem = m[3] ? m[3].replace(/\./g, '').toLowerCase() : null;
  if (!meridiem && m[2] === undefined) return null;
  if (minute > 59) return null;
  if (meridiem) {
    if (hour < 1 || hour > 12) return null;
    if (meridiem === 'pm' && hour < 12) hour += 12;
    if (meridiem === 'am' && hour === 12) hour = 0;
  } else if (hour > 23) {
    return null;
  } else if (hour >= 1 && hour <= 12 && !rawHour.startsWith('0')) {
    // "before 4:30" with no am/pm: the next time it comes round today (4:30 or 16:30).
    // "04:30" and "16:30" are read as written.
    const now = new Date(clientNowIso);
    if (Number.isNaN(now.getTime())) return null;
    const nowLocal = minutesOfDay(localTimeOf(now, clientNowIso));
    const next = [hour % 12, (hour % 12) + 12].find((h) => h * 60 + minute > nowLocal);
    if (next !== undefined) hour = next;
  }
  const localTime = `${pad(hour)}:${pad(minute)}`;
  let deadline;
  try {
    deadline = deadlineFromLocal(localTime, clientNowIso);
  } catch {
    return null;
  }
  const shown = formatLocalTime12(localTime);
  return { kind: 'clock', index: m.index, phrase: `by ${shown}`, label: `${shown} deadline`, localTime, deadline };
}

/**
 * The arrival deadline in the user's words, or null. Relative times count from clientNowIso.
 * Returns { kind, phrase, label, localTime ("HH:MM"), deadline (Date), minutes? }; the earliest
 * expression in the text wins.
 */
export function parseDeadlineText(text, clientNowIso) {
  const t = String(text ?? '');
  if (!t || typeof clientNowIso !== 'string') return null;
  const found = [parseRelative(t, clientNowIso), parseClock(t, clientNowIso)].filter(Boolean);
  if (found.length === 0) return null;
  found.sort((a, b) => a.index - b.index);
  const { index, ...rest } = found[0];
  return rest;
}
