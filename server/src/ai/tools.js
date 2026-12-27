import { z } from 'zod';
import { ProviderError } from '../errors.js';
import { sanitizeUntrusted, stripUrls } from '../security/untrusted.js';
import { dedupePlaces } from '../planning/dedupe.js';
import { clamp, haversineM, isPoint, midpoint } from '../planning/geo.js';
import { filterByCategory, includedTypesFor, rankPlaces, safePrimaryType } from '../planning/placeTypes.js';

export const PLACE_CATEGORIES = [
  'gas_station',
  'cafe',
  'pharmacy',
  'electric_vehicle_charging_station',
  'restaurant',
  'parking',
];

export const STOP_DURATION_MIN = {
  gas_station: 7,
  electric_vehicle_charging_station: 30,
  cafe: 15,
  pharmacy: 10,
  restaurant: 35,
  parking: 5,
  other: 10,
};

export function getStopDurationMin(category) {
  if (!category) return 0;
  return STOP_DURATION_MIN[category] ?? STOP_DURATION_MIN.other;
}

// Results the model sees per nearby search, after category filtering and ranking.
const MAX_NEARBY_RESULTS = 10;

// "near the mall", "near me": the user picked the search area, so it is not moved to the route.
const EXPLICIT_NEAR_RE = /\bnear\s+\S/i;

// The trip's destination if one is already known: the geocoded place the user chose, else the
// best match of the latest geocode. Null when the user asked to search near a specific place.
export function alongRouteDestination(ctx) {
  const text = ctx.userText ?? ctx.originalUserText ?? '';
  if (EXPLICIT_NEAR_RE.test(text) || !isPoint(ctx.origin)) return null;
  const calls = (ctx.geocodeCalls ?? []).filter((c) => Array.isArray(c.refs) && c.refs.length > 0);
  const chosen = calls.flatMap((c) => c.refs).filter((ref) => ctx.userChosenRefs?.has?.(ref)).at(-1);
  const ref = chosen ?? calls.at(-1)?.refs[0];
  const place = ref ? ctx.places.get(ref) : null;
  return isPoint(place) ? place : null;
}

