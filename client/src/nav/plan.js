export function planToWaypoints(plan, origin) {
  const stops = Array.isArray(plan?.stops) ? plan.stops : [];
  return [
    origin,
    ...stops.map((s) => ({
      lat: s.lat,
      lon: s.lon,
      label: s.label,
      // Kept for the legs' tooltip (full address); names on screen are short.
      ...(s.address ? { address: s.address } : {}),
    })),
  ];
}

// 'coffee_shop' -> 'Coffee shop'. Provider enum strings only.
export function placeTypeLabel(primaryType) {
  if (typeof primaryType !== 'string' || !/^[a-z_]+$/.test(primaryType)) return '';
  const words = primaryType.replace(/_/g, ' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
}

const ALT_PARKING = { verified: '♿ verified', not_available: '♿ not available', not_verified: '♿ unknown' };
const ALT_HOURS = { open: 'open at arrival', closed: 'closed at arrival', unknown: 'hours unknown' };

// Change-dropdown text: "Name · +1.2 km detour · ♿ verified · open at arrival".
// Facts are the server's checks at this stop's arrival time; unknown stays unknown.
export function alternativeOptionLabel(alt) {
  const parts = [alt?.label ?? 'Unknown'];
  if (Number.isFinite(alt?.detourKm)) parts.push(`+${alt.detourKm.toFixed(1)} km detour`);
  if (ALT_PARKING[alt?.accessibleParking]) parts.push(ALT_PARKING[alt.accessibleParking]);
  if (ALT_HOURS[alt?.openAtArrival]) parts.push(ALT_HOURS[alt.openAtArrival]);
  else if (alt?.openNow === true) parts.push('open now');
  else if (alt?.openNow === false) parts.push('closed now');
  return parts.join(' · ');
}

// Name and street only for cards ("Irving Oil · 52 Kenmount Rd"); the full address goes in a tooltip.
export function placeShortLabel(place) {
  const label = String(place?.label ?? '').trim();
  const address = String(place?.address ?? '').trim();
  const name = label.split(',')[0].trim() || address.split(',')[0].trim() || 'Unknown';
  const street = address.split(',')[0].trim();
  return {
    name,
    street: street && street !== name && !name.includes(street) ? street : '',
    title: address && address !== name ? (address.startsWith(name) ? address : `${name}, ${address}`) : label || name,
  };
}

// Clarification button: place name on line 1, address once on line 2.
// Drops the address from the label when the label already carries it (whole, or as its tail).
export function clarificationOptionLines(opt) {
  const label = String(opt?.label ?? '').trim();
  const address = String(opt?.address ?? '').trim();
  const low = (v) => v.toLowerCase();
  if (!address) return { name: label || 'Unknown', address: '' };
  if (!label) return { name: address, address: '' };
  let name = label;
  const at = low(label).indexOf(low(address));
  if (at >= 0) {
    name = label.slice(0, at) + label.slice(at + address.length);
  } else {
    const comma = label.indexOf(',');
    const rest = comma > 0 ? label.slice(comma + 1).trim() : '';
    if (rest && low(address).startsWith(low(rest))) name = label.slice(0, comma);
  }
  name = name.replace(/^[\s,·–—-]+|[\s,·–—-]+$/g, '');
  if (!name) return { name: label, address: '' };
  return { name, address: low(name) === low(address) ? '' : address };
}

// History line: names only, every stop in order ("My location → Kenmount Gas → Avalon Mall").
export function tripRouteNames(stops) {
  if (!Array.isArray(stops) || stops.length === 0) return '';
  return stops.map((s) => placeShortLabel(s).name).join(' → ');
}

/**
 * The plan's single arrival line, from the server's feasibility result.
 * With a deadline: "Arrives 4:11 PM · 18 min before 4:30 PM deadline"; without: "Arrives 4:11 PM · 23 min total".
 * formatTime is passed in so tests do not depend on the machine's locale.
 */
export function arrivalLine(feasibility, formatTime) {
  if (!feasibility?.arrivalAt) return '';
  const arrives = `Arrives ${formatTime(feasibility.arrivalAt)}`;
  if (Number.isFinite(feasibility.slackMin)) {
    const deadline = new Date(new Date(feasibility.arrivalAt).getTime() + feasibility.slackMin * 60_000);
    const when = formatTime(deadline.toISOString());
    return feasibility.slackMin >= 0
      ? `${arrives} · ${feasibility.slackMin} min before ${when} deadline`
      : `${arrives} · ${Math.abs(feasibility.slackMin)} min after ${when} deadline`;
  }
  return Number.isFinite(feasibility.totalMin) ? `${arrives} · ${feasibility.totalMin} min total` : arrives;
}

/**
 * Button text for an alternative of an infeasible plan (all computed by the server):
 * "Drop Kenmount Cafe (27 min, 7 min late)", "Drop Kenmount Gas: removes a stop you asked for (…)",
 * "Swap Water Street Pharmacy for Elizabeth Ave Pharmacy (…)", "Keep all stops, arrive at 4:43 PM (42 min)".
 * The later-arrival time is formatted here, in the user's locale, from the server's feasibility.
 */
export function planAlternativeLabel(alt, formatTime) {
  const f = alt?.feasibility ?? {};
  if (alt?.kind === 'later' && f.arrivalAt && Number.isFinite(f.slackMin)) {
    const at = new Date(new Date(f.arrivalAt).getTime() + f.slackMin * 60_000).toISOString();
    return `Keep all stops, arrive at ${formatTime(at)} (${alt.totalMin} min)`;
  }
  const text = alt?.label ?? `Drop ${alt?.droppedStop?.label ?? 'stop'}`;
  const timing = alt?.feasible ? 'feasible' : `${Math.abs(alt?.slackMin ?? 0)} min late`;
  return `${text} (${alt?.totalMin} min, ${timing})`;
}

/**
 * The "Confirm change" line for a mid-trip change, from the server's diff:
 * "Added: Elizabeth Ave Pharmacy after Kenmount Gas · ETA 4:11 PM → 4:19 PM · still 11 min before 4:30 PM".
 * late: the new plan misses the deadline (shown in red).
 */
export function changeSummary(diff, formatTime) {
  if (!diff) return { text: '', late: false };
  const name = (label) => placeShortLabel({ label }).name;
  const parts = [];
  for (const a of diff.added ?? []) parts.push(`Added: ${name(a.label)} after ${name(a.afterLabel)}`);
  if (diff.removed?.length) parts.push(`Removed: ${diff.removed.map((r) => name(r.label)).join(', ')}`);
  if (parts.length === 0) parts.push('Same stops');
  if (diff.etaBefore && diff.etaAfter) parts.push(`ETA ${formatTime(diff.etaBefore)} → ${formatTime(diff.etaAfter)}`);
  else if (diff.etaAfter) parts.push(`ETA ${formatTime(diff.etaAfter)}`);
  const late = diff.feasible === false;
  if (diff.deadline && Number.isFinite(diff.slackMin)) {
    const min = Math.round(Math.abs(diff.slackMin));
    parts.push(
      late
        ? `${min} min after ${formatTime(diff.deadline)} deadline`
        : `still ${min} min before ${formatTime(diff.deadline)}`
    );
  }
  return { text: parts.join(' · '), late };
}
