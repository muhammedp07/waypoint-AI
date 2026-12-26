import test from 'node:test';
import assert from 'node:assert/strict';

import { buildToolRegistry } from '../src/ai/tools.js';
import * as prompt from '../src/ai/prompts/planner.v3.js';
import { createPlanner } from '../src/ai/planner.js';
import { createFakeModel } from '../src/ai/fakeModel.js';
import {
  checkStop,
  isOpenAt,
  normalizeConstraints,
  stopArrivalTimes,
  UNVERIFIABLE,
} from '../src/planning/constraints.js';
import { dedupePlaces } from '../src/planning/dedupe.js';
import { AVALON_MALL, createFixtureMaps, hours, NEARBY, NST_OFFSET_MIN, ORIGIN, VILLAGE_MALL } from '../evals/fixtures.js';

const NOW_ISO = '2026-12-19T16:00:00-03:30'; // Saturday
const at = (iso) => new Date(iso);
const cafe = (label) => NEARBY.cafe.find((c) => c.label === label);

function scriptedModel(steps) {
  let i = 0;
  return {
    name: 'scripted',
    async generate() {
      const calls = [steps[i]];
      i += 1;
      return { modelContent: { role: 'model', parts: calls.map((c) => ({ functionCall: c })) }, calls };
    },
  };
}

// Search cafes near the origin, then propose one cafe ref with the given constraints.
async function planCafe(ref, constraints, maps = createFixtureMaps(), deadlineLocalTime, userText = 'find a coffee shop') {
  const model = scriptedModel([
    { name: 'search_nearby_places', args: { category: 'cafe', nearRef: 'origin' } },
    {
      name: 'propose_plan',
      args: {
        stops: [{ ref, category: 'cafe', required: true, constraints }],
        ...(deadlineLocalTime ? { deadlineLocalTime } : {}),
      },
    },
  ]);
  const planner = createPlanner({ model, tools: buildToolRegistry({ maps }), prompt });
  return planner.run({ userText, origin: ORIGIN, clientNowIso: NOW_ISO });
}

// Only these fixture cafes come back from the search.
function mapsWithCafes(...labels) {
  const fixture = createFixtureMaps();
  return {
    ...fixture,
    async searchNearby(...args) {
      return (await fixture.searchNearby(...args)).filter((p) => labels.includes(p.label));
    },
  };
}

// --- isOpenAt -----------------------------------------------------------------------------

test('isOpenAt: normal hours (Mon-Sat 08-18)', () => {
  const { openingPeriods } = cafe('Kenmount Cafe');
  assert.equal(isOpenAt(openingPeriods, NST_OFFSET_MIN, at('2026-12-19T16:06:00-03:30')), true);
  assert.equal(isOpenAt(openingPeriods, NST_OFFSET_MIN, at('2026-12-19T07:59:00-03:30')), false);
  assert.equal(isOpenAt(openingPeriods, NST_OFFSET_MIN, at('2026-12-19T18:00:00-03:30')), false, 'closing minute is closed');
});

test('isOpenAt: closed day (Sunday)', () => {
  assert.equal(isOpenAt(cafe('Kenmount Cafe').openingPeriods, NST_OFFSET_MIN, at('2026-12-20T12:00:00-03:30')), false);
});

test('isOpenAt: overnight periods, including Saturday night into Sunday', () => {
  const { openingPeriods } = cafe('Duckworth Night Owl Cafe'); // Thu-Sat 18:00-02:00
  assert.equal(isOpenAt(openingPeriods, NST_OFFSET_MIN, at('2026-12-19T16:10:00-03:30')), false);
  assert.equal(isOpenAt(openingPeriods, NST_OFFSET_MIN, at('2026-12-19T23:30:00-03:30')), true);
  assert.equal(isOpenAt(openingPeriods, NST_OFFSET_MIN, at('2026-12-19T01:30:00-03:30')), true, 'Friday night');
  assert.equal(isOpenAt(openingPeriods, NST_OFFSET_MIN, at('2026-12-20T01:30:00-03:30')), true, 'Saturday night wraps to Sunday');
  assert.equal(isOpenAt(openingPeriods, NST_OFFSET_MIN, at('2026-12-20T02:30:00-03:30')), false);
});

