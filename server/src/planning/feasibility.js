const TIME_RE = /^(\d{2}):(\d{2})$/;
const ISO_OFFSET_RE = /^(\d{4}-\d{2}-\d{2})T.*(Z|[+-]\d{2}:\d{2})$/;

function round1(value) {
  return Math.round(value * 10) / 10;
}

export function deadlineFromLocal(localTime, clientNowIso) {
  const timeMatch = typeof localTime === 'string' ? TIME_RE.exec(localTime) : null;
  if (!timeMatch) {
    throw new Error(`Invalid local time format: ${localTime}`);
  }
  const hour = Number(timeMatch[1]);
  const minute = Number(timeMatch[2]);
  if (hour > 23 || minute > 59) {
    throw new Error(`Invalid local time value: ${localTime}`);
  }

  const isoMatch = typeof clientNowIso === 'string' ? ISO_OFFSET_RE.exec(clientNowIso) : null;
  if (!isoMatch) {
    throw new Error(`Invalid clientNowIso with offset: ${clientNowIso}`);
  }

  const [, datePart, offsetPart] = isoMatch;
  const parsed = new Date(`${datePart}T${localTime}:00${offsetPart}`);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error(`Could not construct deadline from ${localTime} and ${clientNowIso}`);
  }
  return parsed;
}

// deadlineLabel (optional): how the user gave the deadline ("20 min deadline (9:52 PM)", "4:30 PM deadline").
export function evaluatePlan({ route, stops = [], now, deadline = null, deadlineLabel = null }) {
  const nowDate = now instanceof Date ? now : new Date(now);
  const deadlineDate =
    deadline == null ? null : deadline instanceof Date ? deadline : new Date(deadline);

  const driveMin = round1(
    Number.isFinite(route?.durationMin)
      ? route.durationMin
      : Number.isFinite(route?.durationS)
        ? route.durationS / 60
        : 0
  );

  const stopMin = round1(
    stops.reduce((sum, s) => sum + (Number.isFinite(s?.durationMin) ? s.durationMin : 0), 0)
  );

  const totalMin = round1(driveMin + stopMin);
  const arrivalAt = new Date(nowDate.getTime() + totalMin * 60_000);

  const reasons = [];
  let slackMin = null;
  let feasible = true;

  if (deadlineDate) {
    slackMin = round1((deadlineDate.getTime() - arrivalAt.getTime()) / 60_000);
    feasible = slackMin >= 0;
    if (!feasible) {
      const breakdown = `${totalMin} min total: ${driveMin} min drive + ${stopMin} min stops`;
      reasons.push(
        deadlineLabel
          ? `Misses the ${deadlineLabel}: arrives ${Math.abs(slackMin)} min late (${breakdown}).`
          : `Arrives ${Math.abs(slackMin)} min late (${breakdown}).`
      );
    }
  }

  return {
    arrivalAt,
    totalMin,
    driveMin,
    stopMin,
    feasible,
    slackMin,
    reasons,
  };
}

const ISO_TZ_RE = /(Z|([+-])(\d{2}):(\d{2}))$/;

// Minutes east of UTC from an ISO time with an offset ("...-03:30" -> -210); 0 when absent.
function offsetMinutesOf(iso) {
  const m = typeof iso === 'string' ? ISO_TZ_RE.exec(iso) : null;
  if (!m || m[1] === 'Z') return 0;
  const minutes = Number(m[3]) * 60 + Number(m[4]);
  return m[2] === '-' ? -minutes : minutes;
}

