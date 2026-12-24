import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

// config.js validates env at import time, so set dummies BEFORE importing the app.
process.env.DATABASE_URL ??= 'postgres://x:x@localhost:5432/x';
process.env.GOOGLE_MAPS_API_KEY ??= 'test-key';

const { createApp } = await import('../src/app.js');
const { percentile, summarizeEvents } = await import('../src/observability/stats.js');
const { buildToolRegistry } = await import('../src/ai/tools.js');
const prompt = await import('../src/ai/prompts/planner.v2.js');
const { createPlanner } = await import('../src/ai/planner.js');

const ORIGIN = { lat: 47.5615, lon: -52.7126, label: 'Downtown' };
const NOW_ISO = '2026-12-19T16:00:00-03:30';

function createFakeSessionStore() {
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

// Stores events for every user; the repo filters by userId like the SQL does.
function createFakeEventsRepo() {
  const events = [];
  return {
    events,
    requestedUserIds: [],
    async listEvalEventsForUser(userId) {
      this.requestedUserIds.push(userId);
      return events.filter((e) => e.userId === userId);
    },
  };
}

async function withServer(deps, fn) {
  const sessionStore = createFakeSessionStore();
  const server = createApp({ sessionStore, ...deps }).listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await fn(base, sessionStore);
  } finally {
    server.closeAllConnections?.();
    server.close();
  }
}

async function createSession(base) {
  const res = await fetch(base + '/api/session', { method: 'POST' });
  const { token } = await res.json();
  return token;
}

test('percentile uses nearest rank and ignores non-numbers', () => {
  assert.equal(percentile([], 50), null);
  assert.equal(percentile([5], 95), 5);
  assert.equal(percentile([10, 20, 30, 40, null], 50), 20);
  assert.equal(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 95), 10);
});

test('summarizeEvents returns count, success rate, p50/p95 and top error codes', () => {
  const summary = summarizeEvents([
    { success: true, latencyMs: 100, errorCode: null },
    { success: true, latencyMs: 200, errorCode: 'CLARIFICATION_ENFORCED' },
    { success: false, latencyMs: 300, errorCode: 'AI_TIMEOUT' },
    { success: false, latencyMs: 400, errorCode: 'AI_TIMEOUT' },
  ]);
  assert.deepEqual(summary, {
    count: 4,
    successRate: 0.5,
    latencyMs: { p50: 200, p95: 400 },
    topErrorCodes: [
      { code: 'AI_TIMEOUT', count: 2 },
      { code: 'CLARIFICATION_ENFORCED', count: 1 },
    ],
  });
});

test('GET /api/eval/summary requires a session', async () => {
  await withServer({ eventsRepo: createFakeEventsRepo() }, async (base) => {
    const res = await fetch(base + '/api/eval/summary');
    assert.equal(res.status, 401);
  });
});

test('GET /api/eval/summary only summarizes the caller\'s events', async () => {
  const eventsRepo = createFakeEventsRepo();
  await withServer({ eventsRepo }, async (base, sessionStore) => {
    const token = await createSession(base);
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    const { userId } = await sessionStore.findActiveSession(tokenHash);

    eventsRepo.events.push(
      { userId, success: true, latencyMs: 120, errorCode: null },
      { userId, success: false, latencyMs: 900, errorCode: 'AI_TIMEOUT' },
      { userId: crypto.randomUUID(), success: false, latencyMs: 5000, errorCode: 'OTHER_USER_ERROR' }
    );

    const res = await fetch(base + '/api/eval/summary', { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual(eventsRepo.requestedUserIds, [userId]);
    assert.equal(body.count, 2);
    assert.equal(body.successRate, 0.5);
    assert.deepEqual(body.latencyMs, { p50: 120, p95: 900 });
    assert.deepEqual(body.topErrorCodes, [{ code: 'AI_TIMEOUT', count: 1 }]);
    assert.ok(!JSON.stringify(body).includes('OTHER_USER_ERROR'));
  });
});

test('POST /api/plan without origin returns 400 ORIGIN_REQUIRED and never calls the planner', async () => {
  let plannerCalls = 0;
  const planner = {
    async run() {
      plannerCalls += 1;
      return { status: 'failed', fallback: 'manual_entry', code: 'AI_ERROR' };
    },
  };
  await withServer({ planner }, async (base) => {
    const token = await createSession(base);
    const res = await fetch(base + '/api/plan', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ text: 'take me to Avalon Mall', clientNowIso: NOW_ISO }),
    });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error.code, 'ORIGIN_REQUIRED');
    assert.equal(plannerCalls, 0);
  });
});

test('planner logEvent carries userId, prompt version and summed token usage', async () => {
  const steps = [
    { name: 'geocode_place', args: { query: 'Avalon Mall' } },
    { name: 'propose_plan', args: { stops: [{ ref: 'p1', required: true }] } },
  ];
  let i = 0;
  const model = {
    name: 'fake-gemini',
    async generate() {
      const call = steps[i];
      i += 1;
      return {
        modelContent: { role: 'model', parts: [{ functionCall: call }] },
        calls: [call],
        usage: { promptTokenCount: 100, candidatesTokenCount: 7 },
      };
    },
  };
  const maps = {
    async geocode() {
      return [{ id: 'm1', label: 'Avalon Mall', lat: 47.5605, lon: -52.7519 }];
    },
    async searchNearby() {
      return [];
    },
    async route() {
      return { distanceM: 3000, durationS: 360, legs: [{ distanceM: 3000, durationS: 360 }] };
    },
  };
  const events = [];
  const planner = createPlanner({
    model,
    tools: buildToolRegistry({ maps }),
    prompt,
    logEvent: (evt) => events.push(evt),
  });

  const res = await planner.run({
    userText: 'take me to Avalon Mall',
    origin: ORIGIN,
    clientNowIso: NOW_ISO,
    userId: 'user-123',
  });

  assert.equal(res.status, 'awaiting_confirmation');
  assert.equal(events.length, 1);
  assert.equal(events[0].userId, 'user-123');
  assert.equal(events[0].promptVersion, prompt.version);
  assert.equal(events[0].tokensIn, 200);
  assert.equal(events[0].tokensOut, 14);
});
