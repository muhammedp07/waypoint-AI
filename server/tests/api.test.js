import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

// config.js validates env at import time, so set dummies BEFORE importing the app.
process.env.DATABASE_URL ??= 'postgres://x:x@localhost:5432/x';
process.env.ORS_API_KEY ??= 'test-key';
const { createApp } = await import('../src/app.js');
const { ProviderError } = await import('../src/errors.js');
const { withMapsCache } = await import('../src/providers/maps/cache.js');

function createFakeSessionStore() {
  const sessions = new Map();
  return {
    sessions,
    async createSession({ tokenHash, expiresAt }) {
      const userId = crypto.randomUUID();
      sessions.set(tokenHash, { userId, expiresAt });
      return { userId };
    },
    async findActiveSession(tokenHash) {
      const entry = sessions.get(tokenHash);
      if (!entry || entry.expiresAt <= new Date()) return null;
      return { userId: entry.userId };
    },
  };
}

function createFakeTripsRepo() {
  const trips = new Map();
  return {
    async createTrip({ userId, idempotencyKey, rawRequest, plan, stops, distanceM, durationS }) {
      for (const existing of trips.values()) {
        if (existing.userId === userId && existing.idempotencyKey === idempotencyKey) {
          return existing;
        }
      }
      const trip = {
        id: crypto.randomUUID(),
        userId,
        idempotencyKey,
        rawRequest,
        status: 'draft',
        plan,
        distanceM,
        durationS,
        stops: stops.map((s, i) => ({ ...s, id: crypto.randomUUID(), position: i })),
      };
      trips.set(trip.id, trip);
      return trip;
    },
    async listTrips(userId) {
      return [...trips.values()].filter((t) => t.userId === userId);
    },
    async getTrip(userId, id) {
      const trip = trips.get(id);
      return trip && trip.userId === userId ? trip : null;
    },
    async deleteTrip(userId, id) {
      const trip = trips.get(id);
      if (!trip || trip.userId !== userId) return false;
      trips.delete(id);
      return true;
    },
    async deleteAllTrips(userId) {
      let count = 0;
      for (const [id, trip] of trips.entries()) {
        if (trip.userId === userId) {
          trips.delete(id);
          count += 1;
        }
      }
      return count;
    },
  };
}

async function withServer(mapsProvider, fn, deps = {}) {
  const sessionStore = deps.sessionStore ?? createFakeSessionStore();
  const tripsRepo = deps.tripsRepo ?? createFakeTripsRepo();
  const server = createApp({
    mapsProvider,
    tripsRepo,
    sessionStore,
    ...(deps.planner ? { planner: deps.planner } : {}),
    ...(deps.pendingStore ? { pendingStore: deps.pendingStore } : {}),
  }).listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await fn(base, { sessionStore, tripsRepo });
  } finally {
    server.closeAllConnections?.();
    server.close();
  }
}

async function createToken(base) {
  const res = await fetch(base + '/api/session', { method: 'POST' });
  assert.equal(res.status, 201);
  const { token } = await res.json();
  assert.equal(typeof token, 'string');
  assert.ok(token.length >= 32);
  return token;
}

const authHeaders = (token, extra = {}) => ({
  'Content-Type': 'application/json',
  ...(token ? { Authorization: `Bearer ${token}` } : {}),
  ...extra,
});

const post = (base, path, body, { token, headers = {} } = {}) =>
  fetch(base + path, {
    method: 'POST',
    headers: authHeaders(token, headers),
    body: JSON.stringify(body),
  });

const fakeMaps = {
  geocode: async () => [{ id: 'x', label: "Avalon Mall, St. John's", lat: 47.55, lon: -52.74, confidence: 1, source: 'fake' }],
  route: async () => ({ distanceM: 1000, durationS: 120, geometry: [[47.5, -52.7], [47.6, -52.8]], provider: 'fake', trafficAware: false }),
  searchNearby: async () => [],
};

const sampleTripBody = {
  rawRequest: 'Downtown to Avalon Mall',
  plan: { summary: 'test' },
  stops: [
    { label: 'Downtown', lat: 47.56, lon: -52.71, provider: 'fake', providerPlaceId: 'p1', source: 'provider' },
    { label: 'Avalon Mall', lat: 47.55, lon: -52.74, provider: 'fake', source: 'user_entered' },
  ],
  distanceM: 4200,
  durationS: 480,
};

