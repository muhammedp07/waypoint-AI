import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

// config.js validates env at import time, so set dummies BEFORE importing the app.
process.env.DATABASE_URL ??= 'postgres://x:x@localhost:5432/x';
process.env.ORS_API_KEY ??= 'test-key';
const { createApp } = await import('../src/app.js');
const { buildToolRegistry } = await import('../src/ai/tools.js');
const prompt = await import('../src/ai/prompts/planner.v3.js');
const { createPlanner } = await import('../src/ai/planner.js');
const { createFakeModel } = await import('../src/ai/fakeModel.js');
const { createFixtureMaps, ORIGIN } = await import('../evals/fixtures.js');
const { buildModifyInput, changesDeadline, planDiff } = await import('../src/planning/modify.js');

// Saturday 16:00 in St. John's (fixture hours are written for this time).
const NOW_ISO = '2026-12-19T16:00:00-03:30';
const CHANGE_TEXT = 'add a pharmacy after the gas station, keep my deadline';

function createSessionStore() {
  const sessions = new Map();
  return {
    async createSession({ tokenHash, expiresAt }) {
      const userId = crypto.randomUUID();
      sessions.set(tokenHash, { userId, expiresAt });
      return { userId };
    },
    async findActiveSession(tokenHash) {
      const entry = sessions.get(tokenHash);
      return entry && entry.expiresAt > new Date() ? { userId: entry.userId } : null;
    },
  };
}

function createTripsRepo() {
  const trips = new Map();
  const withStops = (userId, stops) => stops.map((s, i) => ({ ...s, id: crypto.randomUUID(), position: i }));
  return {
    trips,
    updates: 0,
    async createTrip({ userId, idempotencyKey, rawRequest, plan, stops, distanceM, durationS }) {
      const trip = { id: crypto.randomUUID(), userId, idempotencyKey, rawRequest, plan, distanceM, durationS, stops: withStops(userId, stops) };
      trips.set(trip.id, trip);
      return trip;
    },
    async updateTrip(userId, tripId, { plan, stops, distanceM, durationS }) {
      const trip = trips.get(tripId);
      if (!trip || trip.userId !== userId) return null;
      this.updates += 1;
      Object.assign(trip, { plan, distanceM, durationS, stops: withStops(userId, stops) });
      return trip;
    },
    async listTrips(userId) {
      return [...trips.values()].filter((t) => t.userId === userId);
    },
    async getTrip(userId, id) {
      const t = trips.get(id);
      return t && t.userId === userId ? t : null;
    },
    async deleteTrip() {
      return false;
    },
    async deleteAllTrips() {
      return 0;
    },
  };
}

async function withServer(fn) {
  const maps = createFixtureMaps();
  const tripsRepo = createTripsRepo();
  const planner = createPlanner({ model: createFakeModel(), tools: buildToolRegistry({ maps }), prompt });
  const server = createApp({
    mapsProvider: maps,
    tripsRepo,
    sessionStore: createSessionStore(),
    planner,
    planRateLimit: 1000,
  }).listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await fn({ base, tripsRepo });
  } finally {
    server.closeAllConnections?.();
    server.close();
  }
}

async function token(base) {
  return (await (await fetch(`${base}/api/session`, { method: 'POST' })).json()).token;
}

