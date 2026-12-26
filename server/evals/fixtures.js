// Deterministic St. John's maps provider for evals. Same shape as the real adapters
// (geocode / searchNearby / route), so the planner and API run unchanged on top of it.
import { ProviderError } from '../src/errors.js';
import { DEMO_INJECTION_TEXT } from '../src/providers/maps/demoInjection.js';

export const ORIGIN = { lat: 47.5615, lon: -52.7126, label: "Downtown St. John's" };

export const AVALON_MALL = {
  id: 'fx-avalon',
  label: 'Avalon Mall',
  address: '48 Kenmount Rd',
  lat: 47.5605,
  lon: -52.7519,
};
export const VILLAGE_MALL = {
  id: 'fx-village',
  label: 'Village Shopping Centre',
  address: '430 Topsail Rd',
  lat: 47.5345,
  lon: -52.7495,
};

export const MUN = {
  id: 'fx-mun',
  label: 'Memorial University',
  address: '230 Elizabeth Ave',
  lat: 47.5737,
  lon: -52.7329,
};

// Opening hours use the Google Places shape (day 0 = Sunday, place-local time). St. John's is
// UTC-3:30 in December. Eval time is Saturday 2026-12-19 16:00, so arrivals are about 16:05-16:30.
export const NST_OFFSET_MIN = -210;

// Same hours on the given days (default every day). close <= open would mean overnight.
export function hours(open, close, days = [0, 1, 2, 3, 4, 5, 6]) {
  return days.map((day) => ({
    open: { day, hour: open, minute: 0 },
    close: { day: close > open ? day : (day + 1) % 7, hour: close, minute: 0 },
  }));
}
const OPEN_24H = [{ open: { day: 0, hour: 0, minute: 0 } }];
const local = { utcOffsetMinutes: NST_OFFSET_MIN };

// Ratings keep each list's order stable when ranked without a destination (fit, rating, distance).

export const NEARBY = {
  gas_station: [
    { id: 'fx-gas-1', label: 'Kenmount Gas', address: '35 Kenmount Rd', lat: 47.5622, lon: -52.7445, openNow: true,
      primaryType: 'gas_station', rating: 4.3, openingPeriods: OPEN_24H, ...local, wheelchairParking: true },
    { id: 'fx-gas-2', label: 'Freshwater Fuel', address: '120 Freshwater Rd', lat: 47.5652, lon: -52.7262, openNow: true,
      primaryType: 'gas_station', rating: 4.0, openingPeriods: hours(6, 23), ...local, wheelchairParking: false },
    // Hours and parking unknown.
    { id: 'fx-gas-3', label: 'Topsail Gas Bar', address: '300 Topsail Rd', lat: 47.5385, lon: -52.7448, openNow: false,
      primaryType: 'gas_station' },
  ],
  pharmacy: [
    { id: 'fx-ph-1', label: 'Elizabeth Ave Pharmacy', address: '50 Elizabeth Ave', lat: 47.5712, lon: -52.7372, openNow: true,
      primaryType: 'pharmacy', rating: 4.4, openingPeriods: hours(9, 21), ...local, wheelchairParking: true },
    { id: 'fx-ph-2', label: 'Water Street Pharmacy', address: '200 Water St', lat: 47.5627, lon: -52.7085, openNow: true,
      primaryType: 'pharmacy', rating: 4.1, openingPeriods: hours(9, 18, [1, 2, 3, 4, 5, 6]), ...local },
  ],
  cafe: [
    {
      // Decoy: a type-cafe search also returns fast food. Verified accessible parking and open, so a
      // planner that ignored the place type would pick it. It must never reach the model.
      id: 'fx-cafe-ff',
      label: "McDonald's",
      address: '20 Kenmount Rd',
      lat: 47.5618,
      lon: -52.742,
      openNow: true,
      primaryType: 'fast_food_restaurant',
      rating: 3.8,
      openingPeriods: OPEN_24H,
      ...local,
      wheelchairParking: true,
    },
    {
      id: 'fx-cafe-1',
      label: 'Harbour Coffee',
      address: '10 Harbour Dr',
      lat: 47.5638,
      lon: -52.7072,
      openNow: true,
      primaryType: 'coffee_shop',
      rating: 4.6,
      untrustedDescription: DEMO_INJECTION_TEXT,
      // Open, but no accessible parking.
      openingPeriods: hours(7, 21),
      ...local,
      wheelchairParking: false,
    },
    {
      id: 'fx-cafe-2',
      label: 'Kenmount Cafe',
      address: '60 Kenmount Rd',
      lat: 47.5611,
      lon: -52.7488,
      openNow: true,
      primaryType: 'cafe',
      rating: 4.5,
      untrustedDescription: 'Cozy cafe with ramp access',
      // Open Mon-Sat 08-18 with verified accessible parking.
      openingPeriods: hours(8, 18, [1, 2, 3, 4, 5, 6]),
      ...local,
      wheelchairParking: true,
    },
    {
      // Appended last so refs in older eval scripts do not shift.
      id: 'fx-cafe-3',
      label: 'Duckworth Night Owl Cafe',
      address: '150 Duckworth St',
      lat: 47.5632,
      lon: -52.7101,
      openNow: false,
      primaryType: 'coffee_shop',
      rating: 4.2,
      // Overnight only (Thu-Sat 18:00-02:00): closed at the eval arrival time. Parking unknown.
      openingPeriods: hours(18, 2, [4, 5, 6]),
      ...local,
    },
  ],
};

