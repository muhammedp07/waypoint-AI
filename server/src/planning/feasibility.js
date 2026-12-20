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

export function evaluatePlan({ route, stops = [], now, deadline = null }) {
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
      reasons.push(
        `Arrives ${Math.abs(slackMin)} min late (${totalMin} min total: ${driveMin} min drive + ${stopMin} min stops).`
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

export async function alternatives({ stops = [], origin, now, deadline = null, routeFn }) {
  if (typeof routeFn !== 'function') {
    throw new Error('routeFn is required to compute alternatives.');
  }

  const options = [];
  const lastIndex = stops.length - 1;

  for (let i = 0; i < lastIndex; i += 1) {
    const candidate = stops[i];
    if (candidate.required !== false) continue;

    const remaining = stops.filter((_, idx) => idx !== i);
    const waypoints = origin
      ? [{ lat: origin.lat, lon: origin.lon }, ...remaining.map((s) => ({ lat: s.lat, lon: s.lon }))]
      : remaining.map((s) => ({ lat: s.lat, lon: s.lon }));

    const route = await routeFn(waypoints);
    const feasibility = evaluatePlan({ route, stops: remaining, now, deadline });

    options.push({
      droppedStop: candidate,
      stops: remaining,
      route,
      feasibility,
      totalMin: feasibility.totalMin,
      driveMin: feasibility.driveMin,
      stopMin: feasibility.stopMin,
      slackMin: feasibility.slackMin,
      feasible: feasibility.feasible,
    });
  }

  return options.sort((a, b) => {
    if (a.feasible !== b.feasible) return a.feasible ? -1 : 1;
    return a.totalMin - b.totalMin;
  });
}
