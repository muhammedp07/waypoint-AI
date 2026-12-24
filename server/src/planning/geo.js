// Straight-line geometry on {lat, lon} points (pure). Used for ranking and limits, never shown as travel time.

const EARTH_RADIUS_M = 6_371_000;
const toRad = (d) => (d * Math.PI) / 180;

export function haversineM(a, b) {
  const dLat = toRad(b.lat - a.lat);
  const dLon = toRad(b.lon - a.lon);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.sqrt(h));
}

// Midpoint of a short segment. Plain averaging is accurate enough at city scale.
export function midpoint(a, b) {
  return { lat: (a.lat + b.lat) / 2, lon: (a.lon + b.lon) / 2 };
}

export function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

// Extra straight-line distance of going origin -> candidate -> destination instead of origin -> destination.
export function detourM(origin, candidate, destination) {
  return haversineM(origin, candidate) + haversineM(candidate, destination) - haversineM(origin, destination);
}

export function isPoint(p) {
  return Number.isFinite(p?.lat) && Number.isFinite(p?.lon);
}
