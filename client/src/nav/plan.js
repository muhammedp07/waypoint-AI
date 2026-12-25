export function planToWaypoints(plan, origin) {
  const stops = Array.isArray(plan?.stops) ? plan.stops : [];
  return [
    origin,
    ...stops.map((s) => ({
      lat: s.lat,
      lon: s.lon,
      label: s.label,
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
