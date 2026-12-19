import test from 'node:test';
import assert from 'node:assert/strict';

// config.js validates env at import time, so set dummies BEFORE importing the app.
process.env.DATABASE_URL ??= 'postgres://x:x@localhost:5432/x';
process.env.ORS_API_KEY ??= 'test-key';
const { createApp } = await import('../src/app.js');
const { ProviderError } = await import('../src/errors.js');

async function withServer(mapsProvider, fn) {
  const server = createApp({ mapsProvider }).listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await fn(base);
  } finally {
    server.closeAllConnections?.();
    server.close();
  }
}
const post = (base, path, body) =>
  fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

const fakeMaps = {
  geocode: async () => [{ id: 'x', label: 'Avalon Mall, St. John\'s', lat: 47.55, lon: -52.74, confidence: 1, source: 'fake' }],
  route: async () => ({ distanceM: 1000, durationS: 120, geometry: [[47.5, -52.7], [47.6, -52.8]], provider: 'fake', trafficAware: false }),
};

test('health returns ok', async () => {
  await withServer(fakeMaps, async (base) => {
    const res = await fetch(base + '/api/health');
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { status: 'ok' });
  });
});

test('geocode rejects too-short text', async () => {
  await withServer(fakeMaps, async (base) => {
    const res = await post(base, '/api/geocode', { text: 'a' });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error.code, 'VALIDATION');
  });
});

test('geocode returns provider places', async () => {
  await withServer(fakeMaps, async (base) => {
    const res = await post(base, '/api/geocode', { text: 'Avalon Mall' });
    const body = await res.json();
    assert.equal(res.status, 200);
    assert.equal(body.places[0].lat, 47.55);
  });
});

test('route rejects a single waypoint', async () => {
  await withServer(fakeMaps, async (base) => {
    const res = await post(base, '/api/route', { waypoints: [{ lat: 47.5, lon: -52.7 }] });
    assert.equal(res.status, 400);
  });
});

test('provider outage becomes a clear 503, not a crash', async () => {
  const down = {
    ...fakeMaps,
    route: async () => { throw new ProviderError('Maps provider is unreachable or timed out.', { status: 503, code: 'PROVIDER_UNAVAILABLE' }); },
  };
  await withServer(down, async (base) => {
    const res = await post(base, '/api/route', { waypoints: [{ lat: 47.5, lon: -52.7 }, { lat: 47.6, lon: -52.8 }] });
    assert.equal(res.status, 503);
    assert.equal((await res.json()).error.code, 'PROVIDER_UNAVAILABLE');
  });
});
