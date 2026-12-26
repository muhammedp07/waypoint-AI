// Code picks which nearby place a stop uses; a destination the user named must be in the plan.
import test from 'node:test';
import assert from 'node:assert/strict';

import { buildToolRegistry } from '../src/ai/tools.js';
import * as prompt from '../src/ai/prompts/planner.v3.js';
import { createPlanner } from '../src/ai/planner.js';
import { detourText, placeName, rankStopCandidates, userNamedPlace } from '../src/planning/selection.js';
import { detourM } from '../src/planning/geo.js';
import { AVALON_MALL, createFixtureMaps, hours, NEARBY, NST_OFFSET_MIN, ORIGIN } from '../evals/fixtures.js';

const NOW_ISO = '2026-12-19T16:00:00-03:30'; // Saturday
const byLabel = (list, label) => list.find((p) => p.label === label);
const KENMOUNT_GAS = byLabel(NEARBY.gas_station, 'Kenmount Gas');
const ELIZABETH = byLabel(NEARBY.pharmacy, 'Elizabeth Ave Pharmacy');
const WATER_ST = byLabel(NEARBY.pharmacy, 'Water Street Pharmacy');

function scriptedModel(steps) {
  let i = 0;
  const model = {
    name: 'scripted',
    inputs: [],
    async generate({ contents }) {
      model.inputs.push(structuredClone(contents));
      const next = steps[i];
      i += 1;
      if (!next) throw new Error('script exhausted');
      const calls = [next];
      return { modelContent: { role: 'model', parts: calls.map((c) => ({ functionCall: c })) }, calls };
    },
  };
  return model;
}

function run(steps, userText, maps = createFixtureMaps()) {
  const model = scriptedModel(steps);
  const planner = createPlanner({ model, tools: buildToolRegistry({ maps }), prompt });
  return planner.run({ userText, origin: ORIGIN, clientNowIso: NOW_ISO }).then((res) => ({ res, model }));
}

// Case 3 of the evals: gas near the origin, a pharmacy near the gas station, then Avalon Mall.
// Search results (ranked by rating, no destination yet): p1 Kenmount Gas, p2 Freshwater, p3 Topsail;
// p4 Elizabeth Ave, p5 Water Street; p6 Avalon Mall.
const ORDERED = 'get gas, then a pharmacy, then go to Avalon Mall';
const orderedSteps = (pharmacyRef, { destination = true } = {}) => [
  { name: 'search_nearby_places', args: { category: 'gas_station', nearRef: 'origin' } },
  { name: 'search_nearby_places', args: { category: 'pharmacy', nearRef: 'p1' } },
  { name: 'geocode_place', args: { query: 'Avalon Mall' } },
  {
    name: 'propose_plan',
    args: {
      stops: [
        { ref: 'p1', category: 'gas_station', required: false },
        { ref: pharmacyRef, category: 'pharmacy', required: false },
        ...(destination ? [{ ref: 'p6', required: true }] : []),
      ],
    },
  },
];

// --- pure ------------------------------------------------------------------------------------------

test('placeName and detourText', () => {
  assert.equal(placeName('Shoppers Drug Mart, 123 Main St'), 'Shoppers Drug Mart');
  assert.equal(detourText(412), ' (+0.4 km)');
  assert.equal(detourText(null), '');
});

test('userNamedPlace: every distinctive word of the name, in the user\'s own words', () => {
  assert.equal(userNamedPlace(WATER_ST, 'stop at Water Street Pharmacy then Avalon Mall'), true);
  assert.equal(userNamedPlace(WATER_ST, 'the water street pharmacy please'), true);
  assert.equal(userNamedPlace(WATER_ST, 'get a pharmacy on Water St'), false, '"street" not said');
  assert.equal(userNamedPlace(KENMOUNT_GAS, 'stop for gas'), false, 'kind words do not name a place');
  assert.equal(userNamedPlace(KENMOUNT_GAS, 'gas at Kenmount'), true);
  assert.equal(userNamedPlace({ label: 'Pharmacy' }, 'get a pharmacy'), false, 'no distinctive words');
});