test('isOpenAt: 24-hour place, and the offset is applied (UTC input)', () => {
  const open24 = [{ open: { day: 0, hour: 0, minute: 0 } }];
  assert.equal(isOpenAt(open24, NST_OFFSET_MIN, at('2026-12-19T03:00:00Z')), true);
  // 19:00 UTC Saturday = 15:30 local: open 08-18 local.
  assert.equal(isOpenAt(hours(8, 18), NST_OFFSET_MIN, at('2026-12-19T19:00:00Z')), true);
  assert.equal(isOpenAt(hours(8, 18), 0, at('2026-12-19T19:00:00Z')), false);
});

test('isOpenAt: unknown hours or offset -> null', () => {
  assert.equal(isOpenAt(null, NST_OFFSET_MIN, at(NOW_ISO)), null);
  assert.equal(isOpenAt([], NST_OFFSET_MIN, at(NOW_ISO)), null);
  assert.equal(isOpenAt(hours(8, 18), null, at(NOW_ISO)), null);
  assert.equal(isOpenAt(hours(8, 18), NST_OFFSET_MIN, 'not a date'), null);
});

// --- checkStop ----------------------------------------------------------------------------

test('checkStop: verified, not available and unknown parking; unknown is never satisfied', () => {
  const arrival = at('2026-12-19T16:06:00-03:30');
  const c = { accessibleParking: 'must' };
  assert.deepEqual(checkStop(cafe('Kenmount Cafe'), c, arrival).satisfied.map((e) => e.constraint), ['accessibleParking', 'openAtArrival']);
  assert.deepEqual(checkStop(cafe('Harbour Coffee'), c, arrival).violated, [{ constraint: 'accessibleParking', level: 'must' }]);
  const unknown = checkStop(cafe('Duckworth Night Owl Cafe'), c, arrival);
  assert.deepEqual(unknown.unknown, [{ constraint: 'accessibleParking', level: 'must' }]);
  assert.deepEqual(unknown.violated, [{ constraint: 'openAtArrival', level: 'prefer' }], 'closed at arrival, default prefer');
});

test("checkStop: 'quiet' is unverifiable, never satisfied", () => {
  assert.ok(UNVERIFIABLE.includes('quiet'));
  const check = checkStop(cafe('Kenmount Cafe'), { qualities: ['Quiet', 'quiet'] }, at('2026-12-19T16:06:00-03:30'));
  assert.deepEqual(check.unverifiable, ['quiet']);
  assert.ok(!JSON.stringify([check.satisfied, check.violated, check.unknown]).includes('quiet'));
});

test('normalizeConstraints defaults openAtArrival to prefer and drops junk levels', () => {
  assert.deepEqual(normalizeConstraints(undefined), { openAtArrival: 'prefer' });
  assert.deepEqual(normalizeConstraints({ accessibleParking: 'always' }), { openAtArrival: 'prefer' });
});

test('stopArrivalTimes adds leg times and earlier stop dwell times', () => {
  const route = { legs: [{ durationMin: 5 }, { durationMin: 10 }] };
  const times = stopArrivalTimes(route, [{ durationMin: 7 }, { durationMin: 0 }], at(NOW_ISO));
  assert.deepEqual(times.map((t) => t.toISOString()), ['2026-12-19T19:35:00.000Z', '2026-12-19T19:52:00.000Z']);
  assert.deepEqual(stopArrivalTimes({ legs: [] }, [{}], at(NOW_ISO)), [null]);
});

// --- planner enforcement (fixture cafes: p1 Harbour no parking, p2 Kenmount verified, p3 Duckworth unknown/closed)

test('must accessible parking: code selects the cafe that verifiably has it over the model pick', async () => {
  const res = await planCafe('p1', { accessibleParking: 'must' });
  assert.equal(res.status, 'awaiting_confirmation');
  const stop = res.plan.stops[0];
  assert.equal(stop.label, 'Kenmount Cafe');
  assert.equal(stop.checks.accessibleParking, 'verified');
  assert.equal(stop.checks.openAtArrival, 'open');
  // Picked by code before the constraint check, so nothing is left to swap.
  assert.deepEqual(res.plan.constraints.swaps, []);
  assert.equal(res.plan.conflict, false);
  const row = res.trace.find((r) => r.name === 'selection');
  assert.deepEqual(
    { kind: row.kind, summary: row.summary },
    { kind: 'deterministic', summary: 'code selected Kenmount Cafe over model choice Harbour Coffee' }
  );
  // The route is recomputed once after the change.
  assert.equal(res.trace.filter((r) => r.name === 'compute_route').length, 2);
});