async function post(base, path, body, tok, headers = {}) {
  const res = await fetch(base + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}`, ...headers },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

// "take me to the mall and stop for gas <deadline>" -> pick Avalon Mall -> confirm. Returns the saved trip.
async function confirmedTrip(base, tok, deadlineText = 'before 5:30 pm') {
  const first = await post(base, '/api/plan', {
    text: `take me to the mall and stop for gas ${deadlineText}`,
    origin: ORIGIN,
    clientNowIso: NOW_ISO,
  }, tok);
  assert.equal(first.body.status, 'needs_clarification');
  const avalon = first.body.options.find((o) => o.label === 'Avalon Mall');
  const planned = await post(base, `/api/plan/${first.body.planId}/answer`, { ref: avalon.ref }, tok);
  assert.equal(planned.body.status, 'awaiting_confirmation');
  const confirmed = await post(base, `/api/plan/${first.body.planId}/confirm`, {}, tok, { 'Idempotency-Key': crypto.randomUUID() });
  assert.equal(confirmed.status, 201);
  return { trip: confirmed.body.trip, plan: planned.body.plan };
}

const modify = (base, tripId, tok, text = CHANGE_TEXT) =>
  post(base, `/api/trips/${tripId}/modify`, { text, currentPosition: { lat: ORIGIN.lat, lon: ORIGIN.lon }, clientNowIso: NOW_ISO }, tok);

test('modify keeps the deadline and inserts the pharmacy right after the gas stop', async () => {
  await withServer(async ({ base }) => {
    const tok = await token(base);
    const { trip, plan } = await confirmedTrip(base, tok);
    assert.equal(plan.deadlineLocalTime, '17:30');

    const res = await modify(base, trip.id, tok);
    assert.equal(res.status, 200);
    assert.equal(res.body.status, 'awaiting_confirmation');
    assert.equal(res.body.tripId, trip.id);
    const stops = res.body.plan.stops;
    assert.deepEqual(stops.map((s) => s.category), ['gas_station', 'pharmacy', null]);
    assert.equal(stops[0].label, plan.stops[0].label);
    assert.equal(stops.at(-1).label, 'Avalon Mall');
    assert.equal(res.body.plan.deadlineLocalTime, '17:30');
    assert.equal(res.body.plan.feasibility.feasible, true);
    assert.ok(res.body.trace.some((r) => r.name === 'search_nearby_places' && r.ok));
  });
});

test('modify diff lists the added pharmacy, both ETAs, the deadline and the slack', async () => {
  await withServer(async ({ base }) => {
    const tok = await token(base);
    const { trip, plan } = await confirmedTrip(base, tok);
    const { body } = await modify(base, trip.id, tok);
    const { diff } = body;
    const gas = plan.stops[0].label;
    const pharmacy = body.plan.stops[1].label;

    assert.deepEqual(diff.added, [{ label: pharmacy, afterLabel: gas }]);
    assert.deepEqual(diff.removed, []);
    // Before: the confirmed plan driven from the same position at the same time.
    assert.equal(diff.etaBefore, new Date(plan.feasibility.arrivalAt).toISOString());
    assert.equal(diff.etaAfter, new Date(body.plan.feasibility.arrivalAt).toISOString());
    assert.ok(new Date(diff.etaAfter) > new Date(diff.etaBefore));
    assert.equal(diff.deadline, new Date('2026-12-19T17:30:00-03:30').toISOString());
    assert.equal(diff.feasible, true);
    assert.equal(diff.slackMin, body.plan.feasibility.slackMin);
    assert.ok(diff.slackMin > 0);
  });
});

test('modify of another user\'s trip returns 404', async () => {
  await withServer(async ({ base }) => {
    const owner = await token(base);
    const other = await token(base);
    const { trip } = await confirmedTrip(base, owner);
    const res = await modify(base, trip.id, other);
    assert.equal(res.status, 404);
    assert.equal(res.body.error.code, 'NOT_FOUND');
  });
});

test('confirming a modification updates the same trip (no new trip), idempotently', async () => {
  await withServer(async ({ base, tripsRepo }) => {
    const tok = await token(base);
    const { trip } = await confirmedTrip(base, tok);
    const { body } = await modify(base, trip.id, tok);

    const headers = { 'Idempotency-Key': 'modify-confirm-key-1' };
    const first = await post(base, `/api/plan/${body.planId}/confirm`, {}, tok, headers);
    const again = await post(base, `/api/plan/${body.planId}/confirm`, {}, tok, headers);
    assert.equal(first.status, 201);
    assert.equal(first.body.trip.id, trip.id);
    assert.equal(again.body.trip.id, trip.id);
    assert.equal(tripsRepo.updates, 1);

    const trips = await tripsRepo.listTrips(first.body.trip.userId);
    assert.equal(trips.length, 1);
    // Start kept, then gas -> pharmacy -> Avalon Mall.
    const labels = trips[0].stops.map((s) => s.label);
    assert.equal(labels.length, 4);
    assert.equal(labels[0], ORIGIN.label);
    assert.equal(labels[2], body.plan.stops[1].label);
    assert.equal(labels[3], 'Avalon Mall');
    assert.equal(trips[0].plan.stops.length, 3);
    assert.equal(trips[0].plan.deadlineLocalTime, '17:30');
  });
});

test('a modification that misses the kept deadline comes back as a conflict', async () => {
  await withServer(async ({ base }) => {
    const tok = await token(base);
    // Gas + mall fits 16:20; adding a 10-minute pharmacy stop does not.
    const { trip, plan } = await confirmedTrip(base, tok, 'before 4:20 pm');
    assert.equal(plan.feasibility.feasible, true);

    const { body } = await modify(base, trip.id, tok);
    assert.equal(body.status, 'awaiting_confirmation');
    assert.equal(body.plan.deadlineLocalTime, '16:20');
    assert.equal(body.plan.feasibility.feasible, false);
    assert.ok(body.plan.feasibility.reasons.length > 0);
    assert.equal(body.diff.feasible, false);
    assert.ok(body.diff.slackMin < 0);
  });
});

test('modify validates its body and refuses a trip without an AI plan', async () => {
  await withServer(async ({ base, tripsRepo }) => {
    const tok = await token(base);
    const { trip } = await confirmedTrip(base, tok);
    const bad = await post(base, `/api/trips/${trip.id}/modify`, { text: 'x', currentPosition: { lat: 1, lon: 2 }, clientNowIso: NOW_ISO }, tok);
    assert.equal(bad.status, 400);

    tripsRepo.trips.get(trip.id).plan = null;
    const noPlan = await modify(base, trip.id, tok);
    assert.equal(noPlan.status, 409);
    assert.equal(noPlan.body.error.code, 'NO_PLAN');
  });
});

test('planner keeps the saved deadline when the model drops it, unless the user changes it', async () => {
  const maps = createFixtureMaps();
  const plan = {
    stops: [
      { ref: 'p2', label: 'Kenmount Gas', lat: 47.5622, lon: -52.7445, category: 'gas_station', required: true, durationMin: 7 },
      { ref: 'p1', label: 'Avalon Mall', lat: 47.5605, lon: -52.7519, category: null, required: true, durationMin: 0 },
    ],
    deadlineLocalTime: '17:30',
  };
  const input = buildModifyInput(plan);
  // A model that forgets the deadline. buildModifyInput re-registers the stops: p1 gas, p2 the mall.
  const run = (userText) => {
    const model = {
      name: 'scripted',
      async generate() {
        const c = { name: 'propose_plan', args: { stops: [{ ref: 'p2', required: true }] } };
        return { modelContent: { role: 'model', parts: [{ functionCall: c }] }, calls: [c] };
      },
    };
    return createPlanner({ model, tools: buildToolRegistry({ maps }), prompt }).run({
      userText, origin: ORIGIN, clientNowIso: NOW_ISO, history: input.history, currentPlan: input.currentPlan,
    });
  };

  const kept = await run('skip the gas stop');
  assert.equal(kept.plan.deadlineLocalTime, '17:30');
  assert.ok(kept.trace.some((r) => r.name === 'deadline' && r.summary === 'deadline kept: 17:30'));

  const dropped = await run('skip the gas stop, no deadline anymore');
  assert.equal(dropped.plan.deadlineLocalTime, undefined);
});

test('changesDeadline: only times and explicit removals count', () => {
  for (const t of ['keep my deadline', 'add a pharmacy after the gas station', 'swap the cafe']) {
    assert.equal(changesDeadline(t), false, t);
  }
  for (const t of ['make it 5:45', 'arrive by 6 pm', 'before 5', 'in 30 minutes', 'no deadline', 'drop my deadline']) {
    assert.equal(changesDeadline(t), true, t);
  }
});

test('planDiff reports removed stops and the first added stop after the current position', () => {
  const before = [{ label: 'Kenmount Gas', lat: 1, lon: 1 }, { label: 'Avalon Mall', lat: 2, lon: 2 }];
  const after = {
    stops: [{ label: 'Water Street Pharmacy', lat: 3, lon: 3 }, { label: 'Avalon Mall', lat: 2, lon: 2 }],
    feasibility: { arrivalAt: '2026-12-19T19:40:00.000Z', feasible: true, slackMin: null },
  };
  const diff = planDiff({ before, after, etaBefore: null, clientNowIso: NOW_ISO });
  assert.deepEqual(diff.added, [{ label: 'Water Street Pharmacy', afterLabel: 'Current position' }]);
  assert.deepEqual(diff.removed, [{ label: 'Kenmount Gas' }]);
  assert.equal(diff.deadline, null);
  assert.equal(diff.etaBefore, null);
});
