import test from 'node:test';
import assert from 'node:assert/strict';
import {
  bearingDeg,
  createOffRouteDetector,
  densify,
  distanceToRouteM,
  haversineM,
  offsetM,
  pointToSegmentM,
  remainingM,
  routeLengthM,
} from './geo.js';

test('haversineM: 1 degree latitude is ~111.2 km (±0.5%)', () => {
  const dist = haversineM({ lat: 47, lon: -52 }, { lat: 48, lon: -52 });
  const expected = 111200;
  const tolerance = expected * 0.005;
  assert.ok(
    Math.abs(dist - expected) <= tolerance,
    `Expected ${dist} to be within ±${tolerance} m of ${expected} m`
  );
});

test('pointToSegmentM and distanceToRouteM: point on the line is < 1 m', () => {
  const a = { lat: 47.56, lon: -52.71 };
  const b = { lat: 47.565, lon: -52.705 };
  const mid = { lat: (a.lat + b.lat) / 2, lon: (a.lon + b.lon) / 2 };

  const segRes = pointToSegmentM(mid, a, b);
  assert.ok(segRes.distanceM < 1, `Expected < 1 m, got ${segRes.distanceM}`);
  assert.ok(Math.abs(segRes.t - 0.5) < 0.01, `Expected t ≈ 0.5, got ${segRes.t}`);

  const routeRes = distanceToRouteM(mid, [
    [a.lat, a.lon],
    [b.lat, b.lon],
  ]);
  assert.ok(routeRes.distanceM < 1, `Expected < 1 m, got ${routeRes.distanceM}`);
  assert.equal(routeRes.segmentIndex, 0);
});

test('pointToSegmentM: point ~100 m perpendicular is 95-105 m', () => {
  const a = { lat: 47.56, lon: -52.72 };
  const b = { lat: 47.56, lon: -52.70 }; // east-west segment
  const mid = { lat: 47.56, lon: -52.71 };
  const off = offsetM(mid, 0, 100); // 100 m due north

  const res = pointToSegmentM(off, a, b);
  assert.ok(
    res.distanceM >= 95 && res.distanceM <= 105,
    `Expected 95-105 m, got ${res.distanceM}`
  );
});

test('createOffRouteDetector: 2 far fixes not off-route, 3rd off-route, near fix resets streak', () => {
  const detector = createOffRouteDetector({ thresholdM: 50, consecutive: 3 });

  const r1 = detector.update(80);
  assert.equal(r1.offRoute, false);
  assert.equal(r1.streak, 1);

  const r2 = detector.update(120);
  assert.equal(r2.offRoute, false);
  assert.equal(r2.streak, 2);

  const r3 = detector.update(60);
  assert.equal(r3.offRoute, true);
  assert.equal(r3.streak, 3);

  const rNear = detector.update(20);
  assert.equal(rNear.offRoute, false);
  assert.equal(rNear.streak, 0);

  const rAfter = detector.update(100);
  assert.equal(rAfter.offRoute, false);
  assert.equal(rAfter.streak, 1);

  detector.reset();
  const rReset = detector.update(10);
  assert.equal(rReset.streak, 0);
  assert.equal(rReset.offRoute, false);
});

test('densify: spacing is within ±5 m of stepM', () => {
  const start = { lat: 47.56, lon: -52.71 };
  const bend = offsetM(start, 90, 260);
  const end = offsetM(bend, 0, 250);
  const geometry = [
    [start.lat, start.lon],
    [bend.lat, bend.lon],
    [end.lat, end.lon],
  ];

  const stepM = 25;
  const pts = densify(geometry, stepM);
  assert.ok(pts.length > 5, 'Expected multiple densified points');

  for (let i = 0; i < pts.length - 1; i++) {
    const spacing = haversineM(pts[i], pts[i + 1]);
    assert.ok(
      Math.abs(spacing - stepM) <= 5,
      `Segment ${i} spacing ${spacing.toFixed(2)} m outside ${stepM}±5 m`
    );
  }
});

test('remainingM decreases as t increases', () => {
  const start = { lat: 47.56, lon: -52.71 };
  const mid = offsetM(start, 90, 200);
  const end = offsetM(mid, 90, 300);
  const geometry = [
    [start.lat, start.lon],
    [mid.lat, mid.lon],
    [end.lat, end.lon],
  ];

  const total = routeLengthM(geometry);
  const r0 = remainingM(geometry, 0, 0);
  const rHalf = remainingM(geometry, 0, 0.5);
  const r1 = remainingM(geometry, 0, 1);
  const rEnd = remainingM(geometry, 1, 1);

  assert.ok(Math.abs(r0 - total) < 0.01);
  assert.ok(r0 > rHalf && rHalf > r1 && r1 > rEnd);
  assert.equal(rEnd, 0);
});

test('bearingDeg: compass bearing, and a right-angle push leaves an east-west route', () => {
  const a = { lat: 47.56, lon: -52.71 };
  assert.ok(Math.abs(bearingDeg(a, offsetM(a, 0, 500)) - 0) < 0.5 || Math.abs(bearingDeg(a, offsetM(a, 0, 500)) - 360) < 0.5);
  assert.ok(Math.abs(bearingDeg(a, offsetM(a, 90, 500)) - 90) < 0.5);
  assert.ok(Math.abs(bearingDeg(a, offsetM(a, 270, 500)) - 270) < 0.5);
  // Driving west: pushing 90 deg (east) stays on the line, pushing at travel + 90 does not.
  const b = offsetM(a, 270, 2000);
  const mid = offsetM(a, 270, 1000);
  const geometry = [[a.lat, a.lon], [b.lat, b.lon]];
  assert.ok(distanceToRouteM(offsetM(mid, 90, 150), geometry).distanceM < 5);
  const side = (bearingDeg(a, b) + 90) % 360;
  assert.ok(Math.abs(distanceToRouteM(offsetM(mid, side, 150), geometry).distanceM - 150) < 2);
});
