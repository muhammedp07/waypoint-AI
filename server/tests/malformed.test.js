// Malformed routes: adapters and normalizeRoute report PROVIDER_MALFORMED (never a TypeError), and the
// planner stops when the same tool fails with the same code twice in a row.
import test from 'node:test';
import assert from 'node:assert/strict';

import { ProviderError } from '../src/errors.js';
import { buildToolRegistry, normalizeRoute } from '../src/ai/tools.js';
import * as prompt from '../src/ai/prompts/planner.v3.js';
import { createPlanner } from '../src/ai/planner.js';
import { createFixtureMaps, ORIGIN } from '../evals/fixtures.js';

const NOW_ISO = '2026-12-19T16:00:00-03:30';

function scriptedModel(steps) {
  let i = 0;
  const model = {
    name: 'scripted',
    calls: 0,
    async generate() {
      model.calls += 1;
      const next = steps[i];
      i += 1;
      if (!next) throw new Error('script exhausted');
      const calls = Array.isArray(next) ? next : [next];
      return { modelContent: { role: 'model', parts: calls.map((c) => ({ functionCall: c })) }, calls };
    },
  };
  return model;
}

const isMalformed = (err) => {
  assert.ok(err instanceof ProviderError, `${err?.name}: ${err?.message}`);
  assert.equal(err.code, 'PROVIDER_MALFORMED');
  return true;
};

test('normalizeRoute: wrong shapes are PROVIDER_MALFORMED, never a TypeError', () => {
  const bad = [
    null,
    undefined,
    42,
    'route',
    [],
    {},
    { distanceM: 'far', durationS: null, legs: 'not-an-array', geometry: 42 }, // the eval fixture's payload
    { distanceM: 1000 },
    { durationS: 60 },
    { distanceM: Number.NaN, durationS: 60 },
    { distanceM: 1000, durationS: Number.POSITIVE_INFINITY },
    { distanceM: -5, durationS: 60 },
    { distanceM: 1000, durationS: 60, legs: 'not-an-array' },
    { distanceM: 1000, durationS: 60, legs: [null] },
    { distanceM: 1000, durationS: 60, legs: [{ distanceM: 'x', durationS: 60 }] },
    { distanceM: 1000, durationS: 60, legs: [{ distanceM: 1000 }] },
  ];
  for (const route of bad) {
    assert.throws(() => normalizeRoute(route), isMalformed, JSON.stringify(route));
  }
});

test('normalizeRoute: either unit, legs optional', () => {
  assert.deepEqual(normalizeRoute({ distanceM: 1234, durationS: 90, legs: [{ distanceM: 1234, durationS: 90 }] }), {
    distanceKm: 1.23,
    durationMin: 1.5,
    legs: [{ distanceKm: 1.23, durationMin: 1.5 }],
  });
  // ORS sends no legs.
  assert.deepEqual(normalizeRoute({ distanceKm: 2, durationMin: 4 }), { distanceKm: 2, durationMin: 4, legs: [] });
});

test('compute_route tool: a malformed provider route throws PROVIDER_MALFORMED', async () => {
  const tools = buildToolRegistry({ maps: createFixtureMaps({ routeMalformed: true }) });
  const ctx = { places: new Map([['origin', ORIGIN], ['p1', { lat: 47.56, lon: -52.75 }]]) };
  await assert.rejects(() => tools.get('compute_route').run({ refs: ['origin', 'p1'] }, ctx), isMalformed);
});

test('planner: propose_plan failing twice with PROVIDER_MALFORMED stops the run (no step-limit loop)', async () => {
  const propose = { name: 'propose_plan', args: { stops: [{ ref: 'p1', required: true }] } };
  const model = scriptedModel([
    { name: 'geocode_place', args: { query: 'Avalon Mall' } },
    propose,
    propose,
    propose,
    propose,
  ]);
  const planner = createPlanner({ model, tools: buildToolRegistry({ maps: createFixtureMaps({ routeMalformed: true }) }), prompt, maxSteps: 8 });
  const res = await planner.run({ userText: 'take me to Avalon Mall', origin: ORIGIN, clientNowIso: NOW_ISO });

  assert.deepEqual({ status: res.status, fallback: res.fallback, code: res.code }, {
    status: 'failed', fallback: 'manual_entry', code: 'PROVIDER_MALFORMED',
  });
  assert.equal(model.calls, 3, 'geocode, then two failed proposals; no further model calls');
  const last = res.trace.at(-1);
  assert.equal(last.summary, 'stopped: repeated PROVIDER_MALFORMED');
  assert.equal(last.kind, 'guard');
  assert.ok(!JSON.stringify(res.trace).includes('TOOL_ERROR'), 'no TypeError surfaced as TOOL_ERROR');
});

test('planner: compute_route called twice on a malformed route stops with PROVIDER_MALFORMED', async () => {
  const route = { name: 'compute_route', args: { refs: ['origin', 'p1'] } };
  const model = scriptedModel([{ name: 'geocode_place', args: { query: 'Avalon Mall' } }, route, route, route]);
  const planner = createPlanner({ model, tools: buildToolRegistry({ maps: createFixtureMaps({ routeMalformed: true }) }), prompt });
  const res = await planner.run({ userText: 'take me to Avalon Mall', origin: ORIGIN, clientNowIso: NOW_ISO });
  assert.equal(res.code, 'PROVIDER_MALFORMED');
  assert.equal(model.calls, 3);
  assert.equal(res.trace.at(-1).summary, 'stopped: repeated PROVIDER_MALFORMED');
});

test('planner: one failure, or failures with different codes or tools, do not stop the run', async () => {
  // UNKNOWN_REF from compute_route, then UNKNOWN_REF from propose_plan (another tool), then a valid plan.
  const model = scriptedModel([
    { name: 'geocode_place', args: { query: 'Avalon Mall' } },
    { name: 'compute_route', args: { refs: ['origin', 'p9'] } },
    { name: 'propose_plan', args: { stops: [{ ref: 'p9', required: true }] } },
    { name: 'propose_plan', args: { stops: [{ ref: 'p1', required: true }] } },
  ]);
  const planner = createPlanner({ model, tools: buildToolRegistry({ maps: createFixtureMaps() }), prompt });
  const res = await planner.run({ userText: 'take me to Avalon Mall', origin: ORIGIN, clientNowIso: NOW_ISO });
  assert.equal(res.status, 'awaiting_confirmation');
  assert.ok(!res.trace.some((r) => r.name === 'repeat_guard'));
});

test('planner: two failures of the same tool in one model turn also stop the run', async () => {
  const model = scriptedModel([
    [
      { name: 'compute_route', args: { refs: ['origin', 'p8'] } },
      { name: 'compute_route', args: { refs: ['origin', 'p9'] } },
    ],
  ]);
  const planner = createPlanner({ model, tools: buildToolRegistry({ maps: createFixtureMaps() }), prompt });
  const res = await planner.run({ userText: 'take me to Avalon Mall', origin: ORIGIN, clientNowIso: NOW_ISO });
  assert.equal(res.code, 'UNKNOWN_REF');
  assert.equal(res.trace.at(-1).summary, 'stopped: repeated UNKNOWN_REF');
});