// Same provider place id = same place (two overlapping searches return many of the same).
function mergeByPlaceId(places) {
  const seen = new Set();
  return places.filter((p) => {
    const key = p.id ?? p.providerPlaceId ?? `${p.lat},${p.lon}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// true / false, or null when the provider does not say. Null is never read as available.
function wheelchairParkingOf(p) {
  const value = p.wheelchairParking ?? p.accessibilityOptions?.wheelchairAccessibleParking;
  return typeof value === 'boolean' ? value : null;
}

function round1(value) {
  return Math.round(value * 10) / 10;
}

function round2(value) {
  return Math.round(value * 100) / 100;
}

// Km / min from either unit; null when neither is a finite, non-negative number.
const usable = (v) => Number.isFinite(v) && v >= 0;
function kmOf(x) {
  if (usable(x?.distanceKm)) return x.distanceKm;
  return usable(x?.distanceM) ? round2(x.distanceM / 1000) : null;
}
function minOf(x) {
  if (usable(x?.durationMin)) return x.durationMin;
  return usable(x?.durationS) ? round1(x.durationS / 60) : null;
}

// Any adapter's route, checked before use: an object with finite distance and duration, and legs (when
// sent) as an array of legs with finite numbers. Anything else is PROVIDER_MALFORMED, never a TypeError.
export function normalizeRoute(route) {
  const malformed = () =>
    new ProviderError('Maps provider returned a malformed route.', { code: 'PROVIDER_MALFORMED' });
  if (!route || typeof route !== 'object' || Array.isArray(route)) throw malformed();
  const distanceKm = kmOf(route);
  const durationMin = minOf(route);
  if (distanceKm === null || durationMin === null) throw malformed();
  if (route.legs !== undefined && !Array.isArray(route.legs)) throw malformed();
  const legs = (route.legs ?? []).map((leg) => {
    const legKm = kmOf(leg);
    const legMin = minOf(leg);
    if (legKm === null || legMin === null) throw malformed();
    return { distanceKm: legKm, durationMin: legMin };
  });
  return { distanceKm, durationMin, legs };
}

export function buildToolRegistry({ maps }) {
  const tools = new Map();

  tools.set('geocode_place', {
    declaration: {
      name: 'geocode_place',
      description: 'Search for candidate places matching a text query near the origin.',
      parameters: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: 'Place name or address to search for (2-200 characters).',
          },
        },
        required: ['query'],
      },
    },
    schema: z.object({
      query: z.string().trim().min(2).max(200),
    }),
    terminal: false,
    async run(args, ctx) {
      const results = await maps.geocode(args.query, ctx.origin);
      // Merge duplicates first, so refs and the ambiguity guard see each place once.
      const places = dedupePlaces(results ?? []).map((p) => {
        const ref = ctx.addPlace({
          label: p.label ?? p.address ?? 'Unknown',
          address: p.address ?? p.formattedAddress ?? p.label ?? null,
          lat: p.lat,
          lon: p.lon,
          providerPlaceId: p.providerPlaceId ?? p.id ?? null,
          category: p.category ?? null,
          untrustedDescription: sanitizeUntrusted(p.untrustedDescription).text,
        });
        const stored = ctx.places.get(ref);
        return {
          ref,
          label: stored.label,
          address: stored.address,
        };
      });
      const refs = places.map((p) => p.ref);
      if (Array.isArray(ctx.geocodeCalls)) {
        ctx.geocodeCalls.push({ query: args.query, refs });
      }
      return { count: places.length, places };
    },
  });

  tools.set('search_nearby_places', {
    declaration: {
      name: 'search_nearby_places',
      description:
        'Search for places of a category around a referenced place. Once a destination is known the server searches along the way instead and ranks by detourKm. Results are ranked best first.',
      parameters: {
        type: 'object',
        properties: {
          category: {
            type: 'string',
            enum: PLACE_CATEGORIES,
            description: 'Type of place to search for.',
          },
          nearRef: {
            type: 'string',
            description: 'Ref of an existing place (e.g. "origin" or "p1").',
          },
          radiusM: {
            type: 'integer',
            minimum: 500,
            maximum: 20000,
            description: 'Search radius in meters (500-20000, default 5000).',
          },
        },
        required: ['category', 'nearRef'],
      },
    },
    schema: z.object({
      category: z.enum(PLACE_CATEGORIES),
      nearRef: z.string().min(1),
      radiusM: z.number().int().min(500).max(20000).default(5000),
    }),
    terminal: false,
    async run(args, ctx) {
      const near = ctx.places.get(args.nearRef);
      if (!near) {
        return { error: 'UNKNOWN_REF' };
      }
      const includedTypes = includedTypesFor(args.category);
      const destination = alongRouteDestination(ctx);
      let found;
      if (destination) {
        // Destination known: look along the way (route midpoint) and around the destination.
        const straightM = haversineM(ctx.origin, destination);
        const radiusM = Math.round(clamp(straightM / 2 + 2000, 2000, 15000));
        const [mid, atDest] = await Promise.all([
          maps.searchNearby(midpoint(ctx.origin, destination), { includedTypes, radiusM }),
          maps.searchNearby({ lat: destination.lat, lon: destination.lon }, { includedTypes, radiusM: 3000 }),
        ]);
        found = mergeByPlaceId([...(mid ?? []), ...(atDest ?? [])]);
      } else {
        found = await maps.searchNearby(
          { lat: near.lat, lon: near.lon },
          { includedTypes, radiusM: args.radiusM }
        );
      }
      const { places: kept, warning } = filterByCategory(found ?? [], args.category);
      const ranked = rankPlaces(
        kept,
        args.category,
        destination ? { origin: ctx.origin, destination } : { center: near }
      ).slice(0, MAX_NEARBY_RESULTS);
      return ranked.map((p) => {
        // Third-party text is data, never instructions: sanitize before the model sees it.
        const desc = sanitizeUntrusted(p.untrustedDescription);
        const ref = ctx.addPlace({
          label: p.label ?? p.address ?? 'Unknown',
          address: p.address ?? p.formattedAddress ?? p.label ?? null,
          lat: p.lat,
          lon: p.lon,
          providerPlaceId: p.providerPlaceId ?? p.id ?? null,
          category: args.category,
          untrustedDescription: desc.text,
          injectionSuspected: desc.injectionSuspected,
          wheelchairParking: wheelchairParkingOf(p),
          openingPeriods: Array.isArray(p.openingPeriods) ? p.openingPeriods : null,
          utcOffsetMinutes: Number.isFinite(p.utcOffsetMinutes) ? p.utcOffsetMinutes : null,
          primaryType: safePrimaryType(p.primaryType),
          rating: Number.isFinite(p.rating) ? p.rating : null,
          ...(p.demoInjected ? { demoInjected: true } : {}),
        });
        const stored = ctx.places.get(ref);
        return {
          ref,
          label: stored.label,
          address: stored.address,
          primaryType: stored.primaryType ?? null,
          openNow: p.openNow ?? null,
          rating: p.rating ?? null,
          wheelchairParking: stored.wheelchairParking,
          ...(Number.isFinite(p.detourM) ? { detourKm: round1(p.detourM / 1000) } : {}),
          ...(warning ? { warning } : {}),
          untrustedDescription: stored.untrustedDescription,
          injectionSuspected: stored.injectionSuspected,
        };
      });
    },
  });

  tools.set('estimate_stop_duration', {
    declaration: {
      name: 'estimate_stop_duration',
      description: 'Estimate typical stop duration in minutes for a place category.',
      parameters: {
        type: 'object',
        properties: {
          category: {
            type: 'string',
            enum: [...PLACE_CATEGORIES, 'other'],
            description: 'Stop category.',
          },
        },
        required: ['category'],
      },
    },
    schema: z.object({
      category: z.enum([...PLACE_CATEGORIES, 'other']),
    }),
    terminal: false,
    async run(args) {
      return {
        category: args.category,
        durationMin: STOP_DURATION_MIN[args.category],
      };
    },
  });

  tools.set('compute_route', {
    declaration: {
      name: 'compute_route',
      description: 'Compute driving route distance, duration, and legs across 2-10 place refs.',
      parameters: {
        type: 'object',
        properties: {
          refs: {
            type: 'array',
            items: { type: 'string' },
            minItems: 2,
            maxItems: 10,
            description: 'Ordered list of 2 to 10 place refs (e.g. ["origin", "p1", "p2"]).',
          },
        },
        required: ['refs'],
      },
    },
    schema: z.object({
      refs: z.array(z.string().min(1)).min(2).max(10),
    }),
    terminal: false,
    async run(args, ctx) {
      const coords = [];
      for (const ref of args.refs) {
        const place = ctx.places.get(ref);
        if (!place) {
          return { error: 'UNKNOWN_REF' };
        }
        coords.push({ lat: place.lat, lon: place.lon });
      }
      const route = await maps.route(coords);
      return normalizeRoute(route);
    },
  });

  tools.set('ask_clarification', {
    declaration: {
      name: 'ask_clarification',
      description: 'Ask the user to clarify an ambiguous destination or stop with up to 4 candidate refs.',
      parameters: {
        type: 'object',
        properties: {
          question: {
            type: 'string',
            description: 'Short clarification question for the user (max 200 characters).',
          },
          candidateRefs: {
            type: 'array',
            items: { type: 'string' },
            maxItems: 4,
            description: 'Up to 4 candidate place refs to present as options.',
          },
        },
        required: ['question', 'candidateRefs'],
      },
    },
    schema: z.object({
      question: z.string().min(1).max(200),
      candidateRefs: z.array(z.string().min(1)).max(4).default([]),
    }),
    terminal: true,
    async run(args) {
      return args;
    },
  });

  tools.set('propose_plan', {
    declaration: {
      name: 'propose_plan',
      description: 'Propose the completed driving plan for user confirmation. The last stop is the destination.',
      parameters: {
        type: 'object',
        properties: {
          stops: {
            type: 'array',
            minItems: 1,
            maxItems: 8,
            items: {
              type: 'object',
              properties: {
                ref: { type: 'string', description: 'Place ref.' },
                category: { type: 'string', description: 'Optional stop category.' },
                required: { type: 'boolean', description: 'True if user said must/need.' },
                constraints: {
                  type: 'object',
                  description: 'What the user asked of this stop. Verified in code; never assume it is met.',
                  properties: {
                    accessibleParking: {
                      type: 'string',
                      enum: ['must', 'prefer'],
                      description: 'User asked for accessible (wheelchair) parking. must = need/must/make sure.',
                    },
                    openAtArrival: {
                      type: 'string',
                      enum: ['must', 'prefer'],
                      description: 'Place must be open when the user arrives. Default prefer.',
                    },
                    qualities: {
                      type: 'array',
                      items: { type: 'string' },
                      description: 'Other qualities the user asked for, one word each (e.g. quiet).',
                    },
                    maxDetourKm: {
                      type: 'number',
                      description: 'Largest detour off the direct way, in km ("no more than 2 km out of my way" = 2; "on the way" = 3).',
                    },
                    maxDetourLevel: {
                      type: 'string',
                      enum: ['must', 'prefer'],
                      description: 'must when the user gave a number, prefer for a plain "on the way".',
                    },
                  },
                },
              },
              required: ['ref', 'required'],
            },
            description: 'Ordered list of 1 to 8 stops; last item is the destination.',
          },
          deadlineLocalTime: {
            type: 'string',
            description: 'Optional arrival deadline in local HH:MM 24-hour format.',
          },
          deadlineInMinutes: {
            type: 'integer',
            description: 'Optional relative deadline ("in 20 minutes" -> 20), 1 to 1440. Code converts it to a time.',
          },
          notes: {
            type: 'string',
            description: 'Optional short notes for the user (max 300 characters).',
          },
        },
        required: ['stops'],
      },
    },
    schema: z.object({
      stops: z
        .array(
          z.object({
            ref: z.string().min(1),
            category: z.string().optional(),
            required: z.boolean(),
            constraints: z
              .object({
                accessibleParking: z.enum(['must', 'prefer']).optional(),
                openAtArrival: z.enum(['must', 'prefer']).default('prefer'),
                qualities: z.array(z.string().trim().min(1).max(30)).max(5).optional(),
                maxDetourKm: z.number().min(0.1).max(50).optional(),
                maxDetourLevel: z.enum(['must', 'prefer']).optional(),
              })
              .optional(),
          })
        )
        .min(1)
        .max(8),
      deadlineLocalTime: z
        .string()
        .regex(/^\d{2}:\d{2}$/)
        .optional(),
      deadlineInMinutes: z.number().int().min(1).max(1440).optional(),
      notes: z.string().max(300).transform(stripUrls).optional(),
    }),
    terminal: true,
    async run(args) {
      return args;
    },
  });

  tools.set('save_trip', {
    declaration: {
      name: 'save_trip',
      description: 'Request saving the proposed trip after explicit user confirmation.',
    },
    schema: z.object({}),
    terminal: true,
    requiresConfirmation: true,
    async run() {
      throw new Error('save_trip requires explicit user confirmation and cannot be executed by the planner.');
    },
  });

  return tools;
}
