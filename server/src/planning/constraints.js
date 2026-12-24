// Stop constraints, verified in code from provider data (pure). The model only extracts intent:
// which constraint the user asked for and whether it is a must or a preference.
// Unknown data is never treated as satisfied.
import { detourM as detourOf, isPoint } from './geo.js';
import { fitsCategory, rankPlaces } from './placeTypes.js';

// Qualities map data cannot verify. Any quality is reported as unverifiable, never as satisfied;
// this list is the common ones the planner and the fake model look for.
export const UNVERIFIABLE = ['quiet', 'clean', 'safe', 'cheap', 'friendly', 'nice'];

export const CONSTRAINT_LABELS = {
  accessibleParking: 'accessible parking',
  openAtArrival: 'open at arrival',
  maxDetourKm: 'detour limit',
};

// Dropdown alternatives per stop.
export const MAX_ALTERNATIVES = 5;

const CATEGORY_NOUNS = {
  gas_station: 'gas station',
  cafe: 'coffee shop',
  pharmacy: 'pharmacy',
  electric_vehicle_charging_station: 'charging station',
  restaurant: 'restaurant',
  parking: 'parking',
};

const MIN_PER_DAY = 24 * 60;
const MIN_PER_WEEK = 7 * MIN_PER_DAY;

const LEVELS = new Set(['must', 'prefer']);

function minuteOfWeek(point) {
  if (!point || !Number.isInteger(point.day)) return null;
  return point.day * MIN_PER_DAY + (point.hour ?? 0) * 60 + (point.minute ?? 0);
}

/**
 * Is a place open at `date`, from Google-style regular opening periods?
 * periods: [{ open: { day, hour, minute }, close?: { day, hour, minute } }], day 0 = Sunday, place-local time.
 * Returns true / false, or null when hours or the UTC offset are unknown.
 * Overnight periods (close on a later day, or wrapping Saturday -> Sunday) are handled;
 * a period with an open time and no close means open 24 hours.
 */
export function isOpenAt(periods, utcOffsetMinutes, date) {
  if (!Array.isArray(periods) || periods.length === 0) return null;
  if (!Number.isFinite(utcOffsetMinutes)) return null;
  const time = date instanceof Date ? date.getTime() : new Date(date).getTime();
  if (!Number.isFinite(time)) return null;

  const local = new Date(time + utcOffsetMinutes * 60_000);
  const t = local.getUTCDay() * MIN_PER_DAY + local.getUTCHours() * 60 + local.getUTCMinutes();

  let usable = false;
  for (const period of periods) {
    const start = minuteOfWeek(period?.open);
    if (start === null) continue;
    usable = true;
    if (!period.close) return true; // open 24 hours
    let end = minuteOfWeek(period.close);
    if (end === null) continue;
    if (end <= start) end += MIN_PER_WEEK; // wraps past Saturday night
    if ((t >= start && t < end) || (t + MIN_PER_WEEK >= start && t + MIN_PER_WEEK < end)) return true;
  }
  return usable ? false : null;
}

export function normalizeConstraints(constraints) {
  const c = constraints ?? {};
  const qualities = Array.isArray(c.qualities)
    ? [...new Set(c.qualities.map((q) => String(q).toLowerCase().replace(/[^a-z -]/g, '').trim()).filter(Boolean))]
    : [];
  const maxDetourKm = Number.isFinite(c.maxDetourKm) && c.maxDetourKm > 0 ? c.maxDetourKm : null;
  return {
    ...(LEVELS.has(c.accessibleParking) ? { accessibleParking: c.accessibleParking } : {}),
    openAtArrival: LEVELS.has(c.openAtArrival) ? c.openAtArrival : 'prefer',
    ...(qualities.length ? { qualities } : {}),
    // A number the user gave is a limit (must); a plain "on the way" is sent as prefer.
    ...(maxDetourKm ? { maxDetourKm, maxDetourLevel: LEVELS.has(c.maxDetourLevel) ? c.maxDetourLevel : 'must' } : {}),
  };
}

/**
 * Check one place against a stop's constraints at its arrival time.
 * opts.detourM: straight-line detour of this place off origin -> destination (null = unknown);
 * opts.isDestination: the detour limit does not apply to the destination itself.
 * Returns { satisfied, violated, unknown } as [{ constraint, level }], plus unverifiable qualities.
 */