test('health returns ok', async () => {
  await withServer(fakeMaps, async (base) => {
    const res = await fetch(base + '/api/health');
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { status: 'ok' });
  });
});

test('GET /api/health/flags is public and returns only the four demo/provider fields', async () => {
  await withServer(fakeMaps, async (base) => {
    const res = await fetch(base + '/api/health/flags');
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual(Object.keys(body).sort(), ['aiProvider', 'demoFailTool', 'demoInjection', 'mapsProvider']);
    assert.equal(typeof body.demoInjection, 'boolean');
    assert.ok(body.demoFailTool === null || typeof body.demoFailTool === 'string');
    assert.equal(typeof body.mapsProvider, 'string');
    assert.equal(typeof body.aiProvider, 'string');
    assert.ok(!JSON.stringify(body).includes(process.env.GOOGLE_MAPS_API_KEY ?? 'unset-key'), 'no secrets');
  });
});

test('GET /api/health/flags reports active demo modes and nothing else', async () => {
  const app = createApp({
    mapsProvider: fakeMaps,
    planner: { async run() { return { status: 'failed' }; } },
    healthFlags: { demoInjection: true, demoFailTool: 'search_nearby_places', mapsProvider: 'fake', aiProvider: 'fake', secret: 'x' },
  });
  const server = app.listen(0);
  try {
    await new Promise((r) => server.once('listening', r));
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/health/flags`);
    assert.deepEqual(await res.json(), {
      demoInjection: true,
      demoFailTool: 'search_nearby_places',
      mapsProvider: 'fake',
      aiProvider: 'fake',
    });
  } finally {
    server.close();
  }
});

test('POST /api/session stores only the sha256 token hash', async () => {
  await withServer(fakeMaps, async (base, { sessionStore }) => {
    const token = await createToken(base);
    const expectedHash = crypto.createHash('sha256').update(token).digest('hex');
    assert.ok(sessionStore.sessions.has(expectedHash));
    assert.ok(!sessionStore.sessions.has(token));
  });
});

test('protected routes return 401 without a token', async () => {
  await withServer(fakeMaps, async (base) => {
    const res = await post(base, '/api/geocode', { text: 'Avalon Mall' });
    assert.equal(res.status, 401);
    assert.equal((await res.json()).error.code, 'UNAUTHORIZED');

    const routeRes = await post(base, '/api/route', { waypoints: [{ lat: 47.5, lon: -52.7 }, { lat: 47.6, lon: -52.8 }] });
    assert.equal(routeRes.status, 401);

    const nearbyRes = await post(base, '/api/places/nearby', { lat: 47.5, lon: -52.7, includedTypes: ['cafe'] });
    assert.equal(nearbyRes.status, 401);

    const tripsRes = await fetch(base + '/api/trips');
    assert.equal(tripsRes.status, 401);
    assert.equal((await tripsRes.json()).error.code, 'UNAUTHORIZED');
  });
});

test('geocode rejects too-short text', async () => {
  await withServer(fakeMaps, async (base) => {
    const token = await createToken(base);
    const res = await post(base, '/api/geocode', { text: 'a' }, { token });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error.code, 'VALIDATION');
  });
});

test('geocode returns provider places', async () => {
  await withServer(fakeMaps, async (base) => {
    const token = await createToken(base);
    const res = await post(base, '/api/geocode', { text: 'Avalon Mall' }, { token });
    const body = await res.json();
    assert.equal(res.status, 200);
    assert.equal(body.places[0].lat, 47.55);
  });
});

test('route rejects a single waypoint', async () => {
  await withServer(fakeMaps, async (base) => {
    const token = await createToken(base);
    const res = await post(base, '/api/route', { waypoints: [{ lat: 47.5, lon: -52.7 }] }, { token });
    assert.equal(res.status, 400);
  });
});

test('provider outage becomes a clear 503, not a crash', async () => {
  const down = {
    ...fakeMaps,
    route: async () => { throw new ProviderError('Maps provider is unreachable or timed out.', { status: 503, code: 'PROVIDER_UNAVAILABLE' }); },
  };
  await withServer(down, async (base) => {
    const token = await createToken(base);
    const res = await post(base, '/api/route', { waypoints: [{ lat: 47.5, lon: -52.7 }, { lat: 47.6, lon: -52.8 }] }, { token });
    assert.equal(res.status, 503);
    assert.equal((await res.json()).error.code, 'PROVIDER_UNAVAILABLE');
  });
});

test('missing Idempotency-Key returns 400', async () => {
  await withServer(fakeMaps, async (base) => {
    const token = await createToken(base);
    const res = await post(base, '/api/trips', sampleTripBody, { token });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error.code, 'VALIDATION');
  });
});

test('same Idempotency-Key twice returns the same trip id', async () => {
  await withServer(fakeMaps, async (base) => {
    const token = await createToken(base);
    const headers = { 'Idempotency-Key': 'trip-key-12345' };
    const first = await post(base, '/api/trips', sampleTripBody, { token, headers });
    const second = await post(base, '/api/trips', sampleTripBody, { token, headers });

    assert.equal(first.status, 201);
    assert.equal(second.status, 201);
    const firstBody = await first.json();
    const secondBody = await second.json();
    assert.equal(firstBody.trip.id, secondBody.trip.id);

    const listRes = await fetch(base + '/api/trips', { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(listRes.status, 200);
    assert.equal((await listRes.json()).trips.length, 1);
  });
});

test('user A cannot GET or DELETE user B trip (404)', async () => {
  await withServer(fakeMaps, async (base) => {
    const tokenA = await createToken(base);
    const tokenB = await createToken(base);

    const createRes = await post(base, '/api/trips', sampleTripBody, {
      token: tokenB,
      headers: { 'Idempotency-Key': 'user-b-trip-key' },
    });
    assert.equal(createRes.status, 201);
    const tripId = (await createRes.json()).trip.id;

    const getRes = await fetch(`${base}/api/trips/${tripId}`, {
      headers: { Authorization: `Bearer ${tokenA}` },
    });
    assert.equal(getRes.status, 404);

    const delRes = await fetch(`${base}/api/trips/${tripId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${tokenA}` },
    });
    assert.equal(delRes.status, 404);

    // Confirm user B still owns the trip.
    const getB = await fetch(`${base}/api/trips/${tripId}`, {
      headers: { Authorization: `Bearer ${tokenB}` },
    });
    assert.equal(getB.status, 200);
  });
});

test('maps cache calls provider once for two identical geocodes and does not cache route', async () => {
  let geocodeCalls = 0;
  let routeCalls = 0;
  const cached = withMapsCache({
    geocode: async (text) => {
      geocodeCalls += 1;
      return [{ id: '1', label: text, lat: 47.55, lon: -52.74, source: 'fake' }];
    },
    searchNearby: async () => [],
    route: async () => {
      routeCalls += 1;
      return { distanceM: 1000, durationS: 120, geometry: [[47.5, -52.7], [47.6, -52.8]], provider: 'fake', trafficAware: false };
    },
  });

  const first = await cached.geocode('Avalon Mall');
  const second = await cached.geocode('Avalon Mall', undefined);
  assert.equal(geocodeCalls, 1);
  assert.deepEqual(first, second);

  const wp = [{ lat: 47.5, lon: -52.7 }, { lat: 47.6, lon: -52.8 }];
  await cached.route(wp);
  await cached.route(wp);
  assert.equal(routeCalls, 2);
});

const samplePlanRequest = {
  text: 'Drive to Avalon Mall by 16:30',
  origin: { lat: 47.5615, lon: -52.7126, label: 'Downtown' },
  clientNowIso: '2026-12-19T16:00:00-03:30',
};

const sampleAwaitingPlan = {
  status: 'awaiting_confirmation',
  plan: {
    stops: [
      { ref: 'p1', label: 'Avalon Mall', address: '48 Kenmount Rd', lat: 47.558, lon: -52.752, required: true, durationMin: 0 },
    ],
    route: { distanceKm: 4.5, durationMin: 10, legs: [{ distanceKm: 4.5, durationMin: 10 }] },
    feasibility: { arrivalAt: '2026-12-19T19:40:00.000Z', totalMin: 10, driveMin: 10, stopMin: 0, feasible: true, slackMin: 20, reasons: [] },
    alternatives: [],
  },
  state: { contents: [], places: [] },
};

test('POST /api/plan/:planId/confirm by another user returns 404', async () => {
  const planner = { async run() { return sampleAwaitingPlan; } };
  await withServer(fakeMaps, async (base) => {
    const tokenA = await createToken(base);
    const tokenB = await createToken(base);

    const planRes = await post(base, '/api/plan', samplePlanRequest, { token: tokenA });
    assert.equal(planRes.status, 200);
    const { planId, status } = await planRes.json();
    assert.equal(status, 'awaiting_confirmation');
    assert.ok(planId);

    const confirmRes = await post(base, `/api/plan/${planId}/confirm`, {}, {
      token: tokenB,
      headers: { 'Idempotency-Key': 'confirm-key-other-user' },
    });
    assert.equal(confirmRes.status, 404);
  }, { planner });
});

test('POST /api/plan/:planId/confirm twice with same Idempotency-Key returns same trip', async () => {
  const planner = { async run() { return sampleAwaitingPlan; } };
  await withServer(fakeMaps, async (base) => {
    const token = await createToken(base);

    const planRes = await post(base, '/api/plan', samplePlanRequest, { token });
    assert.equal(planRes.status, 200);
    const { planId } = await planRes.json();

    const headers = { 'Idempotency-Key': 'confirm-key-same-123' };
    const first = await post(base, `/api/plan/${planId}/confirm`, {}, { token, headers });
    const second = await post(base, `/api/plan/${planId}/confirm`, {}, { token, headers });

    assert.equal(first.status, 201);
    assert.equal(second.status, 201);
    const firstBody = await first.json();
    const secondBody = await second.json();
    assert.equal(firstBody.trip.id, secondBody.trip.id);
    assert.ok(firstBody.trip.stops.every((s) => s.source === 'provider'));

    // A different key after pending was deleted returns 404.
    const third = await post(base, `/api/plan/${planId}/confirm`, {}, {
      token,
      headers: { 'Idempotency-Key': 'confirm-key-diff-456' },
    });
    assert.equal(third.status, 404);
  }, { planner });
});

test('POST /api/plan returns HTTP 200 with fallback when planner fails', async () => {
  const planner = {
    async run() {
      return { status: 'failed', fallback: 'manual_entry', code: 'AI_TIMEOUT' };
    },
  };
  await withServer(fakeMaps, async (base) => {
    const token = await createToken(base);
    const res = await post(base, '/api/plan', samplePlanRequest, { token });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.status, 'failed');
    assert.equal(body.fallback, 'manual_entry');
  }, { planner });
});

test('POST /api/plan/:planId/answer resumes planner with User chose <ref>', async () => {
  const seen = [];
  const planner = {
    async run(input) {
      seen.push(input);
      if (seen.length === 1) {
        return {
          status: 'needs_clarification',
          question: 'Which mall?',
          options: [{ ref: 'p1', label: 'Avalon Mall', address: '48 Kenmount Rd' }],
          state: { contents: [{ role: 'user', parts: [{ text: 'hi' }] }], places: [] },
        };
      }
      return sampleAwaitingPlan;
    },
  };
  await withServer(fakeMaps, async (base) => {
    const token = await createToken(base);
    const planRes = await post(base, '/api/plan', samplePlanRequest, { token });
    const { planId, status } = await planRes.json();
    assert.equal(status, 'needs_clarification');

    const ansRes = await post(base, `/api/plan/${planId}/answer`, { ref: 'p1' }, { token });
    assert.equal(ansRes.status, 200);
    const ansBody = await ansRes.json();
    assert.equal(ansBody.status, 'awaiting_confirmation');
    assert.equal(seen[1].userText, 'User chose p1');
    assert.deepEqual(seen[1].history, { contents: [{ role: 'user', parts: [{ text: 'hi' }] }], places: [] });
  }, { planner });
});

test('POST /api/plan/:planId/swap rejects ref not in alternatives with 400', async () => {
  const planner = {
    async run() {
      return {
        status: 'awaiting_confirmation',
        plan: {
          stops: [
            {
              ref: 'p2',
              label: 'Esso',
              address: '1 Main St',
              lat: 47.56,
              lon: -52.72,
              category: 'gas_station',
              required: true,
              durationMin: 7,
              openNow: true,
              alternatives: [
                { ref: 'p3', label: 'Shell', address: '2 Main St', openNow: true },
              ],
            },
            {
              ref: 'p1',
              label: 'Avalon Mall',
              address: '48 Kenmount Rd',
              lat: 47.558,
              lon: -52.752,
              required: true,
              durationMin: 0,
            },
          ],
          route: { distanceM: 5000, durationS: 600, legs: [] },
          feasibility: { arrivalAt: '2026-12-19T19:47:00.000Z', totalMin: 17, driveMin: 10, stopMin: 7, feasible: true, slackMin: 13, reasons: [] },
          alternatives: [],
        },
        state: {
          contents: [],
          places: [
            { ref: 'p1', label: 'Avalon Mall', address: '48 Kenmount Rd', lat: 47.558, lon: -52.752 },
            { ref: 'p2', label: 'Esso', address: '1 Main St', lat: 47.56, lon: -52.72 },
            { ref: 'p3', label: 'Shell', address: '2 Main St', lat: 47.561, lon: -52.721 },
          ],
        },
      };
    },
  };

  await withServer(fakeMaps, async (base) => {
    const token = await createToken(base);
    const planRes = await post(base, '/api/plan', samplePlanRequest, { token });
    const { planId } = await planRes.json();

    const swapRes = await post(
      base,
      `/api/plan/${planId}/swap`,
      { stopIndex: 0, ref: 'p99' },
      { token }
    );
    assert.equal(swapRes.status, 400);
    assert.equal((await swapRes.json()).error.code, 'VALIDATION');
  }, { planner });
});

test('POST /api/plan/:planId/swap replaces stop and recomputes route without calling model', async () => {
  let plannerCalls = 0;
  let routeCalls = 0;
  const swapMaps = {
    ...fakeMaps,
    async route(waypoints) {
      routeCalls += 1;
      assert.equal(waypoints.length, 3);
      assert.equal(waypoints[1].lat, 47.561);
      return {
        distanceM: 7200,
        durationS: 840,
        geometry: [
          [47.5615, -52.7126],
          [47.561, -52.721],
          [47.558, -52.752],
        ],
        legs: [
          { distanceM: 3200, durationS: 360 },
          { distanceM: 4000, durationS: 480 },
        ],
        provider: 'fake',
        trafficAware: true,
      };
    },
  };

  const planner = {
    async run() {
      plannerCalls += 1;
      return {
        status: 'awaiting_confirmation',
        plan: {
          stops: [
            {
              ref: 'p2',
              label: 'Esso',
              address: '1 Main St',
              lat: 47.56,
              lon: -52.72,
              category: 'gas_station',
              required: true,
              durationMin: 7,
              openNow: true,
              alternatives: [
                { ref: 'p3', label: 'Shell', address: '2 Main St', openNow: false },
              ],
            },
            {
              ref: 'p1',
              label: 'Avalon Mall',
              address: '48 Kenmount Rd',
              lat: 47.558,
              lon: -52.752,
              required: true,
              durationMin: 0,
            },
          ],
          route: { distanceM: 5000, durationS: 600, legs: [] },
          feasibility: { arrivalAt: '2026-12-19T19:47:00.000Z', totalMin: 17, driveMin: 10, stopMin: 7, feasible: true, slackMin: 13, reasons: [] },
          alternatives: [],
          deadlineLocalTime: '16:30',
        },
        state: {
          contents: [],
          places: [
            { ref: 'p1', label: 'Avalon Mall', address: '48 Kenmount Rd', lat: 47.558, lon: -52.752 },
            { ref: 'p2', label: 'Esso', address: '1 Main St', lat: 47.56, lon: -52.72 },
            { ref: 'p3', label: 'Shell', address: '2 Main St', lat: 47.561, lon: -52.721 },
          ],
        },
      };
    },
  };

  await withServer(swapMaps, async (base) => {
    const token = await createToken(base);
    const planRes = await post(base, '/api/plan', samplePlanRequest, { token });
    const { planId } = await planRes.json();
    assert.equal(plannerCalls, 1);
    assert.equal(routeCalls, 0);

    const swapRes = await post(
      base,
      `/api/plan/${planId}/swap`,
      { stopIndex: 0, ref: 'p3' },
      { token }
    );
    assert.equal(swapRes.status, 200);
    const body = await swapRes.json();
    assert.equal(body.status, 'awaiting_confirmation');
    assert.equal(body.plan.stops[0].ref, 'p3');
    assert.equal(body.plan.stops[0].label, 'Shell');
    assert.equal(body.plan.stops[0].alternatives[0].ref, 'p2');
    assert.equal(body.plan.route.distanceM, 7200);
    assert.equal(body.plan.feasibility.driveMin, 14);
    assert.equal(body.plan.feasibility.totalMin, 21);
    assert.equal(routeCalls, 1);
    assert.equal(plannerCalls, 1); // model not called on swap
  }, { planner });
});
