import { config } from '../../config.js';
import { ProviderError } from '../../errors.js';

const BASE = 'https://api.openrouteservice.org';
const TIMEOUT_MS = 8000;

async function orsFetch(path, { method = 'GET', body, query } = {}) {
  const url = new URL(path, BASE);
  for (const [k, v] of Object.entries(query ?? {})) {
    if (v !== undefined) url.searchParams.set(k, String(v));
  }
  let res;
  try {
    res = await fetch(url, {
      method,
      headers: {
        Authorization: config.ORS_API_KEY,
        'Content-Type': 'application/json',
        Accept: 'application/json, application/geo+json',
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    throw new ProviderError('Maps provider is unreachable or timed out.', {
      status: 503,
      code: 'PROVIDER_UNAVAILABLE',
    });
  }
  if (!res.ok) {
    throw new ProviderError(`Maps provider returned HTTP ${res.status}.`, {
      status: res.status === 429 ? 429 : 502,
      code: res.status === 429 ? 'PROVIDER_RATE_LIMITED' : 'PROVIDER_ERROR',
    });
  }
  return res.json();
}

// ORS uses [lon, lat]. Everything inside OUR app uses {lat, lon}. Conversion happens ONLY here.
export async function geocode(text, focus) {
  const data = await orsFetch('/geocode/search', {
    query: {
      text,
      size: 5,
      'boundary.country': 'CA',
      'focus.point.lat': focus?.lat,
      'focus.point.lon': focus?.lon,
    },
  });
  return (data.features ?? [])
    .map((f) => ({
      id: f.properties?.gid ?? f.properties?.id ?? null,
      label: f.properties?.label ?? 'Unknown',
      lat: f.geometry?.coordinates?.[1],
      lon: f.geometry?.coordinates?.[0],
      confidence: f.properties?.confidence ?? null,
      source: 'ors',
    }))
    .filter((p) => Number.isFinite(p.lat) && Number.isFinite(p.lon));
}

export async function route(waypoints) {
  const data = await orsFetch('/v2/directions/driving-car/geojson', {
    method: 'POST',
    body: { coordinates: waypoints.map((w) => [w.lon, w.lat]) },
  });
  const f = data.features?.[0];
  const s = f?.properties?.summary;
  if (!s || f.geometry?.type !== 'LineString') {
    throw new ProviderError('Maps provider returned a malformed route.', {
      code: 'PROVIDER_MALFORMED',
    });
  }
  return {
    distanceM: Math.round(s.distance),
    durationS: Math.round(s.duration),
    geometry: f.geometry.coordinates.map(([lon, lat]) => [lat, lon]),
    provider: 'ors',
    trafficAware: false, // honest label: free-flow estimate, no live traffic
  };
}
