import test from 'node:test';
import assert from 'node:assert/strict';

import { alternatives, deadlineFromLocal, evaluatePlan } from '../src/planning/feasibility.js';

test('deadlineFromLocal parses local time using the UTC offset in clientNowIso', () => {
  const deadline = deadlineFromLocal('16:30', '2026-12-19T15:00:00-03:30');
  // 16:30 at -03:30 is 20:00 UTC on the same calendar day
  assert.equal(deadline.toISOString(), '2026-12-19T20:00:00.000Z');

  // Works even when local date differs from UTC date
  const lateDeadline = deadlineFromLocal('23:45', '2026-12-19T22:00:00-03:30');
  assert.equal(lateDeadline.toISOString(), '2026-12-20T03:15:00.000Z');
});

test('evaluatePlan returns feasible with positive slack when arrival is before deadline', () => {
  const now = new Date('2026-12-19T16:00:00-03:30');
  const deadline = deadlineFromLocal('16:45', '2026-12-19T16:00:00-03:30');
  const route = { durationS: 15 * 60 }; // 15 min drive
  const stops = [
    { ref: 'p1', category: 'gas_station', required: true, durationMin: 7 },
    { ref: 'p2', category: 'destination', required: true, durationMin: 0 },
  ];

  const result = evaluatePlan({ route, stops, now, deadline });

  assert.equal(result.driveMin, 15);
  assert.equal(result.stopMin, 7);
  assert.equal(result.totalMin, 22);
  assert.equal(result.feasible, true);
  assert.equal(result.slackMin, 23);
  assert.equal(result.reasons.length, 0);
  assert.equal(result.arrivalAt.toISOString(), new Date(now.getTime() + 22 * 60_000).toISOString());
});

test('infeasible plan (gas + pharmacy + coffee in 20 min) produces alternatives from dropping optional stops', async () => {
  const now = new Date('2026-12-19T16:00:00-03:30');
  const deadline = deadlineFromLocal('16:20', '2026-12-19T16:00:00-03:30');
  const origin = { lat: 47.56, lon: -52.71 };

  const stops = [
    { ref: 'gas', label: 'Esso', lat: 47.565, lon: -52.715, required: true, durationMin: 7 },
    { ref: 'pharm', label: 'Shoppers', lat: 47.57, lon: -52.72, required: false, durationMin: 10 },
    { ref: 'cafe', label: 'Tim Hortons', lat: 47.575, lon: -52.725, required: false, durationMin: 15 },
    { ref: 'dest', label: 'Home', lat: 47.58, lon: -52.73, required: true, durationMin: 0 },
  ];

  const fullEval = evaluatePlan({ route: { durationS: 10 * 60 }, stops, now, deadline });
  assert.equal(fullEval.driveMin, 10);
  assert.equal(fullEval.stopMin, 32);
  assert.equal(fullEval.totalMin, 42);
  assert.equal(fullEval.feasible, false);
  assert.equal(fullEval.slackMin, -22);
  assert.ok(fullEval.reasons.length > 0);

  const altRouteCalls = [];
  const routeFn = async (waypoints) => {
    altRouteCalls.push(waypoints);
    return { durationS: 8 * 60 }; // 8 min drive without one stop
  };

  const options = await alternatives({ stops, origin, now, deadline, routeFn });

  // Only optional intermediate stops (pharm and cafe) are dropped; gas and dest are required
  assert.equal(options.length, 2);
  assert.equal(altRouteCalls.length, 2);

  const droppedRefs = options.map((o) => o.droppedStop.ref).sort();
  assert.deepEqual(droppedRefs, ['cafe', 'pharm']);

  const withoutCafe = options.find((o) => o.droppedStop.ref === 'cafe');
  assert.equal(withoutCafe.driveMin, 8);
  assert.equal(withoutCafe.stopMin, 17); // gas (7) + pharm (10)
  assert.equal(withoutCafe.totalMin, 25);
  assert.equal(withoutCafe.feasible, false);
  assert.equal(withoutCafe.slackMin, -5);

  const withoutPharm = options.find((o) => o.droppedStop.ref === 'pharm');
  assert.equal(withoutPharm.driveMin, 8);
  assert.equal(withoutPharm.stopMin, 22); // gas (7) + cafe (15)
  assert.equal(withoutPharm.totalMin, 30);
  assert.equal(withoutPharm.feasible, false);
  assert.equal(withoutPharm.slackMin, -10);
});