test('must accessible parking on a place the user named: kept by selection, swapped by the constraint check', async () => {
  const res = await planCafe('p1', { accessibleParking: 'must' }, createFixtureMaps(), undefined, 'coffee at Harbour Coffee, I need accessible parking');
  assert.equal(res.plan.stops[0].label, 'Kenmount Cafe');
  assert.equal(res.trace.some((r) => r.name === 'selection'), false);
  assert.deepEqual(res.plan.constraints.swaps, [
    { stopIndex: 0, from: 'Harbour Coffee', to: 'Kenmount Cafe', reason: 'accessible parking' },
  ]);
  assert.ok(res.trace.some((r) => r.summary === 'constraint: swapped Harbour Coffee -> Kenmount Cafe (accessible parking)'));
});

test('must accessible parking with no satisfying option: keeps the stop and reports a conflict', async () => {
  const fixture = createFixtureMaps();
  const maps = {
    ...fixture,
    async searchNearby(...args) {
      return (await fixture.searchNearby(...args)).filter((p) => p.label !== 'Kenmount Cafe');
    },
  };
  const res = await planCafe('p1', { accessibleParking: 'must' }, maps);
  assert.equal(res.plan.stops[0].label, 'Harbour Coffee');
  assert.equal(res.plan.stops[0].checks.accessibleParking, 'not_available');
  assert.equal(res.plan.conflict, true);
  assert.deepEqual(res.plan.constraints.conflicts, ['No coffee shop nearby has verified accessible parking']);
  assert.deepEqual(res.plan.constraints.swaps, []);
  const row = res.trace.find((r) => r.name === 'constraints');
  assert.equal(row.ok, false);
});

test('prefer accessible parking: code selects a cafe that has it when the search found one', async () => {
  const res = await planCafe('p1', { accessibleParking: 'prefer' });
  assert.equal(res.plan.stops[0].label, 'Kenmount Cafe');
  assert.equal(res.plan.stops[0].checks.accessibleParking, 'verified');
  assert.deepEqual(res.plan.constraints.warnings, []);
});

test('prefer accessible parking that is not available: warning only, no swap', async () => {
  const res = await planCafe('p1', { accessibleParking: 'prefer' }, mapsWithCafes('Harbour Coffee', 'Duckworth Night Owl Cafe'));
  assert.equal(res.plan.stops[0].label, 'Harbour Coffee');
  assert.equal(res.plan.stops[0].checks.accessibleParking, 'not_available');
  assert.deepEqual(res.plan.constraints, { swaps: [], conflicts: [], warnings: ['No accessible parking: Harbour Coffee'] });
  assert.equal(res.plan.conflict, false);
  assert.equal(res.trace.some((r) => r.name === 'constraints'), false);
});

test('unknown parking is shown as not verified, never verified', async () => {
  const res = await planCafe('p1', { accessibleParking: 'prefer' }, mapsWithCafes('Duckworth Night Owl Cafe'));
  assert.equal(res.plan.stops[0].label, 'Duckworth Night Owl Cafe');
  assert.equal(res.plan.stops[0].checks.accessibleParking, 'not_verified');
});

test('must open at arrival for a closed cafe: code selects an open one', async () => {
  const res = await planCafe('p3', { openAtArrival: 'must' });
  const stop = res.plan.stops[0];
  assert.equal(stop.label, 'Harbour Coffee');
  assert.equal(stop.checks.openAtArrival, 'open');
  assert.ok(stop.checks.arrivalAt);
  assert.ok(res.trace.some((r) => r.summary === 'code selected Harbour Coffee over model choice Duckworth Night Owl Cafe'));
});

