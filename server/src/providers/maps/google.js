import polylineCodec from '@googlemaps/polyline-codec';
import { config } from '../../config.js';
import { ProviderError } from '../../errors.js';

const { decode } = polylineCodec;

const PLACES_BASE = 'https://places.googleapis.com/v1';
const ROUTES_URL = 'https://routes.googleapis.com/directions/v2:computeRoutes';
const TIMEOUT_MS = 8000;

const GEOCODE_FIELDS = 'places.id,places.displayName,places.formattedAddress,places.location';
const NEARBY_FIELDS =
  'places.id,places.displayName,places.formattedAddress,places.location,places.currentOpeningHours.openNow,places.accessibilityOptions,places.rating,places.editorialSummary,places.regularOpeningHours,places.utcOffsetMinutes,places.primaryType,places.types';
const ROUTE_FIELDS =
  'routes.duration,routes.staticDuration,routes.distanceMeters,routes.polyline.encodedPolyline,routes.legs.duration,routes.legs.distanceMeters';

async function googlePost(url, body, fieldMask) {
  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Goog-Api-Key': config.GOOGLE_MAPS_API_KEY,
        'X-Goog-FieldMask': fieldMask,
      },
      body: JSON.stringify(body),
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

function formatLabel(place) {
  const name = place.displayName?.text;
  const addr = place.formattedAddress;
  if (name && addr) {
    return addr.startsWith(name) ? addr : `${name}, ${addr}`;
  }
  return name ?? addr ?? 'Unknown';
}

function parseDurationS(value) {
  if (typeof value !== 'string' || !/^\d+(\.\d+)?s$/.test(value)) {
    return null;
  }
  return Math.round(Number(value.slice(0, -1)));
}

function toWaypoint(w) {
  return {
    location: {
      latLng: {
        latitude: w.lat,
        longitude: w.lon,
      },
    },
  };
}

export async function geocode(text, focus) {
  const body = {
    textQuery: text,
    regionCode: 'CA',
    pageSize: 5,
  };
  if (focus) {
    body.locationBias = {
      circle: {
        center: { latitude: focus.lat, longitude: focus.lon },
        radius: 50000,
      },
    };
  }
  const data = await googlePost(`${PLACES_BASE}/places:searchText`, body, GEOCODE_FIELDS);
  return (data.places ?? [])
    .map((p) => ({
      id: p.id ?? null,
      label: formatLabel(p),
      // name and address let the geocode tool merge duplicate results of the same place.
      name: p.displayName?.text ?? null,
      address: p.formattedAddress ?? null,
      lat: p.location?.latitude,
      lon: p.location?.longitude,
      source: 'google',
    }))
    .filter((p) => Number.isFinite(p.lat) && Number.isFinite(p.lon));
}

export async function searchNearby({ lat, lon }, { includedTypes, radiusM = 5000 }) {
  const body = {
    includedTypes,
    // Closest first; the tool then ranks by category fit and detour.
    rankPreference: 'DISTANCE',
    maxResultCount: 20,
    locationRestriction: {
      circle: {
        center: { latitude: lat, longitude: lon },
        radius: radiusM,
      },
    },
  };
  const data = await googlePost(`${PLACES_BASE}/places:searchNearby`, body, NEARBY_FIELDS);
  return (data.places ?? [])
    .map((p) => ({
      id: p.id ?? null,
      label: formatLabel(p),
      lat: p.location?.latitude,
      lon: p.location?.longitude,
      openNow: p.currentOpeningHours?.openNow ?? null,
      accessibilityOptions: p.accessibilityOptions ?? null,
      // true / false / undefined (unknown). Unknown is never treated as available.
      wheelchairParking: typeof p.accessibilityOptions?.wheelchairAccessibleParking === 'boolean'
        ? p.accessibilityOptions.wheelchairAccessibleParking
        : undefined,
      // Google periods: [{ open: { day, hour, minute }, close?: { day, hour, minute } }], day 0 = Sunday.
      openingPeriods: Array.isArray(p.regularOpeningHours?.periods) ? p.regularOpeningHours.periods : null,
      utcOffsetMinutes: Number.isFinite(p.utcOffsetMinutes) ? p.utcOffsetMinutes : null,
      rating: p.rating ?? null,
      // e.g. 'coffee_shop' vs 'fast_food_restaurant': a search for type cafe returns both.
      primaryType: typeof p.primaryType === 'string' ? p.primaryType : null,
      types: Array.isArray(p.types) ? p.types.filter((t) => typeof t === 'string') : [],
      untrustedDescription: p.editorialSummary?.text ?? null,
      source: 'google',
    }))
    .filter((p) => Number.isFinite(p.lat) && Number.isFinite(p.lon));
}

// proto3 JSON leaves out zero values, so a missing number is 0; a present one must be finite.
function legNumber(value, parse) {
  if (value === undefined) return 0;
  const n = parse(value);
  return Number.isFinite(n) ? n : null;
}

function malformedRoute() {
  return new ProviderError('Maps provider returned a malformed route.', { code: 'PROVIDER_MALFORMED' });
}

export async function route(waypoints) {
  const origin = toWaypoint(waypoints[0]);
  const destination = toWaypoint(waypoints[waypoints.length - 1]);
  const intermediates = waypoints.slice(1, -1).map(toWaypoint);

  const body = {
    origin,
    destination,
    ...(intermediates.length ? { intermediates } : {}),
    travelMode: 'DRIVE',
    routingPreference: 'TRAFFIC_AWARE',
  };

  const data = await googlePost(ROUTES_URL, body, ROUTE_FIELDS);
  const r = data.routes?.[0];
  const durationS = parseDurationS(r?.duration);
  const staticDurationS = parseDurationS(r?.staticDuration);
  const encodedPolyline = r?.polyline?.encodedPolyline;

  if (!r || !Number.isFinite(r.distanceMeters) || durationS === null || staticDurationS === null || typeof encodedPolyline !== 'string' || !encodedPolyline.length) {
    throw malformedRoute();
  }

  // One leg per pair of waypoints, each with finite numbers: anything else is a broken response,
  // reported as PROVIDER_MALFORMED rather than left to fail later as a TypeError.
  if (!Array.isArray(r.legs) || r.legs.length !== waypoints.length - 1) throw malformedRoute();
  const legs = r.legs.map((leg) => {
    if (!leg || typeof leg !== 'object') return null;
    const distanceM = legNumber(leg.distanceMeters, (v) => (typeof v === 'number' ? Math.round(v) : NaN));
    const legDurationS = legNumber(leg.duration, (v) => parseDurationS(v) ?? NaN);
    return distanceM === null || legDurationS === null ? null : { distanceM, durationS: legDurationS };
  });
  if (legs.some((leg) => leg === null)) throw malformedRoute();

  let geometry;
  try {
    geometry = decode(encodedPolyline);
  } catch {
    throw malformedRoute();
  }
  if (!Array.isArray(geometry) || geometry.length < 2 || geometry.some((p) => !Number.isFinite(p?.[0]) || !Number.isFinite(p?.[1]))) {
    throw malformedRoute();
  }

  return {
    distanceM: Math.round(r.distanceMeters),
    durationS,
    staticDurationS,
    legs,
    geometry,
    provider: 'google',
    trafficAware: true,
  };
}
