import test from 'node:test';
import assert from 'node:assert/strict';

import { createGeminiAdapter, retryDelayMs } from '../src/ai/gemini.js';

const OK_BODY = {
  candidates: [
    {
      content: {
        role: 'model',
        parts: [{ functionCall: { name: 'geocode_place', args: { query: 'Avalon Mall' } } }],
      },
    },
  ],
  usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2 },
};

const jsonResponse = (status, body) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

// Replays scripted responses (or thrown errors) and records every request.
function stubFetch(script) {
  const requests = [];
  const fn = async (url, init) => {
    requests.push({ url, init });
    const next = script[requests.length - 1];
    if (!next) throw new Error('stubFetch ran out of responses');
    if (next instanceof Error) throw next;
    return next();
  };
  fn.requests = requests;
  return fn;
}

function makeAdapter(fetchImpl, extra = {}) {
  const sleeps = [];
  const adapter = createGeminiAdapter({
    apiKey: 'test-key',
    model: 'test-model',
    timeoutMs: 1000,
    fetchImpl,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    random: () => 0.5,
    ...extra,
  });
  return { adapter, sleeps };
}

const generateArgs = { system: 'sys', contents: [{ role: 'user', parts: [{ text: 'hi' }] }], tools: [{ name: 'geocode_place' }] };

test('retryDelayMs grows exponentially with bounded jitter', () => {
  assert.equal(retryDelayMs(0, () => 0), 300);
  assert.equal(retryDelayMs(1, () => 0), 600);
  assert.equal(retryDelayMs(1, () => 0.999), 799);
});

test('503 is retried with backoff and succeeds on the third attempt', async () => {
  const fetchImpl = stubFetch([
    () => jsonResponse(503, { error: 'overloaded' }),
    () => jsonResponse(503, { error: 'overloaded' }),
    () => jsonResponse(200, OK_BODY),
  ]);
  const { adapter, sleeps } = makeAdapter(fetchImpl);

  const res = await adapter.generate(generateArgs);

  assert.equal(fetchImpl.requests.length, 3);
  assert.deepEqual(sleeps, [400, 700]);
  assert.deepEqual(res.calls, [{ name: 'geocode_place', args: { query: 'Avalon Mall' } }]);
  // Every attempt gets its own timeout signal, as before retries existed.
  for (const r of fetchImpl.requests) assert.ok(r.init.signal instanceof AbortSignal);
});

test('503 on every attempt stops after 2 retries with AI_UNAVAILABLE', async () => {
  const fetchImpl = stubFetch([
    () => jsonResponse(503, {}),
    () => jsonResponse(503, {}),
    () => jsonResponse(503, {}),
    () => jsonResponse(200, OK_BODY),
  ]);
  const { adapter, sleeps } = makeAdapter(fetchImpl);

  await assert.rejects(adapter.generate(generateArgs), { name: 'AiError', code: 'AI_UNAVAILABLE' });
  assert.equal(fetchImpl.requests.length, 3);
  assert.equal(sleeps.length, 2);
});

test('429 is not retried', async () => {
  const fetchImpl = stubFetch([() => jsonResponse(429, {}), () => jsonResponse(200, OK_BODY)]);
  const { adapter, sleeps } = makeAdapter(fetchImpl);

  await assert.rejects(adapter.generate(generateArgs), { code: 'AI_RATE_LIMITED' });
  assert.equal(fetchImpl.requests.length, 1);
  assert.deepEqual(sleeps, []);
});

test('other 4xx is not retried', async () => {
  const fetchImpl = stubFetch([() => jsonResponse(400, {}), () => jsonResponse(200, OK_BODY)]);
  const { adapter, sleeps } = makeAdapter(fetchImpl);

  await assert.rejects(adapter.generate(generateArgs), { code: 'AI_ERROR' });
  assert.equal(fetchImpl.requests.length, 1);
  assert.deepEqual(sleeps, []);
});

test('timeout keeps its behaviour: AI_TIMEOUT and no retry', async () => {
  const timeout = new DOMException('The operation timed out.', 'TimeoutError');
  const fetchImpl = stubFetch([timeout, () => jsonResponse(200, OK_BODY)]);
  const { adapter, sleeps } = makeAdapter(fetchImpl);

  await assert.rejects(adapter.generate(generateArgs), { code: 'AI_TIMEOUT' });
  assert.equal(fetchImpl.requests.length, 1);
  assert.deepEqual(sleeps, []);
});

test('a timeout during a retry ends the call with AI_TIMEOUT', async () => {
  const timeout = new DOMException('The operation timed out.', 'TimeoutError');
  const fetchImpl = stubFetch([() => jsonResponse(503, {}), timeout, () => jsonResponse(200, OK_BODY)]);
  const { adapter } = makeAdapter(fetchImpl);

  await assert.rejects(adapter.generate(generateArgs), { code: 'AI_TIMEOUT' });
  assert.equal(fetchImpl.requests.length, 2);
});

test('network failure is reported as AI_UNREACHABLE and not retried', async () => {
  const fetchImpl = stubFetch([new TypeError('fetch failed'), () => jsonResponse(200, OK_BODY)]);
  const { adapter } = makeAdapter(fetchImpl);

  await assert.rejects(adapter.generate(generateArgs), { code: 'AI_UNREACHABLE' });
  assert.equal(fetchImpl.requests.length, 1);
});

test('beforeAttempt runs before every attempt, retries included', async () => {
  const order = [];
  const fetchImpl = stubFetch([
    () => {
      order.push('fetch');
      return jsonResponse(503, {});
    },
    () => {
      order.push('fetch');
      return jsonResponse(200, OK_BODY);
    },
  ]);
  const { adapter } = makeAdapter(fetchImpl, {
    beforeAttempt: async () => {
      order.push('before');
    },
  });

  await adapter.generate(generateArgs);
  assert.deepEqual(order, ['before', 'fetch', 'before', 'fetch']);
});
