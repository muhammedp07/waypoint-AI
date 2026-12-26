import test from 'node:test';
import assert from 'node:assert/strict';

import { buildToolRegistry } from '../src/ai/tools.js';
import * as prompt from '../src/ai/prompts/planner.v3.js';
import { createPlanner } from '../src/ai/planner.js';
import { parseMaxDetour } from '../src/ai/fakeModel.js';
import { detourM, haversineM } from '../src/planning/geo.js';
import {
  categoryFit,
  FAST_FOOD_WARNING,
  filterByCategory,
  includedTypesFor,
  rankPlaces,
} from '../src/planning/placeTypes.js';
import { AVALON_MALL, createFixtureMaps, hours, NST_OFFSET_MIN, ORIGIN } from '../evals/fixtures.js';

const NOW_ISO = '2026-12-19T16:00:00-03:30'; // Saturday
const open = { openingPeriods: hours(7, 21), utcOffsetMinutes: NST_OFFSET_MIN, openNow: true };

const MCDONALDS = {
  id: 'ff-1', label: "McDonald's", address: '20 Kenmount Rd', lat: 47.5618, lon: -52.742,
  primaryType: 'fast_food_restaurant', rating: 4.0, wheelchairParking: true, ...open,
};
const BEAN = {
  id: 'cs-1', label: 'Bean There', address: '5 Water St', lat: 47.5625, lon: -52.71,
  primaryType: 'coffee_shop', rating: 4.7, ...open, // accessible parking unknown
};
const RAMPWAY = {
  id: 'cs-2', label: 'Rampway Roasters', address: '9 Duckworth St', lat: 47.5634, lon: -52.708,
  primaryType: 'coffee_shop', rating: 4.2, wheelchairParking: true, ...open,
};

function scriptedModel(steps) {
  let i = 0;
  const inputs = [];
  return {
    name: 'scripted',
    inputs,
    async generate({ contents }) {
      inputs.push(JSON.parse(JSON.stringify(contents)));
      const calls = [steps[i]];
      i += 1;
      return { modelContent: { role: 'model', parts: calls.map((c) => ({ functionCall: c })) }, calls };
    },
  };
}

// Maps stub: fixed nearby results, fixture geocode and route. Records every nearby request.
function stubMaps(nearby) {
  const fixture = createFixtureMaps();
  const requests = [];
  return {
    requests,
    geocode: fixture.geocode,
    route: fixture.route,
    async searchNearby(center, options) {
      requests.push({ center, ...options });
      return nearby.map((p) => ({ ...p }));
    },
  };
}

// The search_nearby_places result the model was shown.
function nearbyResultSeen(model) {
  const parts = model.inputs.at(-1).flatMap((c) => c.parts ?? []);
  return parts.find((p) => p.functionResponse?.name === 'search_nearby_places').functionResponse.response.result;
}

async function run({ maps, steps, userText = 'find a coffee shop', history }) {
  const model = scriptedModel(steps);
  const planner = createPlanner({ model, tools: buildToolRegistry({ maps }), prompt });
  const res = await planner.run({ userText, origin: ORIGIN, clientNowIso: NOW_ISO, history });
  return { res, model };
}

const searchCafes = { name: 'search_nearby_places', args: { category: 'cafe', nearRef: 'origin' } };
const proposeCafe = (ref, constraints) => ({
  name: 'propose_plan',
  args: { stops: [{ ref, category: 'cafe', required: true, constraints }] },
});

// --- place type rules (pure) -------------------------------------------------------------------

test("cafe searches coffee_shop and cafe; other categories search themselves", () => {
  assert.deepEqual(includedTypesFor('cafe'), ['coffee_shop', 'cafe']);
  assert.deepEqual(includedTypesFor('pharmacy'), ['pharmacy']);
});