test('must open at arrival for a closed cafe the user named: swapped to an open one', async () => {
  const res = await planCafe('p3', { openAtArrival: 'must' }, createFixtureMaps(), undefined, 'Duckworth Night Owl Cafe, it must be open');
  assert.equal(res.plan.stops[0].label, 'Harbour Coffee');
  assert.equal(res.plan.constraints.swaps[0].reason, 'open at arrival');
  assert.ok(res.trace.some((r) => r.summary === 'constraint: swapped Duckworth Night Owl Cafe -> Harbour Coffee (open at arrival)'));
});

test("'quiet' goes to plan.unverifiable and is never reported as verified", async () => {
  const res = await planCafe('p2', { accessibleParking: 'prefer', qualities: ['quiet'] });
  assert.deepEqual(res.plan.unverifiable, ["'quiet' can't be verified from map data"]);
  const { unverifiable, ...claims } = res.plan.stops[0].checks;
  assert.deepEqual(unverifiable, ['quiet']);
  assert.ok(!JSON.stringify(claims).includes('quiet'));
});

test('fake model, headline brief: deadline evaluated, verified accessible-parking cafe, quiet unverifiable', async () => {
  const planner = createPlanner({ model: createFakeModel(), tools: buildToolRegistry({ maps: createFixtureMaps() }), prompt });
  const res = await planner.run({
    userText: 'find a quiet coffee shop with accessible parking and make sure I arrive before 4:30',
    origin: ORIGIN,
    clientNowIso: NOW_ISO,
  });
  assert.equal(res.status, 'awaiting_confirmation');
  assert.equal(res.plan.deadlineLocalTime, '16:30');
  assert.equal(res.plan.feasibility.feasible, true);
  assert.equal(res.plan.stops[0].label, 'Kenmount Cafe');
  assert.equal(res.plan.stops[0].checks.accessibleParking, 'verified');
  assert.deepEqual(res.plan.unverifiable, ["'quiet' can't be verified from map data"]);
});

// --- dedupe -------------------------------------------------------------------------------

const AVALON_DUPLICATE = { ...AVALON_MALL, id: 'fx-avalon-entrance', address: '48 Kenmount Rd, St. John\'s, NL A1B 1W3', lat: AVALON_MALL.lat + 0.00036 }; // ~40 m north

test('dedupePlaces: same name within 150 m merges, keeping the fuller address', () => {
  const merged = dedupePlaces([AVALON_MALL, AVALON_DUPLICATE]);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].id, 'fx-avalon-entrance');
  assert.equal(dedupePlaces([AVALON_MALL, VILLAGE_MALL]).length, 2);
  assert.equal(dedupePlaces([AVALON_MALL, { ...AVALON_DUPLICATE, lat: AVALON_MALL.lat + 0.01 }]).length, 2, '>150 m apart');
});

test('geocode_place: two Avalon Mall entries 40 m apart -> 1 result and no clarification', async () => {
  const fixture = createFixtureMaps();
  const maps = { ...fixture, async geocode() { return [{ ...AVALON_MALL }, { ...AVALON_DUPLICATE }]; } };
  const tools = buildToolRegistry({ maps });
  const model = scriptedModel([
    { name: 'geocode_place', args: { query: 'the mall' } },
    { name: 'propose_plan', args: { stops: [{ ref: 'p1', required: true }] } },
  ]);
  const res = await createPlanner({ model, tools, prompt }).run({ userText: 'take me to the mall', origin: ORIGIN, clientNowIso: NOW_ISO });
  assert.equal(res.status, 'awaiting_confirmation');
  assert.equal(res.trace[1].summary, '1 place');
  assert.equal(res.plan.stops[0].label, 'Avalon Mall');
});

test('geocode_place: Avalon Mall and Village Shopping Centre stay 2 results', async () => {
  const tools = buildToolRegistry({ maps: createFixtureMaps() });
  const ctxPlaces = new Map();
  let n = 0;
  const ctx = {
    origin: ORIGIN,
    places: ctxPlaces,
    geocodeCalls: [],
    addPlace(p) {
      n += 1;
      ctxPlaces.set(`p${n}`, { ...p, ref: `p${n}` });
      return `p${n}`;
    },
  };
  const res = await tools.get('geocode_place').run({ query: 'the mall' }, ctx);
  assert.equal(res.count, 2);
  assert.deepEqual(res.places.map((p) => p.label), ['Avalon Mall', 'Village Shopping Centre']);
});
