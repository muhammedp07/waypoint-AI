import test from 'node:test';
import assert from 'node:assert/strict';

import { buildToolRegistry } from '../src/ai/tools.js';
import * as prompt from '../src/ai/prompts/planner.v2.js';
import { createPlanner } from '../src/ai/planner.js';
import { createFakeModel, localTimePlus } from '../src/ai/fakeModel.js';
import { createFixtureMaps, ORIGIN } from '../evals/fixtures.js';

const NOW_ISO = '2026-12-19T16:00:00-03:30';

function makePlanner() {
  return createPlanner({
    model: createFakeModel(),
    tools: buildToolRegistry({ maps: createFixtureMaps() }),
    prompt,
  });
}

test('fake model: "the mall" asks which mall with both verified malls', async () => {
  const res = await makePlanner().run({ userText: 'take me to the mall and stop for gas', origin: ORIGIN, clientNowIso: NOW_ISO });
  assert.equal(res.status, 'needs_clarification');
  assert.match(res.question, /Which mall/);
  assert.deepEqual(res.options.map((o) => o.label), ['Avalon Mall', 'Village Shopping Centre']);
});

test('fake model: "User chose <ref>" plans a gas stop then the chosen place', async () => {
  const planner = makePlanner();
  const first = await planner.run({ userText: 'take me to the mall and stop for gas', origin: ORIGIN, clientNowIso: NOW_ISO });
  const avalon = first.options.find((o) => o.label === 'Avalon Mall');
  const res = await planner.run({
    userText: `User chose ${avalon.ref}`,
    origin: ORIGIN,
    clientNowIso: NOW_ISO,
    history: first.state,
  });
  assert.equal(res.status, 'awaiting_confirmation');
  assert.deepEqual(res.plan.stops.map((s) => s.category), ['gas_station', null]);
  assert.equal(res.plan.stops.at(-1).label, 'Avalon Mall');
});

test('fake model: "20 minutes" plans 3 stops with a 20-min deadline that does not fit', async () => {
  const res = await makePlanner().run({
    userText: 'get gas, pharmacy and coffee and arrive at Avalon Mall in 20 minutes',
    origin: ORIGIN,
    clientNowIso: NOW_ISO,
  });
  assert.equal(res.status, 'awaiting_confirmation');
  assert.equal(res.plan.stops.length, 4);
  assert.equal(res.plan.deadlineLocalTime, '16:20');
  assert.equal(res.plan.feasibility.feasible, false);
  assert.ok(res.plan.alternatives.length >= 1);
});

test('fake model: "simulate timeout" fails with AI_TIMEOUT and manual fallback', async () => {
  const res = await makePlanner().run({ userText: 'simulate timeout', origin: ORIGIN, clientNowIso: NOW_ISO });
  const { status, fallback, code } = res;
  assert.deepEqual({ status, fallback, code }, { status: 'failed', fallback: 'manual_entry', code: 'AI_TIMEOUT' });
  assert.deepEqual(res.trace.map((r) => [r.kind, r.ok, r.errorCode]), [['model', false, 'AI_TIMEOUT']]);
});

test('fake model: unknown request fails instead of guessing', async () => {
  const res = await makePlanner().run({ userText: 'fly me to the moon', origin: ORIGIN, clientNowIso: NOW_ISO });
  assert.equal(res.status, 'failed');
  assert.equal(res.code, 'AI_ERROR');
});

test('localTimePlus reads the local wall clock and wraps at midnight', () => {
  assert.equal(localTimePlus('2026-12-19T16:00:00-03:30', 20), '16:20');
  assert.equal(localTimePlus('2026-12-19T23:50:00-03:30', 20), '00:10');
  assert.equal(localTimePlus('garbage', 20), null);
});
