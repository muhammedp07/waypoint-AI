import test from 'node:test';
import assert from 'node:assert/strict';

process.env.DATABASE_URL ??= 'postgres://x:x@localhost:5432/x';
process.env.GOOGLE_MAPS_API_KEY ??= 'test-google-key';

const { route, searchNearby } = await import('../src/providers/maps/google.js');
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
      // Two legs: one per pair of waypoints.
      const result = await route([
        { lat: 47.56, lon: -52.71 },
        { lat: 47.57, lon: -52.72 },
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

const GOOD_ROUTE = {
  distanceMeters: 3000,
  duration: '300s',
  staticDuration: '280s',
  polyline: { encodedPolyline: SAMPLE_POLYLINE },
};
const TWO_POINTS = [
  { lat: 47.56, lon: -52.71 },
  { lat: 47.58, lon: -52.73 },
];

test('route: malformed legs or polyline are PROVIDER_MALFORMED, never a TypeError', async () => {
  const bad = [
    { legs: 'not-an-array' },
    { legs: undefined },
    { legs: [] }, // one leg expected for two waypoints
    { legs: [null] },
    { legs: [{ distanceMeters: 'far', duration: '300s' }] },
    { legs: [{ distanceMeters: 3000, duration: 'soon' }] },
    { legs: [{ distanceMeters: Number.NaN, duration: '300s' }] },
    { legs: [{ distanceMeters: 3000, duration: '300s' }], polyline: { encodedPolyline: 42 } },
    { legs: [{ distanceMeters: 3000, duration: '300s' }], distanceMeters: '3000' },
  ];
  for (const patch of bad) {
    await withStubbedFetch(
      async () => jsonResponse({ routes: [{ ...GOOD_ROUTE, ...patch }] }),
      async () => {
        await assert.rejects(
          () => route(TWO_POINTS),
          (err) => {
            assert.ok(err instanceof ProviderError, `${JSON.stringify(patch)}: ${err?.name} ${err?.message}`);
            assert.equal(err.code, 'PROVIDER_MALFORMED');
            return true;
          }
        );
      }
    );
  }
});

test('route: a leg with zero distance (omitted by proto3 JSON) is 0, not malformed', async () => {
  await withStubbedFetch(
    async () => jsonResponse({ routes: [{ ...GOOD_ROUTE, legs: [{ duration: '0s' }] }] }),
    async () => {
      const result = await route(TWO_POINTS);
      assert.deepEqual(result.legs, [{ distanceM: 0, durationS: 0 }]);
    }
  );
});

test('searchNearby requests opening hours and returns periods, offset and accessible parking (true/false/unknown)', async () => {
  let fieldMask;
  const periods = [{ open: { day: 1, hour: 8, minute: 0 }, close: { day: 1, hour: 18, minute: 0 } }];
  await withStubbedFetch(
    async (_url, init) => {
      fieldMask = init.headers['X-Goog-FieldMask'];
      return jsonResponse({
        places: [
          {
            id: 'a', displayName: { text: 'A' }, location: { latitude: 47.5, longitude: -52.7 },
            accessibilityOptions: { wheelchairAccessibleParking: true },
            regularOpeningHours: { periods }, utcOffsetMinutes: -210,
          },
          {
            id: 'b', displayName: { text: 'B' }, location: { latitude: 47.6, longitude: -52.8 },
            accessibilityOptions: { wheelchairAccessibleParking: false },
          },
          { id: 'c', displayName: { text: 'C' }, location: { latitude: 47.7, longitude: -52.9 } },
        ],
      });
    },
    async () => {
      const places = await searchNearby({ lat: 47.5, lon: -52.7 }, { includedTypes: ['cafe'] });
      assert.ok(fieldMask.includes('places.regularOpeningHours'));
      assert.ok(fieldMask.includes('places.utcOffsetMinutes'));
      assert.deepEqual(places.map((p) => p.wheelchairParking), [true, false, undefined]);
      assert.deepEqual(places[0].openingPeriods, periods);
      assert.equal(places[0].utcOffsetMinutes, -210);
      assert.equal(places[2].openingPeriods, null);
      assert.equal(places[2].utcOffsetMinutes, null);
    }
  );
});

test('searchNearby ranks by distance, asks for 20 results and returns primaryType and types', async () => {
  let fieldMask;
  let body;
  await withStubbedFetch(
    async (_url, init) => {
      fieldMask = init.headers['X-Goog-FieldMask'];
      body = JSON.parse(init.body);
      return jsonResponse({
        places: [
          {
            id: 'a', displayName: { text: "McDonald's" }, location: { latitude: 47.5, longitude: -52.7 },
            primaryType: 'fast_food_restaurant', types: ['fast_food_restaurant', 'cafe', 'restaurant'],
          },
          { id: 'b', displayName: { text: 'Bean' }, location: { latitude: 47.6, longitude: -52.8 } },
        ],
      });
    },
    async () => {
      const places = await searchNearby({ lat: 47.5, lon: -52.7 }, { includedTypes: ['coffee_shop', 'cafe'] });
      assert.ok(fieldMask.includes('places.primaryType'));
      assert.ok(fieldMask.includes('places.types'));
      assert.equal(body.rankPreference, 'DISTANCE');
      assert.equal(body.maxResultCount, 20);
      assert.deepEqual(body.includedTypes, ['coffee_shop', 'cafe']);
      assert.equal(places[0].primaryType, 'fast_food_restaurant');
      assert.deepEqual(places[0].types, ['fast_food_restaurant', 'cafe', 'restaurant']);
      assert.equal(places[1].primaryType, null);
      assert.deepEqual(places[1].types, []);
    }
  );
});