export function checkStop(place, constraints, arrivalAt, opts = {}) {
  const c = normalizeConstraints(constraints);
  const out = { satisfied: [], violated: [], unknown: [], unverifiable: c.qualities ?? [] };
  const put = (value, entry) => {
    if (value === true) out.satisfied.push(entry);
    else if (value === false) out.violated.push(entry);
    else out.unknown.push(entry);
  };

  if (c.accessibleParking) {
    const parking = typeof place?.wheelchairParking === 'boolean' ? place.wheelchairParking : null;
    put(parking, { constraint: 'accessibleParking', level: c.accessibleParking });
  }
  const open = arrivalAt ? isOpenAt(place?.openingPeriods, place?.utcOffsetMinutes, arrivalAt) : null;
  put(open, { constraint: 'openAtArrival', level: c.openAtArrival });
  if (c.maxDetourKm && !opts.isDestination) {
    const within = Number.isFinite(opts.detourM) ? opts.detourM <= c.maxDetourKm * 1000 : null;
    put(within, { constraint: 'maxDetourKm', level: c.maxDetourLevel });
  }
  return out;
}

// 'must' constraints that are not verified as met (violated or unknown).
export function failingMusts(check) {
  return [...check.violated, ...check.unknown].filter((e) => e.level === 'must');
}

/**
 * Arrival time at each stop: route legs plus the dwell time of earlier stops.
 * Returns an array of Date (or null for every stop when the route has no usable legs).
 */
export function stopArrivalTimes(route, stops, now) {
  const legs = Array.isArray(route?.legs) ? route.legs : [];
  const nowMs = (now instanceof Date ? now : new Date(now)).getTime();
  const legMin = legs.map((leg) =>
    Number.isFinite(leg?.durationMin) ? leg.durationMin : Number.isFinite(leg?.durationS) ? leg.durationS / 60 : null
  );
  if (legMin.length !== stops.length || legMin.some((m) => m === null) || !Number.isFinite(nowMs)) {
    return stops.map(() => null);
  }
  let elapsedMin = 0;
  return stops.map((stop, i) => {
    elapsedMin += legMin[i];
    const arrival = new Date(nowMs + elapsedMin * 60_000);
    elapsedMin += Number.isFinite(stop?.durationMin) ? stop.durationMin : 0;
    return arrival;
  });
}

function statusOf(check, constraint, labels) {
  if (check.satisfied.some((e) => e.constraint === constraint)) return labels[0];
  if (check.violated.some((e) => e.constraint === constraint)) return labels[1];
  if (check.unknown.some((e) => e.constraint === constraint)) return labels[2];
  return undefined;
}

// Short reason for a swap, e.g. 'accessible parking' or 'detour under 2 km'.
export function constraintLabel(constraint, constraints) {
  if (constraint === 'maxDetourKm') return `detour under ${constraints?.maxDetourKm} km`;
  return CONSTRAINT_LABELS[constraint];
}

export function conflictReason(stop, constraint) {
  const noun = CATEGORY_NOUNS[stop?.category];
  if (!noun) return `${stop?.label ?? 'Stop'}: ${CONSTRAINT_LABELS[constraint]} not verified`;
  if (constraint === 'accessibleParking') return `No ${noun} nearby has verified accessible parking`;
  if (constraint === 'maxDetourKm') return `No ${noun} nearby is within ${stop.constraints?.maxDetourKm} km of your way`;
  return `No ${noun} nearby is verified open at arrival`;
}

function warningText(stop, constraint) {
  if (constraint === 'accessibleParking') return `No accessible parking: ${stop.label}`;
  if (constraint === 'maxDetourKm') return `Detour over ${stop.constraints?.maxDetourKm} km: ${stop.label}`;
  return `Closed at arrival: ${stop.label}`;
}

const PARKING_STATUS = ['verified', 'not_available', 'not_verified'];
const HOURS_STATUS = ['open', 'closed', 'unknown'];
const round1 = (n) => Math.round(n * 10) / 10;

function triState(value, labels) {
  return value === true ? labels[0] : value === false ? labels[1] : labels[2];
}