// --- alternatives for every infeasible plan --------------------------------------------------------

const NOW = new Date('2026-12-19T16:00:00-03:30');
const NOW_LOCAL_ISO = '2026-12-19T16:00:00-03:30';
const ALL_REQUIRED = [
  { ref: 'gas', label: 'Kenmount Gas', lat: 47.565, lon: -52.715, required: true, durationMin: 7 },
  { ref: 'pharm', label: 'Water Street Pharmacy, 200 Water St', lat: 47.57, lon: -52.72, required: true, durationMin: 10 },
  { ref: 'dest', label: 'Avalon Mall', lat: 47.58, lon: -52.73, required: true, durationMin: 0 },
];

test('all stops required and infeasible: >= 2 alternatives, including keep-all-stops with a later arrival', async () => {
  const deadline = deadlineFromLocal('16:20', NOW_LOCAL_ISO);
  const baseRoute = { durationS: 12 * 60 }; // 12 + 17 min of stops = 29 min: 9 min late
  const options = await alternatives({
    stops: ALL_REQUIRED,
    origin: { lat: 47.56, lon: -52.71 },
    now: NOW,
    deadline,
    baseRoute,
    clientNowIso: NOW_LOCAL_ISO,
    routeFn: async () => ({ durationS: 9 * 60 }),
  });

  assert.ok(options.length >= 2, `${options.length} alternatives`);
  const later = options.find((o) => o.kind === 'later');
  assert.ok(later, 'keep all stops, arrive later');
  assert.equal(later.label, 'Keep all stops, arrive at 16:29');
  assert.equal(later.deadlineLocalTime, '16:29');
  assert.deepEqual(later.stops.map((s) => s.ref), ['gas', 'pharm', 'dest']);
  assert.equal(later.route, baseRoute);
  assert.equal(later.feasible, true);
  assert.ok(later.slackMin >= 0 && later.slackMin < 1);

  // No optional stop, so each required stop but the destination can be dropped, and says so.
  const drops = options.filter((o) => o.kind === 'drop');
  assert.deepEqual(drops.map((o) => o.droppedStop.ref).sort(), ['gas', 'pharm']);
  assert.ok(drops.every((o) => o.removesRequested === true));
  assert.ok(drops.some((o) => o.label === 'Drop Water Street Pharmacy: removes a stop you asked for'));
  assert.ok(!drops.some((o) => o.droppedStop.ref === 'dest'), 'the destination is never dropped');
  // Feasible first: keeping every stop and arriving later comes before infeasible drops.
  assert.equal(options[0].kind, 'later');
});

test('optional stops present: only they are dropped (not required ones), plus the later arrival', async () => {
  const stops = ALL_REQUIRED.map((s) => (s.ref === 'pharm' ? { ...s, required: false } : s));
  const options = await alternatives({
    stops,
    origin: { lat: 47.56, lon: -52.71 },
    now: NOW,
    deadline: deadlineFromLocal('16:25', NOW_LOCAL_ISO),
    baseRoute: { durationS: 12 * 60 },
    clientNowIso: NOW_LOCAL_ISO,
    routeFn: async () => ({ durationS: 9 * 60 }),
  });
  const drops = options.filter((o) => o.kind === 'drop');
  assert.deepEqual(drops.map((o) => [o.droppedStop.ref, o.removesRequested, o.label]), [['pharm', false, 'Drop Water Street Pharmacy']]);
  // Dropping the optional pharmacy fits (9 + 7 = 16 min): it ranks before arriving later.
  assert.deepEqual(options.map((o) => o.kind), ['drop', 'later']);
});

