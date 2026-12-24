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