test('category fit: exact primary type, fits, different kind of business', () => {
  assert.equal(categoryFit({ primaryType: 'coffee_shop' }, 'cafe'), 0);
  assert.equal(categoryFit({ primaryType: 'cafe' }, 'cafe'), 0);
  assert.equal(categoryFit({ primaryType: 'bakery' }, 'cafe'), 1);
  assert.equal(categoryFit({ primaryType: null }, 'cafe'), 1, 'unknown type is kept, ranked after exact matches');
  for (const t of ['fast_food_restaurant', 'gas_station', 'convenience_store']) {
    assert.equal(categoryFit({ primaryType: t }, 'cafe'), 2, t);
  }
  assert.equal(categoryFit({ primaryType: 'convenience_store' }, 'gas_station'), 1, 'only cafe searches exclude these');
});

test('filterByCategory drops fast food, unless nothing else was found (then warns)', () => {
  assert.deepEqual(filterByCategory([MCDONALDS, BEAN], 'cafe'), { places: [BEAN], warning: null });
  assert.deepEqual(filterByCategory([MCDONALDS], 'cafe'), { places: [MCDONALDS], warning: FAST_FOOD_WARNING });
  assert.deepEqual(filterByCategory([], 'cafe'), { places: [], warning: null });
});

test('rankPlaces without a destination: exact type first, then rating, then distance', () => {
  const center = ORIGIN;
  const bakery = { label: 'Bakery', primaryType: 'bakery', rating: 5, lat: 47.5616, lon: -52.7127 };
  const near = { label: 'Near', primaryType: 'cafe', rating: 4.2, lat: 47.5616, lon: -52.7127 };
  const far = { label: 'Far', primaryType: 'cafe', rating: 4.2, lat: 47.58, lon: -52.75 };
  const best = { label: 'Best', primaryType: 'coffee_shop', rating: 4.8, lat: 47.58, lon: -52.75 };
  const ranked = rankPlaces([bakery, far, near, best], 'cafe', { center });
  assert.deepEqual(ranked.map((p) => p.label), ['Best', 'Near', 'Far', 'Bakery']);
});

test('detourM: zero on the straight line, grows off it', () => {
  const mid = { lat: (ORIGIN.lat + AVALON_MALL.lat) / 2, lon: (ORIGIN.lon + AVALON_MALL.lon) / 2 };
  assert.ok(detourM(ORIGIN, mid, AVALON_MALL) < 5);
  assert.ok(Math.abs(detourM(ORIGIN, ORIGIN, AVALON_MALL)) < 1e-6);
  assert.ok(detourM(ORIGIN, { lat: 47.59, lon: -52.69 }, AVALON_MALL) > 5000);
  assert.ok(Math.abs(haversineM(ORIGIN, AVALON_MALL) - 2950) < 100);
});

// --- item 4: never swap a coffee run to a fast-food counter ---------------------------------------

test("must accessible parking: McDonald's (verified) vs coffee shop (unknown) keeps the coffee shop with a conflict", async () => {
  const maps = stubMaps([MCDONALDS, BEAN]);
  const { res, model } = await run({ maps, steps: [searchCafes, proposeCafe('p1', { accessibleParking: 'must' })] });

  const seen = nearbyResultSeen(model);
  assert.deepEqual(seen.map((p) => p.label), ['Bean There'], 'fast food never reaches the model');
  assert.equal(seen[0].primaryType, 'coffee_shop');
  assert.deepEqual(maps.requests[0].includedTypes, ['coffee_shop', 'cafe']);

  assert.equal(res.status, 'awaiting_confirmation');
  const stop = res.plan.stops[0];
  assert.equal(stop.label, 'Bean There');
  assert.equal(stop.primaryType, 'coffee_shop');
  assert.equal(stop.checks.accessibleParking, 'not_verified');
  assert.deepEqual(res.plan.constraints.swaps, []);
  assert.equal(res.plan.conflict, true);
  assert.deepEqual(res.plan.constraints.conflicts, ['No coffee shop nearby has verified accessible parking']);
  assert.ok(!JSON.stringify(res.plan).includes("McDonald's"));
});

