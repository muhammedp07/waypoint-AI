import test from 'node:test';
import assert from 'node:assert/strict';

process.env.DATABASE_URL ??= 'postgres://x:x@localhost:5432/x';
process.env.GOOGLE_MAPS_API_KEY ??= 'test-google-key';

const { route } = await import('../src/providers/maps/google.js');
const { ProviderError } = await import('../src/errors.js');

const SAMPLE_POLYLINE = '_p~iF~ps|U_ulLnnqC_mqNvxq`@';
const EXPECTED_COORDS = [
  [38.5, -120.2],
  [40.7, -120.95],
  [43.252, -126.453],
];

async function withStubbedFetch(impl, fn) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = impl;
  try {
    await fn();
  } finally {
    globalThis.fetch = originalFetch;
  }
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

test('route parses durations and decodes polyline into [[lat, lon], ...]', async () => {
  await withStubbedFetch(
    async () =>
      jsonResponse({
        routes: [
          {
            distanceMeters: 12345.6,
            duration: '123s',
            staticDuration: '98.4s',
            polyline: { encodedPolyline: SAMPLE_POLYLINE },
            legs: [
              { distanceMeters: 5000.2, duration: '50s' },
              { distanceMeters: 7345.4, duration: '73s' },
            ],
          },
        ],
      }),
    async () => {
      const result = await route([
        { lat: 47.56, lon: -52.71 },
        { lat: 47.58, lon: -52.74 },
      ]);
      assert.equal(result.distanceM, 12346);
      assert.equal(result.durationS, 123);
      assert.equal(result.staticDurationS, 98);
      assert.equal(result.provider, 'google');
      assert.equal(result.trafficAware, true);
      assert.deepEqual(result.legs, [
        { distanceM: 5000, durationS: 50 },
        { distanceM: 7345, durationS: 73 },
      ]);
      assert.deepEqual(result.geometry, EXPECTED_COORDS);
    }
  );
});

test('route builds intermediates correctly for 3 waypoints', async () => {
  let capturedUrl;
  let capturedOptions;

  await withStubbedFetch(
    async (url, options) => {
      capturedUrl = url;
      capturedOptions = options;
      return jsonResponse({
        routes: [
          {
            distanceMeters: 3000,
            duration: '300s',
            staticDuration: '280s',
            polyline: { encodedPolyline: SAMPLE_POLYLINE },
            legs: [
              { distanceMeters: 1000, duration: '100s' },
              { distanceMeters: 2000, duration: '200s' },
            ],
          },
        ],
      });
    },
    async () => {
      const waypoints = [
        { lat: 47.56, lon: -52.71 },
        { lat: 47.57, lon: -52.72 },
        { lat: 47.58, lon: -52.73 },
      ];
      await route(waypoints);

      assert.equal(capturedUrl, 'https://routes.googleapis.com/directions/v2:computeRoutes');
      assert.equal(capturedOptions.method, 'POST');
      assert.equal(capturedOptions.headers['X-Goog-Api-Key'], process.env.GOOGLE_MAPS_API_KEY);
      assert.equal(
        capturedOptions.headers['X-Goog-FieldMask'],
        'routes.duration,routes.staticDuration,routes.distanceMeters,routes.polyline.encodedPolyline,routes.legs.duration,routes.legs.distanceMeters'
      );

      const body = JSON.parse(capturedOptions.body);
      assert.equal(body.travelMode, 'DRIVE');
      assert.equal(body.routingPreference, 'TRAFFIC_AWARE');
      assert.deepEqual(body.origin, { location: { latLng: { latitude: 47.56, longitude: -52.71 } } });
      assert.deepEqual(body.intermediates, [{ location: { latLng: { latitude: 47.57, longitude: -52.72 } } }]);
      assert.deepEqual(body.destination, { location: { latLng: { latitude: 47.58, longitude: -52.73 } } });
    }
  );
});

test('route maps HTTP 429 to PROVIDER_RATE_LIMITED', async () => {
  await withStubbedFetch(
    async () => new Response('rate limited', { status: 429 }),
    async () => {
      await assert.rejects(
        () =>
          route([
            { lat: 47.56, lon: -52.71 },
            { lat: 47.58, lon: -52.73 },
          ]),
        (err) => {
          assert.ok(err instanceof ProviderError);
          assert.equal(err.status, 429);
          assert.equal(err.code, 'PROVIDER_RATE_LIMITED');
          return true;
        }
      );
    }
  );
});

test('route throws PROVIDER_MALFORMED when required fields are missing', async () => {
  await withStubbedFetch(
    async () =>
      jsonResponse({
        routes: [
          {
            distanceMeters: 1000,
            duration: '100s',
            // missing staticDuration and polyline
          },
        ],
      }),
    async () => {
      await assert.rejects(
        () =>
          route([
            { lat: 47.56, lon: -52.71 },
            { lat: 47.58, lon: -52.73 },
          ]),
        (err) => {
          assert.ok(err instanceof ProviderError);
          assert.equal(err.code, 'PROVIDER_MALFORMED');
          return true;
        }
      );
    }
  );
});