test('rankStopCandidates: category fit, then musts, then preferences, then detour, then rating', () => {
  const open = { openingPeriods: hours(7, 21), utcOffsetMinutes: NST_OFFSET_MIN };
  const base = { primaryType: 'pharmacy', ...open };
  const near = { ...base, label: 'Near', lat: 47.5612, lon: -52.73, rating: 3.0 };
  const far = { ...base, label: 'Far', lat: 47.58, lon: -52.73, rating: 5.0 };
  const nearParking = { ...near, label: 'Near parking', lat: 47.5613, wheelchairParking: true };
  const wrongKind = { ...near, label: 'Wrong kind', primaryType: 'fast_food_restaurant', lat: 47.5611 };
  const opts = (constraints) => ({
    category: 'cafe', constraints, arrivalAt: new Date(NOW_ISO), isDestination: false,
    origin: ORIGIN, prev: ORIGIN, destination: AVALON_MALL,
  });
  const order = (cands, constraints) => rankStopCandidates(cands, opts(constraints)).map((r) => r.place.label);

  // Detour beats rating.
  assert.deepEqual(order([far, near]), ['Near', 'Far']);
  // Category fit beats detour (a cafe search: primaryType pharmacy fits "1", fast food is excluded "2").
  assert.deepEqual(order([wrongKind, far]), ['Far', 'Wrong kind']);
  // A must beats detour; an unknown is not met.
  assert.deepEqual(order([near, { ...far, wheelchairParking: true }], { accessibleParking: 'must' }), ['Far', 'Near']);
  // A preference beats detour too, but not a must.
  assert.deepEqual(order([near, nearParking], { accessibleParking: 'prefer' }), ['Near parking', 'Near']);
  // Detour is measured from the stop before (prev), not from the origin.
  const fromGas = rankStopCandidates([WATER_ST, ELIZABETH], { ...opts(), category: 'pharmacy', prev: KENMOUNT_GAS });
  assert.deepEqual(fromGas.map((r) => r.place.label), ['Elizabeth Ave Pharmacy', 'Water Street Pharmacy']);
  assert.ok(fromGas[0].detourM < fromGas[1].detourM);
});

// --- planner: code picks the nearby place -----------------------------------------------------------

test('code selects the lowest-detour pharmacy over the model choice, with a trace row', async () => {
  const { res } = await run(orderedSteps('p5'), ORDERED);
  assert.equal(res.status, 'awaiting_confirmation');
  assert.deepEqual(res.plan.stops.map((s) => s.label), ['Kenmount Gas', 'Elizabeth Ave Pharmacy', 'Avalon Mall']);
  const expected =
    `code selected Elizabeth Ave Pharmacy${detourText(detourM(KENMOUNT_GAS, ELIZABETH, AVALON_MALL))}` +
    ` over model choice Water Street Pharmacy${detourText(detourM(KENMOUNT_GAS, WATER_ST, AVALON_MALL))}`;
  const rows = res.trace.filter((r) => r.name === 'selection');
  assert.deepEqual(rows.map((r) => r.summary), [expected]);
  assert.equal(rows[0].kind, 'deterministic');
  // The route is recomputed once for the selected stop.
  assert.equal(res.trace.filter((r) => r.name === 'compute_route').length, 2);
  // The model's choice stays available in the Change dropdown.
  assert.ok(res.plan.stops[1].alternatives.some((a) => a.label === 'Water Street Pharmacy'));
});

test('no trace row when the model already chose the top-ranked place', async () => {
  const { res } = await run(orderedSteps('p4'), ORDERED);
  assert.deepEqual(res.plan.stops.map((s) => s.label), ['Kenmount Gas', 'Elizabeth Ave Pharmacy', 'Avalon Mall']);
  assert.equal(res.trace.some((r) => r.name === 'selection'), false);
  assert.equal(res.trace.filter((r) => r.name === 'compute_route').length, 1);
});

