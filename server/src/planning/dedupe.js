// Merge duplicate geocode results (pure). Providers sometimes return the same place twice
// (e.g. a mall and its main entrance); counting both would trigger a needless clarification.

export const DUPLICATE_RADIUS_M = 150;

export function distanceM(a, b) {
  const R = 6_371_000;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLon = toRad(b.lon - a.lon);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

function nameOf(place) {
  const name = place?.name ?? String(place?.label ?? '').split(',')[0];
  return String(name ?? '').trim().toLowerCase();
}

function addressOf(place) {
  return String(place?.address ?? place?.formattedAddress ?? place?.label ?? '');
}

function isSamePlace(a, b) {
  if (![a.lat, a.lon, b.lat, b.lon].every(Number.isFinite)) return false;
  const na = nameOf(a);
  const nb = nameOf(b);
  if (!na || !nb || !(na.includes(nb) || nb.includes(na))) return false;
  return distanceM(a, b) <= DUPLICATE_RADIUS_M;
}

// Same place = within 150 m and one name contains the other (case-insensitive).
// Keeps the entry with the fuller address, at the position of the first one seen.
export function dedupePlaces(places) {
  const kept = [];
  for (const place of places ?? []) {
    const idx = kept.findIndex((k) => isSamePlace(k, place));
    if (idx === -1) {
      kept.push(place);
    } else if (addressOf(place).length > addressOf(kept[idx]).length) {
      kept[idx] = place;
    }
  }
  return kept;
}