test("must accessible parking: a coffee shop that has verified parking is picked, never McDonald's", async () => {
  const maps = stubMaps([MCDONALDS, BEAN, RAMPWAY]);
  // Bean There ranks first in the search (rating) and is proposed; code selects the verified coffee shop.
  const { res } = await run({ maps, steps: [searchCafes, proposeCafe('p1', { accessibleParking: 'must' })] });
  const stop = res.plan.stops[0];
  assert.equal(stop.label, 'Rampway Roasters');
  assert.equal(stop.checks.accessibleParking, 'verified');
  assert.ok(res.trace.some((r) => r.summary === 'code selected Rampway Roasters over model choice Bean There'));
  assert.deepEqual(res.plan.constraints.swaps, []);
  assert.equal(res.plan.conflict, false);
  assert.ok(!JSON.stringify(res.plan).includes("McDonald's"));
});

test('swap candidates must fit the category even if a different kind of place is in the search state', async () => {
  // As if fast food had slipped into an earlier search: the swap still refuses it.
  const history = {
    contents: [],
    places: [
      { ref: 'p1', ...BEAN, providerPlaceId: BEAN.id, category: 'cafe', wheelchairParking: null },
      { ref: 'p2', ...MCDONALDS, providerPlaceId: MCDONALDS.id, category: 'cafe' },
    ],
    geocodeCalls: [],
    nearbyCalls: [{ category: 'cafe', nearRef: 'origin', items: [{ ref: 'p1', label: BEAN.label }, { ref: 'p2', label: MCDONALDS.label }] }],
    userChosenRefs: [],
  };
  const { res } = await run({ maps: stubMaps([]), steps: [proposeCafe('p1', { accessibleParking: 'must' })], history });
  assert.equal(res.plan.stops[0].label, 'Bean There');
  assert.deepEqual(res.plan.constraints.swaps, []);
  assert.deepEqual(res.plan.constraints.conflicts, ['No coffee shop nearby has verified accessible parking']);
  assert.deepEqual(res.plan.stops[0].alternatives, [], 'not offered in the Change dropdown either');
});

test('only fast food nearby: kept, with the warning shown to the model and on the plan', async () => {
  const maps = stubMaps([MCDONALDS]);
  const { res, model } = await run({ maps, steps: [searchCafes, proposeCafe('p1')] });
  const seen = nearbyResultSeen(model);
  assert.equal(seen[0].label, "McDonald's");
  assert.equal(seen[0].warning, FAST_FOOD_WARNING);
  assert.ok(res.plan.constraints.warnings.includes(FAST_FOOD_WARNING));
});

// --- item 3: the destination is always required -------------------------------------------------

async function planGasThenAvalon(destinationRequired) {
  const maps = createFixtureMaps();
  return run({
    maps,
    userText: 'take me to Avalon Mall and stop for gas',
    steps: [
      { name: 'geocode_place', args: { query: 'Avalon Mall' } },
      { name: 'search_nearby_places', args: { category: 'gas_station', nearRef: 'p1' } },
      {
        name: 'propose_plan',
        args: {
          stops: [
            { ref: 'p2', category: 'gas_station', required: false },
            { ref: 'p1', required: destinationRequired },
          ],
        },
      },
    ],
  });
}

test('the final destination is forced to required, with a trace row only when it was changed', async () => {
  const forced = (await planGasThenAvalon(false)).res;
  assert.equal(forced.plan.stops.at(-1).required, true);
  assert.equal(forced.plan.stops[0].required, false, 'other stops keep what the model sent');
  const rows = forced.trace.filter((r) => r.name === 'destination');
  assert.equal(rows.length, 1);
  assert.deepEqual({ kind: rows[0].kind, summary: rows[0].summary }, { kind: 'deterministic', summary: 'destination marked required' });

  const unchanged = (await planGasThenAvalon(true)).res;
  assert.equal(unchanged.plan.stops.at(-1).required, true);
  assert.equal(unchanged.trace.filter((r) => r.name === 'destination').length, 0);
});

// --- item 6: along-route ranking ----------------------------------------------------------------