test('a place the user named in their own words is kept', async () => {
  const text = 'get gas, then Water Street Pharmacy, then go to Avalon Mall';
  const { res } = await run(orderedSteps('p5'), text);
  assert.equal(res.plan.stops[1].label, 'Water Street Pharmacy');
  assert.equal(res.trace.some((r) => r.name === 'selection'), false);
});

test('a place the user chose from a clarification is kept', async () => {
  const model = scriptedModel([
    { name: 'propose_plan', args: { stops: [{ ref: 'p2', category: 'pharmacy', required: true }] } },
  ]);
  const planner = createPlanner({ model, tools: buildToolRegistry({ maps: createFixtureMaps() }), prompt });
  const places = NEARBY.pharmacy.map((p, i) => ({ ref: `p${i + 1}`, ...p, providerPlaceId: p.id, category: 'pharmacy' }));
  const res = await planner.run({
    userText: 'User chose p2',
    origin: ORIGIN,
    clientNowIso: NOW_ISO,
    history: {
      contents: [],
      places,
      geocodeCalls: [],
      nearbyCalls: [{ category: 'pharmacy', nearRef: 'origin', items: places.map((p) => ({ ref: p.ref, label: p.label })) }],
      userChosenRefs: [],
      originalUserText: 'find a pharmacy',
    },
  });
  assert.equal(res.plan.stops[0].label, 'Water Street Pharmacy');
  assert.equal(res.trace.some((r) => r.name === 'selection'), false);
});

// --- planner: a destination the user named must be in the plan -------------------------------------

test('propose_plan without the named destination gets "destination missing: <name>" back', async () => {
  const { res, model } = await run([...orderedSteps('p4', { destination: false }), orderedSteps('p4')[3]], ORDERED);
  // The model was told, retried with the mall, and the plan went through.
  const told = model.inputs.at(-1).at(-1).parts.find((p) => p.functionResponse?.name === 'propose_plan');
  assert.deepEqual(told.functionResponse.response.result, {
    error: 'DESTINATION_MISSING',
    message: 'destination missing: Avalon Mall',
  });
  assert.equal(res.status, 'awaiting_confirmation');
  assert.equal(res.plan.stops.at(-1).label, 'Avalon Mall');
  const rejected = res.trace.find((r) => r.errorCode === 'DESTINATION_MISSING');
  assert.equal(rejected.summary, 'rejected: DESTINATION_MISSING');
});

test('omitting the named destination twice stops the run with DESTINATION_MISSING', async () => {
  const withoutMall = orderedSteps('p4', { destination: false })[3];
  const { res } = await run([...orderedSteps('p4', { destination: false }), withoutMall, withoutMall], ORDERED);
  assert.deepEqual({ status: res.status, code: res.code, fallback: res.fallback }, {
    status: 'failed', code: 'DESTINATION_MISSING', fallback: 'manual_entry',
  });
  assert.equal(res.trace.at(-1).summary, 'stopped: repeated DESTINATION_MISSING');
});

test('no destination check for vague, ungrounded or "near" searches', async () => {
  const cafeNear = [
    { name: 'geocode_place', args: { query: 'Avalon Mall' } },
    { name: 'search_nearby_places', args: { category: 'cafe', nearRef: 'p1' } },
    { name: 'propose_plan', args: { stops: [{ ref: 'p2', category: 'cafe', required: true }] } },
  ];
  // "near Avalon Mall" is a search area, not a destination.
  const near = await run(cafeNear, 'find a coffee shop near Avalon Mall');
  assert.equal(near.res.status, 'awaiting_confirmation');
  // A query with words the user never said is not the user naming it.
  const typo = await run(
    [{ name: 'geocode_place', args: { query: 'Avalon Mall' } }, { name: 'search_nearby_places', args: { category: 'cafe', nearRef: 'origin' } }, { name: 'propose_plan', args: { stops: [{ ref: 'p2', category: 'cafe', required: true }] } }],
    'coffee then avlon'
  );
  assert.equal(typo.res.status, 'awaiting_confirmation');
});