test('swap to a lower-detour candidate is offered only when it makes the plan feasible', async () => {
  const deadline = deadlineFromLocal('16:20', NOW_LOCAL_ISO);
  const closer = { ref: 'pharm2', label: 'Elizabeth Ave Pharmacy', lat: 47.571, lon: -52.721, required: true, durationMin: 10 };
  const slower = { ref: 'pharm3', label: 'Slow Pharmacy', lat: 47.572, lon: -52.722, required: true, durationMin: 10 };
  // Routes through the closer pharmacy take 2 min; anything else 9 min.
  const routeFn = async (wps) => ({ durationS: (wps.some((w) => w.lat === closer.lat) ? 2 : 9) * 60 });
  const base = { stops: ALL_REQUIRED, origin: { lat: 47.56, lon: -52.71 }, now: NOW, deadline, baseRoute: { durationS: 12 * 60 }, clientNowIso: NOW_LOCAL_ISO, routeFn };

  const withCloser = await alternatives({ ...base, swapCandidates: [[], [closer], []] });
  const swap = withCloser.find((o) => o.kind === 'swap');
  assert.ok(swap, 'swap offered');
  assert.equal(swap.label, 'Swap Water Street Pharmacy for Elizabeth Ave Pharmacy');
  assert.deepEqual(swap.stops.map((s) => s.ref), ['gas', 'pharm2', 'dest']);
  assert.equal(swap.feasible, true);
  assert.equal(withCloser[0], swap, 'a feasible swap keeps every stop: ranked first');

  const withSlower = await alternatives({ ...base, swapCandidates: [[], [slower], []] });
  assert.equal(withSlower.some((o) => o.kind === 'swap'), false, 'not offered when still late');
});

test('a single-stop infeasible plan still gets the later-arrival alternative', async () => {
  const dest = [{ ref: 'dest', label: 'Avalon Mall', lat: 47.58, lon: -52.73, required: true, durationMin: 0 }];
  const options = await alternatives({
    stops: dest,
    origin: { lat: 47.56, lon: -52.71 },
    now: NOW,
    deadline: deadlineFromLocal('16:05', NOW_LOCAL_ISO),
    baseRoute: { durationS: 10.5 * 60 },
    clientNowIso: NOW_LOCAL_ISO,
    routeFn: async () => { throw new Error('no route needed'); },
  });
  assert.deepEqual(options.map((o) => [o.kind, o.label]), [['later', 'Keep all stops, arrive at 16:11']]);
});

test('planner: all stops required, 20 minutes: alternatives include the later arrival and say what they remove', async () => {
  const { buildToolRegistry } = await import('../src/ai/tools.js');
  const prompt = await import('../src/ai/prompts/planner.v3.js');
  const { createPlanner } = await import('../src/ai/planner.js');
  const { createFixtureMaps, ORIGIN } = await import('../evals/fixtures.js');
  const steps = [
    { name: 'geocode_place', args: { query: 'Avalon Mall' } },
    { name: 'search_nearby_places', args: { category: 'gas_station', nearRef: 'origin' } },
    { name: 'search_nearby_places', args: { category: 'pharmacy', nearRef: 'origin' } },
    { name: 'search_nearby_places', args: { category: 'cafe', nearRef: 'origin' } },
    {
      name: 'propose_plan',
      args: {
        // Like live run 3: the model marked every stop required.
        stops: [
          { ref: 'p2', category: 'gas_station', required: true },
          { ref: 'p5', category: 'pharmacy', required: true },
          { ref: 'p7', category: 'cafe', required: true },
          { ref: 'p1', required: true },
        ],
        deadlineLocalTime: '16:20',
      },
    },
  ];
  let i = 0;
  const model = {
    name: 'scripted',
    async generate() {
      const c = steps[i];
      i += 1;
      return { modelContent: { role: 'model', parts: [{ functionCall: c }] }, calls: [c] };
    },
  };
  const planner = createPlanner({ model, tools: buildToolRegistry({ maps: createFixtureMaps() }), prompt });
  const res = await planner.run({ userText: 'gas, pharmacy and coffee, arrive at Avalon Mall in 20 minutes', origin: ORIGIN, clientNowIso: NOW_LOCAL_ISO });

  assert.equal(res.plan.feasibility.feasible, false);
  const alts = res.plan.alternatives;
  assert.ok(alts.length >= 2, `${alts.length} alternatives`);
  const later = alts.find((a) => a.kind === 'later');
  assert.ok(later?.feasible);
  assert.match(later.label, /^Keep all stops, arrive at \d{2}:\d{2}$/);
  assert.equal(later.stops.length, 4);
  assert.ok(alts.filter((a) => a.kind === 'drop').every((a) => a.removesRequested && /removes a stop you asked for$/.test(a.label)));
  // Each alternative carries its own constraint checks.
  assert.ok(later.stops.every((s) => s.checks));
});
