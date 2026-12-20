import test from 'node:test';
import assert from 'node:assert/strict';
import { planToWaypoints } from './plan.js';

test('planToWaypoints converts a 2-stop plan into 3 ordered waypoints preserving labels', () => {
  const origin = { lat: 47.5615, lon: -52.7126, label: 'Downtown' };
  const plan = {
    stops: [
      { ref: 'p2', lat: 47.57, lon: -52.73, label: 'Esso Station', category: 'gas_station' },
      { ref: 'p1', lat: 47.558, lon: -52.752, label: 'Avalon Mall', category: null },
    ],
  };

  const waypoints = planToWaypoints(plan, origin);
  assert.equal(waypoints.length, 3);
  assert.deepEqual(waypoints, [
    { lat: 47.5615, lon: -52.7126, label: 'Downtown' },
    { lat: 47.57, lon: -52.73, label: 'Esso Station' },
    { lat: 47.558, lon: -52.752, label: 'Avalon Mall' },
  ]);
});