// Origin downtown, destination Avalon Mall (about 2.95 km west).
const DOWNTOWN_CAFE = {
  id: 'r-1', label: 'Downtown Espresso Bar', address: '1 Signal Hill Rd', lat: 47.59, lon: -52.69,
  primaryType: 'coffee_shop', rating: 4.9, wheelchairParking: true, ...open, // about 6 km detour
};
const KENMOUNT_RD_CAFE = {
  id: 'r-2', label: 'Kenmount Rd Coffee', address: '40 Kenmount Rd', lat: 47.567, lon: -52.735,
  primaryType: 'coffee_shop', rating: 4.1, ...open, // about 0.3 km detour, parking unknown
};
const MIDWAY_CAFE = {
  id: 'r-3', label: 'Midway Cafe', address: '200 Freshwater Rd', lat: 47.573, lon: -52.728,
  primaryType: 'cafe', rating: 3.9, ...open, // about 1 km detour
};

const NAMED_DOWNTOWN = 'take me to Avalon Mall and grab a coffee at Downtown Espresso Bar on the way';

function avalonPlan({ cafeRef = 'p2', constraints, nearby = [DOWNTOWN_CAFE, KENMOUNT_RD_CAFE, MIDWAY_CAFE], userText } = {}) {
  const maps = stubMaps(nearby);
  return run({
    maps,
    userText: userText ?? 'take me to Avalon Mall and grab a coffee on the way',
    steps: [
      { name: 'geocode_place', args: { query: 'Avalon Mall' } },
      { name: 'search_nearby_places', args: { category: 'cafe', nearRef: 'origin' } },
      {
        name: 'propose_plan',
        args: {
          stops: [
            { ref: cafeRef, category: 'cafe', required: false, ...(constraints ? { constraints } : {}) },
            { ref: 'p1', required: true },
          ],
        },
      },
    ],
  }).then((out) => ({ ...out, maps }));
}

test('along-route: a 0.3 km detour cafe ranks above a better-rated 6 km detour downtown cafe', async () => {
  const { model } = await avalonPlan();
  const seen = nearbyResultSeen(model);
  assert.deepEqual(seen.map((p) => p.label), ['Kenmount Rd Coffee', 'Midway Cafe', 'Downtown Espresso Bar']);
  assert.ok(Math.abs(seen[0].detourKm - 0.3) <= 0.1, `detour ${seen[0].detourKm}`);
  assert.ok(seen[2].detourKm >= 5.5, `detour ${seen[2].detourKm}`);
  assert.equal(seen[0].primaryType, 'coffee_shop');
});

test('along-route: searches the route midpoint and the destination, and merges duplicates by place id', async () => {
  const { maps, model } = await avalonPlan();
  assert.equal(maps.requests.length, 2);
  const [mid, dest] = maps.requests;
  assert.ok(Math.abs(mid.center.lat - (ORIGIN.lat + AVALON_MALL.lat) / 2) < 1e-9);
  assert.ok(Math.abs(mid.center.lon - (ORIGIN.lon + AVALON_MALL.lon) / 2) < 1e-9);
  // clamp(half of ~2950 m + 2000, 2000, 15000)
  assert.ok(mid.radiusM > 3400 && mid.radiusM < 3550, `radius ${mid.radiusM}`);
  assert.deepEqual({ lat: dest.center.lat, lon: dest.center.lon, radiusM: dest.radiusM }, { lat: AVALON_MALL.lat, lon: AVALON_MALL.lon, radiusM: 3000 });
  // Both searches return the same three places: each appears once.
  assert.equal(nearbyResultSeen(model).length, 3);
});

test('along-route radius is clamped to 15 km for long trips', async () => {
  const fixture = createFixtureMaps();
  const far = { id: 'far', label: 'Gander Airport', address: 'Gander', lat: 48.9369, lon: -54.5681 };
  const requests = [];
  const maps = {
    route: fixture.route,
    async geocode() { return [far]; },
    async searchNearby(center, options) { requests.push(options); return []; },
  };
  await run({
    maps,
    userText: 'drive to Gander and find a coffee on the way',
    steps: [
      { name: 'geocode_place', args: { query: 'Gander airport' } },
      searchCafes,
      { name: 'propose_plan', args: { stops: [{ ref: 'p1', required: true }] } },
    ],
  });
  assert.equal(requests[0].radiusM, 15000);
});

test('an explicit "near <place>" keeps the search where the user asked', async () => {
  const { maps } = await avalonPlan({ userText: 'take me to Avalon Mall, coffee near the harbour first' });
  assert.equal(maps.requests.length, 1);
  assert.deepEqual(maps.requests[0].center, { lat: ORIGIN.lat, lon: ORIGIN.lon });
  assert.equal(maps.requests[0].radiusM, 5000);
});

