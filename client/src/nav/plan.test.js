import test from 'node:test';
import assert from 'node:assert/strict';
import { alternativeOptionLabel, arrivalLine, changeSummary, placeShortLabel, placeTypeLabel, planToWaypoints, tripRouteNames } from './plan.js';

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

test('placeShortLabel keeps name and street, full address for the tooltip', () => {
  assert.deepEqual(
    placeShortLabel({ label: "Irving Oil, 52 Kenmount Rd, St. John's, NL A1B 3P3, Canada", address: "52 Kenmount Rd, St. John's, NL A1B 3P3, Canada" }),
    { name: 'Irving Oil', street: '52 Kenmount Rd', title: "Irving Oil, 52 Kenmount Rd, St. John's, NL A1B 3P3, Canada" }
  );
  assert.deepEqual(placeShortLabel({ label: 'Avalon Mall', address: '48 Kenmount Rd' }), { name: 'Avalon Mall', street: '48 Kenmount Rd', title: 'Avalon Mall, 48 Kenmount Rd' });
  assert.deepEqual(placeShortLabel({ label: 'My location' }), { name: 'My location', street: '', title: 'My location' });
});

test('tripRouteNames lists every stop by name only', () => {
  assert.equal(
    tripRouteNames([{ label: 'My location' }, { label: 'Kenmount Gas, 35 Kenmount Rd' }, { label: "Avalon Mall, 48 Kenmount Rd, St. John's" }]),
    'My location → Kenmount Gas → Avalon Mall'
  );
  assert.equal(tripRouteNames(undefined), '');
});

test('arrivalLine: one line with deadline slack, lateness, or total time', () => {
  const fmt = (iso) => iso.slice(11, 16);
  assert.equal(
    arrivalLine({ arrivalAt: '2026-12-19T19:41:00.000Z', slackMin: 19, totalMin: 11 }, fmt),
    'Arrives 19:41 · 19 min before 20:00 deadline'
  );
  assert.equal(arrivalLine({ arrivalAt: '2026-12-19T20:05:00.000Z', slackMin: -5 }, fmt), 'Arrives 20:05 · 5 min after 20:00 deadline');
  assert.equal(arrivalLine({ arrivalAt: '2026-12-19T19:41:00.000Z', slackMin: null, totalMin: 11 }, fmt), 'Arrives 19:41 · 11 min total');
  assert.equal(arrivalLine(null, fmt), '');
});

test('changeSummary: added stop, ETA before and after, deadline slack or lateness', () => {
  const fmt = (iso) => iso.slice(11, 16);
  const diff = {
    added: [{ label: 'Elizabeth Ave Pharmacy, 50 Elizabeth Ave', afterLabel: 'Kenmount Gas, 35 Kenmount Rd' }],
    removed: [],
    etaBefore: '2026-12-19T19:41:00.000Z',
    etaAfter: '2026-12-19T19:49:00.000Z',
    deadline: '2026-12-19T20:00:00.000Z',
    feasible: true,
    slackMin: 11,
  };
  assert.deepEqual(changeSummary(diff, fmt), {
    text: 'Added: Elizabeth Ave Pharmacy after Kenmount Gas · ETA 19:41 → 19:49 · still 11 min before 20:00',
    late: false,
  });
  assert.deepEqual(changeSummary({ ...diff, feasible: false, slackMin: -4.4 }, fmt), {
    text: 'Added: Elizabeth Ave Pharmacy after Kenmount Gas · ETA 19:41 → 19:49 · 4 min after 20:00 deadline',
    late: true,
  });
  assert.equal(
    changeSummary({ added: [], removed: [{ label: 'Kenmount Gas' }], etaBefore: null, etaAfter: '2026-12-19T19:30:00.000Z', deadline: null, feasible: true, slackMin: null }, fmt).text,
    'Removed: Kenmount Gas · ETA 19:30'
  );
  assert.deepEqual(changeSummary(null, fmt), { text: '', late: false });
});

test('planToWaypoints keeps a stop address for the legs tooltip', () => {
  const wps = planToWaypoints({ stops: [{ lat: 1, lon: 2, label: 'Second Cup Café', address: '1 Main St' }] }, { lat: 0, lon: 0, label: 'Start' });
  assert.deepEqual(wps[1], { lat: 1, lon: 2, label: 'Second Cup Café', address: '1 Main St' });
});
