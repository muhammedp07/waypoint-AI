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