test('Change dropdown: top alternatives in detour order, with parking and hours at arrival', async () => {
  // The user names the downtown cafe (p4, last by detour), so it is kept: the dropdown lists the others,
  // closest detour first.
  const { res } = await avalonPlan({ cafeRef: 'p4', userText: NAMED_DOWNTOWN });
  const stop = res.plan.stops[0];
  assert.equal(stop.label, 'Downtown Espresso Bar');
  assert.ok(stop.checks.detourKm >= 5.5);
  const alts = stop.alternatives;
  assert.deepEqual(alts.map((a) => a.label), ['Kenmount Rd Coffee', 'Midway Cafe']);
  assert.ok(alts[0].detourKm < alts[1].detourKm);
  assert.deepEqual(
    alts.map((a) => [a.accessibleParking, a.openAtArrival]),
    [['not_verified', 'open'], ['not_verified', 'open']]
  );
});

test('Change dropdown keeps at most 5 alternatives', async () => {
  const many = Array.from({ length: 8 }, (_, i) => ({
    id: `m-${i}`, label: `Cafe ${i}`, address: `${i} Kenmount Rd`, lat: 47.562 + i * 0.001, lon: -52.73,
    primaryType: 'cafe', ...open,
  }));
  const { res } = await avalonPlan({ nearby: many });
  assert.equal(res.plan.stops[0].alternatives.length, 5);
});

test('maxDetourKm must: a 6 km detour is swapped for one within the limit and filtered from the dropdown', async () => {
  const { res } = await avalonPlan({ cafeRef: 'p4', userText: NAMED_DOWNTOWN, constraints: { maxDetourKm: 2, maxDetourLevel: 'must' } });
  const stop = res.plan.stops[0];
  assert.equal(stop.label, 'Kenmount Rd Coffee');
  assert.equal(stop.checks.detourLimit, 'within');
  assert.deepEqual(res.plan.constraints.swaps, [
    { stopIndex: 0, from: 'Downtown Espresso Bar', to: 'Kenmount Rd Coffee', reason: 'detour under 2 km' },
  ]);
  assert.deepEqual(stop.alternatives.map((a) => a.label), ['Midway Cafe'], 'the 6 km detour is not offered');
  assert.equal(res.plan.conflict, false);
});

test('maxDetourKm must with nothing within the limit: kept, with a conflict', async () => {
  const { res } = await avalonPlan({ cafeRef: 'p2', nearby: [DOWNTOWN_CAFE], constraints: { maxDetourKm: 2, maxDetourLevel: 'must' } });
  assert.equal(res.plan.stops[0].label, 'Downtown Espresso Bar');
  assert.equal(res.plan.stops[0].checks.detourLimit, 'over');
  assert.deepEqual(res.plan.constraints.conflicts, ['No coffee shop nearby is within 2 km of your way']);
});

test("'on the way' is a 3 km preference: over it is a warning, never a swap", async () => {
  const { res } = await avalonPlan({ cafeRef: 'p4', userText: NAMED_DOWNTOWN, constraints: { maxDetourKm: 3, maxDetourLevel: 'prefer' } });
  assert.equal(res.plan.stops[0].label, 'Downtown Espresso Bar');
  assert.deepEqual(res.plan.constraints.swaps, []);
  assert.deepEqual(res.plan.constraints.warnings, ['Detour over 3 km: Downtown Espresso Bar']);
  assert.equal(res.plan.stops[0].alternatives.length, 2, 'prefer does not filter the dropdown');
});

test('fake model reads detour limits like the prompt asks', () => {
  assert.deepEqual(parseMaxDetour('coffee, no more than 2 km out of my way'), { maxDetourKm: 2, maxDetourLevel: 'must' });
  assert.deepEqual(parseMaxDetour('grab a coffee on the way'), { maxDetourKm: 3, maxDetourLevel: 'prefer' });
  assert.equal(parseMaxDetour('find a quiet coffee shop'), null);
});