// Local "HH:MM" of a time, in the client's UTC offset.
export function localTimeOf(date, clientNowIso) {
  const local = new Date(date.getTime() + offsetMinutesOf(clientNowIso) * 60_000);
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(local.getUTCHours())}:${pad(local.getUTCMinutes())}`;
}

function labelOf(stop) {
  return String(stop?.label ?? 'stop').split(',')[0].trim() || 'stop';
}

// Order: feasible first; then keep what the user asked for (swap, drop an optional stop, arrive later,
// and last, drop a stop they asked for); then shortest.
const KIND_RANK = { swap: 0, drop: 1, later: 2, drop_required: 3 };
const rankOf = (o) => KIND_RANK[o.kind === 'drop' && o.removesRequested ? 'drop_required' : o.kind] ?? 9;

/**
 * Alternatives for an infeasible plan, all computed in code (routes from routeFn, times from evaluatePlan):
 *   drop:  each optional stop dropped; if no stop is optional, each required non-destination stop
 *          ("removes a stop you asked for", removesRequested: true);
 *   swap:  a stop replaced by a lower-detour candidate (swapCandidates[i], best first), kept only if
 *          that makes the plan feasible; all swaps together are tried when none works alone;
 *   later: keep all stops, arrive at the earliest feasible time (needs baseRoute and a deadline).
 * Each option: { kind, label, stops, route, feasibility, totalMin, driveMin, stopMin, slackMin, feasible, ... }.
 */
export async function alternatives({
  stops = [],
  origin,
  now,
  deadline = null,
  routeFn,
  baseRoute = null,
  clientNowIso = null,
  swapCandidates = [],
}) {
  if (typeof routeFn !== 'function') {
    throw new Error('routeFn is required to compute alternatives.');
  }

  const options = [];
  const lastIndex = stops.length - 1;
  const waypointsOf = (list) => [
    ...(origin ? [{ lat: origin.lat, lon: origin.lon }] : []),
    ...list.map((s) => ({ lat: s.lat, lon: s.lon })),
  ];
  const option = (fields, list, route) => {
    const feasibility = evaluatePlan({ route, stops: list, now, deadline: fields.deadline ?? deadline });
    const { deadline: _d, ...rest } = fields;
    return {
      ...rest,
      stops: list,
      route,
      feasibility,
      totalMin: feasibility.totalMin,
      driveMin: feasibility.driveMin,
      stopMin: feasibility.stopMin,
      slackMin: feasibility.slackMin,
      feasible: feasibility.feasible,
    };
  };

  // Drop one stop: optional ones; or, when none is optional, each required stop but the destination.
  const intermediates = stops.slice(0, Math.max(0, lastIndex)).map((s, i) => ({ s, i }));
  const optional = intermediates.filter(({ s }) => s.required === false);
  const removesRequested = optional.length === 0;
  for (const { s, i } of removesRequested ? intermediates : optional) {
    const remaining = stops.filter((_, idx) => idx !== i);
    const route = await routeFn(waypointsOf(remaining));
    options.push(option({
      kind: 'drop',
      droppedStop: s,
      removesRequested,
      label: removesRequested ? `Drop ${labelOf(s)}: removes a stop you asked for` : `Drop ${labelOf(s)}`,
    }, remaining, route));
  }

  // Swap to lower-detour candidates, only when that makes the plan feasible.
  const swapAt = (picks) => stops.map((s, idx) => picks.get(idx) ?? s);
  const swapLabel = (picks) =>
    `Swap ${[...picks].map(([idx, to]) => `${labelOf(stops[idx])} for ${labelOf(to)}`).join(', ')}`;
  const firstChoice = new Map();
  for (let i = 0; i < lastIndex; i += 1) {
    const best = (swapCandidates[i] ?? [])[0];
    if (best) firstChoice.set(i, best);
  }
  let swapFound = false;
  for (const [i, to] of firstChoice) {
    const picks = new Map([[i, to]]);
    const list = swapAt(picks);
    const alt = option({ kind: 'swap', swaps: [{ stopIndex: i, from: stops[i], to }], label: swapLabel(picks) }, list, await routeFn(waypointsOf(list)));
    if (alt.feasible) {
      options.push(alt);
      swapFound = true;
    }
  }
  if (!swapFound && firstChoice.size > 1) {
    const list = swapAt(firstChoice);
    const swaps = [...firstChoice].map(([stopIndex, to]) => ({ stopIndex, from: stops[stopIndex], to }));
    const alt = option({ kind: 'swap', swaps, label: swapLabel(firstChoice) }, list, await routeFn(waypointsOf(list)));
    if (alt.feasible) options.push(alt);
  }

  // Keep every stop and arrive later: the earliest feasible time, rounded up to the minute.
  if (deadline && baseRoute) {
    const { arrivalAt } = evaluatePlan({ route: baseRoute, stops, now });
    const at = new Date(Math.ceil(arrivalAt.getTime() / 60_000) * 60_000);
    const deadlineLocalTime = localTimeOf(at, clientNowIso);
    options.push(option({
      kind: 'later',
      deadline: at,
      deadlineLocalTime,
      label: `Keep all stops, arrive at ${deadlineLocalTime}`,
    }, stops, baseRoute));
  }

  return options.sort((a, b) => {
    if (a.feasible !== b.feasible) return a.feasible ? -1 : 1;
    if (rankOf(a) !== rankOf(b)) return rankOf(a) - rankOf(b);
    return a.totalMin - b.totalMin;
  });
}
