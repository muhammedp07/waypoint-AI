import test from 'node:test';
import assert from 'node:assert/strict';
import { alternativeOptionLabel, placeTypeLabel, planToWaypoints } from './plan.js';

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

test('alternativeOptionLabel shows detour, accessible parking and hours at arrival', () => {
  assert.equal(
    alternativeOptionLabel({ label: 'Kenmount Cafe', detourKm: 1.2, accessibleParking: 'verified', openAtArrival: 'open' }),
    'Kenmount Cafe · +1.2 km detour · ♿ verified · open at arrival'
  );
  assert.equal(
    alternativeOptionLabel({ label: 'Night Owl', accessibleParking: 'not_verified', openAtArrival: 'closed' }),
    'Night Owl · ♿ unknown · closed at arrival'
  );
  // Older plan shape without checks.
  assert.equal(alternativeOptionLabel({ label: 'Esso', openNow: true }), 'Esso · open now');
});

test('placeTypeLabel humanizes provider types and ignores anything else', () => {
  assert.equal(placeTypeLabel('coffee_shop'), 'Coffee shop');
  assert.equal(placeTypeLabel('fast_food_restaurant'), 'Fast food restaurant');
  assert.equal(placeTypeLabel('<b>x</b>'), '');
  assert.equal(placeTypeLabel(null), '');
});