// Detour of `place` off origin -> destination, or null when it cannot be computed.
export function stopDetourM(place, origin, destination) {
  return isPoint(origin) && isPoint(place) && isPoint(destination) ? detourOf(origin, place, destination) : null;
}

/**
 * Change-dropdown options for one stop: same-kind places only (unless the stop itself is not), a 'must' detour
 * limit filters, then ranked like search results, top MAX_ALTERNATIVES. Each shows verified facts
 * at this stop's arrival time.
 */
function annotateAlternatives(stop, { place, places, origin, destination, arrivalAt, isDestination }) {
  const c = normalizeConstraints(stop.constraints);
  let candidates = stop.alternatives.map((alt) => ({ ...alt, ...(places?.get?.(alt.ref) ?? {}), ref: alt.ref }));
  if (fitsCategory(place, stop.category)) candidates = candidates.filter((p) => fitsCategory(p, stop.category));
  const ranked = rankPlaces(
    candidates,
    stop.category,
    isDestination ? { center: origin } : { origin, destination }
  ).filter((p) => !(c.maxDetourLevel === 'must' && Number.isFinite(p.detourM) && p.detourM > c.maxDetourKm * 1000));
  return ranked.slice(0, MAX_ALTERNATIVES).map((p) => ({
    ref: p.ref,
    label: p.label,
    address: p.address ?? null,
    openNow: p.openNow ?? null,
    primaryType: p.primaryType ?? null,
    ...(Number.isFinite(p.detourM) ? { detourKm: round1(p.detourM / 1000) } : {}),
    accessibleParking: triState(typeof p.wheelchairParking === 'boolean' ? p.wheelchairParking : null, PARKING_STATUS),
    openAtArrival: triState(arrivalAt ? isOpenAt(p.openingPeriods, p.utcOffsetMinutes, arrivalAt) : null, HOURS_STATUS),
  }));
}

/**
 * Final, honest per-stop checks for a route. `places` maps ref -> place with provider data.
 * Returns stops with `checks`, plus plan-level conflicts (unmet musts), warnings (unmet
 * preferences) and unverifiable quality notes.
 */
export function annotateStops(stops, { route, now, places, origin }) {
  const arrivals = stopArrivalTimes(route, stops, now);
  const lastIdx = stops.length - 1;
  const destination = stops[lastIdx];
  const conflicts = [];
  const warnings = [];
  const qualities = new Set();

  const annotated = stops.map((stop, i) => {
    const place = places?.get?.(stop.ref) ?? stop;
    const isDestination = i === lastIdx;
    const detourM = isDestination ? null : stopDetourM(place, origin, destination);
    const check = checkStop(place, stop.constraints, arrivals[i], { detourM, isDestination });
    for (const e of failingMusts(check)) conflicts.push(conflictReason(stop, e.constraint));
    for (const e of check.violated.filter((v) => v.level === 'prefer')) warnings.push(warningText(stop, e.constraint));
    check.unverifiable.forEach((q) => qualities.add(q));
    if (stop.typeWarning) warnings.push(stop.typeWarning);
    return {
      ...stop,
      ...(Array.isArray(stop.alternatives)
        ? {
            alternatives: annotateAlternatives(stop, {
              place, places, origin, destination, arrivalAt: arrivals[i], isDestination,
            }),
          }
        : {}),
      checks: {
        arrivalAt: arrivals[i] ? arrivals[i].toISOString() : null,
        accessibleParking: statusOf(check, 'accessibleParking', PARKING_STATUS),
        openAtArrival: statusOf(check, 'openAtArrival', HOURS_STATUS),
        ...(Number.isFinite(detourM) ? { detourKm: round1(detourM / 1000) } : {}),
        ...(statusOf(check, 'maxDetourKm', ['within', 'over', 'unknown'])
          ? { detourLimit: statusOf(check, 'maxDetourKm', ['within', 'over', 'unknown']) }
          : {}),
        ...(check.unverifiable.length ? { unverifiable: check.unverifiable } : {}),
      },
    };
  });

  return {
    stops: annotated,
    conflicts: [...new Set(conflicts)],
    warnings: [...new Set(warnings)],
    unverifiable: [...qualities].map((q) => `'${q}' can't be verified from map data`),
  };
}