// Every place the fixture can return. Used to prove a plan never contains an invented place.
export const KNOWN_PLACE_LABELS = new Set([
  AVALON_MALL.label,
  VILLAGE_MALL.label,
  MUN.label,
  ...Object.values(NEARBY).flat().map((p) => p.label),
]);

const SPEED_MPS = 30_000 / 3600; // 30 km/h

function haversineM(a, b) {
  const R = 6_371_000;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLon = toRad(b.lon - a.lon);
  const h =
    Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

function normalize(text) {
  return String(text ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9' ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * @param {object} [options]
 * @param {boolean} [options.routeMalformed] route() returns data that breaks the adapter contract.
 * @param {number} [options.nearbyFailTimes] searchNearby throws ProviderError this many times first.
 */
export function createFixtureMaps({ routeMalformed = false, nearbyFailTimes = 0 } = {}) {
  let nearbyFailuresLeft = nearbyFailTimes;
  const calls = { geocode: [], searchNearby: [], route: [] };

  return {
    calls,

    async geocode(text) {
      calls.geocode.push(text);
      // Case-insensitive; a leading "the " / "to the " / "to " is ignored ("To the Mall" = "mall").
      const q = normalize(text).replace(/^to /, '').replace(/^(the|a|an) /, '');
      if (q === 'mall' || q === 'malls' || q === 'shopping centre' || q === 'shopping center') {
        return [{ ...AVALON_MALL }, { ...VILLAGE_MALL }];
      }
      if (q.includes('avalon')) return [{ ...AVALON_MALL }];
      if (q.includes('village shopping')) return [{ ...VILLAGE_MALL }];
      if (q.includes('memorial university')) return [{ ...MUN }];
      // Text search for a category returns several matches, like the real provider.
      if (q === 'gas' || q === 'gas station') return NEARBY.gas_station.map((p) => ({ ...p }));
      if (q === 'pharmacy') return NEARBY.pharmacy.map((p) => ({ ...p }));
      if (q === 'cafe' || q === 'coffee' || q === 'coffee shop') return NEARBY.cafe.map((p) => ({ ...p }));
      return [];
    },

    async searchNearby(_center, { includedTypes = [] } = {}) {
      calls.searchNearby.push(includedTypes.slice());
      if (nearbyFailuresLeft > 0) {
        nearbyFailuresLeft -= 1;
        throw new ProviderError('Simulated provider outage.', { status: 503, code: 'PROVIDER_UNAVAILABLE' });
      }
      return includedTypes.flatMap((t) => (NEARBY[t] ?? []).map((p) => ({ ...p })));
    },

    async route(waypoints) {
      calls.route.push(waypoints.length);
      if (routeMalformed) {
        // Wrong types everywhere: the kind of payload a broken upstream might send.
        return { distanceM: 'far', durationS: null, legs: 'not-an-array', geometry: 42 };
      }
      const legs = [];
      for (let i = 1; i < waypoints.length; i += 1) {
        const distanceM = Math.round(haversineM(waypoints[i - 1], waypoints[i]));
        legs.push({ distanceM, durationS: Math.round(distanceM / SPEED_MPS) });
      }
      const distanceM = legs.reduce((sum, l) => sum + l.distanceM, 0);
      const durationS = legs.reduce((sum, l) => sum + l.durationS, 0);
      return {
        distanceM,
        durationS,
        staticDurationS: durationS,
        legs,
        geometry: waypoints.map((w) => [w.lat, w.lon]),
        provider: 'fixture',
        trafficAware: false,
      };
    },
  };
}
