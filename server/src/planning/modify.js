// Mid-trip change: rebuild the planner context from a saved trip, keep its deadline, and describe
// what a modification changed. Pure helpers; the endpoint in app.js does the I/O.
import { sanitizeUntrusted } from '../security/untrusted.js';
import { deadlineFromLocal } from './feasibility.js';

export const MODIFY_NOTE = 'Modify the existing plan; keep stops and deadline unless the user asks otherwise.';
export const CURRENT_POSITION_LABEL = 'Current position';

const LOCAL_TIME_RE = /^\d{2}:\d{2}$/;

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

// Provider facts saved with a confirmed plan (see factsForPlan), else what the stop's checks recorded.
function factsOf(stop, facts) {
  const saved = facts?.[stop.ref];
  if (saved && typeof saved === 'object') return saved;
  const parking = stop.checks?.accessibleParking;
  return {
    wheelchairParking: parking === 'verified' ? true : parking === 'not_available' ? false : null,
    openingPeriods: null,
    utcOffsetMinutes: null,
    rating: null,
  };
}

/**
 * Facts of the plan's stops, by ref, so a later modification can re-check constraints honestly.
 * `places` is the planner state's place list.
 */
export function factsForPlan(stops, places) {
  const byRef = new Map((Array.isArray(places) ? places : []).map((p) => [p.ref, p]));
  const out = {};
  for (const s of Array.isArray(stops) ? stops : []) {
    const p = byRef.get(s.ref);
    if (!p) continue;
    out[s.ref] = {
      wheelchairParking: typeof p.wheelchairParking === 'boolean' ? p.wheelchairParking : null,
      openingPeriods: Array.isArray(p.openingPeriods) ? p.openingPeriods : null,
      utcOffsetMinutes: Number.isFinite(p.utcOffsetMinutes) ? p.utcOffsetMinutes : null,
      rating: Number.isFinite(p.rating) ? p.rating : null,
    };
  }
  return out;
}

// Provider label as the model sees it in the current-plan line: cleaned, short, no quotes.
function planLineLabel(label) {
  const { text } = sanitizeUntrusted(label, 80);
  return (text ?? 'Unknown').replace(/["\n]/g, "'");
}

/**
 * Planner input for "change my saved plan": the remaining stops are registered as refs p1..pN
 * (same resume shape as an answered clarification, eval case 14), the destination counts as the
 * geocoded destination so new stops are searched along the way, and every kept ref counts as
 * chosen by the user, so the grounding guard does not ask about them again.
 */
export function buildModifyInput(plan, { visitedStops = 0, rawRequest = null } = {}) {
  const all = Array.isArray(plan?.stops) ? plan.stops : [];
  const remaining = all.slice(Math.max(0, visitedStops));
  if (remaining.length === 0) return null;

  const places = remaining.map((s, i) => {
    const f = factsOf(s, plan.facts);
    return {
      ref: `p${i + 1}`,
      label: s.label ?? s.address ?? 'Unknown',
      address: s.address ?? null,
      lat: s.lat,
      lon: s.lon,
      providerPlaceId: s.providerPlaceId ?? null,
      category: s.category ?? null,
      untrustedDescription: null,
      injectionSuspected: Boolean(s.injectionSuspected),
      wheelchairParking: typeof f.wheelchairParking === 'boolean' ? f.wheelchairParking : null,
      openingPeriods: Array.isArray(f.openingPeriods) ? f.openingPeriods : null,
      utcOffsetMinutes: Number.isFinite(f.utcOffsetMinutes) ? f.utcOffsetMinutes : null,
      primaryType: typeof s.primaryType === 'string' ? s.primaryType : null,
      rating: Number.isFinite(f.rating) ? f.rating : null,
    };
  });
  const dest = places.at(-1);
  const deadlineLocalTime =
    typeof plan.deadlineLocalTime === 'string' && LOCAL_TIME_RE.test(plan.deadlineLocalTime)
      ? plan.deadlineLocalTime
      : null;

  const currentPlan = {
    stops: remaining.map((s, i) => ({
      ref: places[i].ref,
      label: places[i].label,
      category: i === remaining.length - 1 ? 'destination' : s.category ?? 'stop',
      required: s.required !== false,
      ...(s.constraints ? { constraints: s.constraints } : {}),
    })),
    deadlineLocalTime,
  };

  return {
    remaining,
    currentPlan,
    history: {
      contents: [],
      places,
      geocodeCalls: [{ query: dest.label, refs: [dest.ref] }],
      nearbyCalls: [],
      userChosenRefs: places.map((p) => p.ref),
      originalUserText: typeof rawRequest === 'string' && rawRequest ? rawRequest : null,
    },
  };
}

// 'p1 gas_station "Kenmount Gas" -> p2 destination "Avalon Mall"; deadline 17:30'
export function currentPlanLine(currentPlan) {
  const stops = currentPlan.stops
    .map((s) => `${s.ref} ${s.category}${s.required ? '' : ' (optional)'} "${planLineLabel(s.label)}"`)
    .join(' -> ');
  return `${stops}; deadline ${currentPlan.deadlineLocalTime ?? 'none'}`;
}

function stopKey(s) {
  return s?.providerPlaceId ? `id:${s.providerPlaceId}` : `${Number(s?.lat).toFixed(5)},${Number(s?.lon).toFixed(5)}`;
}

function iso(value) {
  if (value == null) return null;
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

/**
 * What a modification changed, for the "Confirm change" card.
 * before: the remaining stops of the saved plan; after: the proposed plan.
 */
export function planDiff({ before, after, etaBefore = null, clientNowIso }) {
  const beforeStops = Array.isArray(before) ? before : [];
  const afterStops = Array.isArray(after?.stops) ? after.stops : [];
  const beforeKeys = new Set(beforeStops.map(stopKey));
  const afterKeys = new Set(afterStops.map(stopKey));

  const added = [];
  afterStops.forEach((s, i) => {
    if (beforeKeys.has(stopKey(s))) return;
    added.push({
      label: s.label ?? 'Stop',
      afterLabel: i === 0 ? CURRENT_POSITION_LABEL : afterStops[i - 1].label ?? 'Stop',
    });
  });
  const removed = beforeStops.filter((s) => !afterKeys.has(stopKey(s))).map((s) => ({ label: s.label ?? 'Stop' }));

  let deadline = null;
  if (after?.deadlineLocalTime && clientNowIso) {
    try {
      deadline = iso(deadlineFromLocal(after.deadlineLocalTime, clientNowIso));
    } catch {
      deadline = null;
    }
  }
  const f = after?.feasibility ?? {};
  return {
    added,
    removed,
    etaBefore: iso(etaBefore),
    etaAfter: iso(f.arrivalAt),
    deadline,
    // Time only, like feasibility.feasible; unmet 'must' constraints are reported in plan.conflict.
    feasible: f.feasible !== false,
    slackMin: Number.isFinite(f.slackMin) ? f.slackMin : null,
  };
}
