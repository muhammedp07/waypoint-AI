// Deadlines in the user's words are parsed in code (planning/timeParse.js); the model's value is a fallback.
import test from 'node:test';
import assert from 'node:assert/strict';

import { buildToolRegistry } from '../src/ai/tools.js';
import * as prompt from '../src/ai/prompts/planner.v3.js';
import { createPlanner } from '../src/ai/planner.js';
import { changesDeadline, formatLocalTime12, parseDeadlineText } from '../src/planning/timeParse.js';

const ORIGIN = { lat: 47.5615, lon: -52.7126, label: "Downtown St. John's" };
const NOW_ISO = '2026-12-19T16:00:00-03:30'; // 4:00 PM local
const EVENING_ISO = '2026-12-19T21:32:00-03:30'; // 9:32 PM local

// ---------- parser ----------

test('parseDeadlineText: relative times count from clientNowIso', () => {
  const r = parseDeadlineText('arrive at Avalon Mall in 20 minutes', EVENING_ISO);
  assert.equal(r.kind, 'relative');
  assert.equal(r.minutes, 20);
  assert.equal(r.localTime, '21:52');
  assert.equal(r.phrase, 'in 20 min');
  assert.equal(r.label, '20 min deadline (9:52 PM)');
  assert.equal(r.deadline.toISOString(), new Date('2026-12-19T21:52:00-03:30').toISOString());

  for (const [text, minutes] of [
    ['get there in 45 mins', 45],
    ['within 30 minutes please', 30],
    ['in 1 hour', 60],
    ['in 2 hrs', 120],
    ['within 1.5 hours', 90],
    ['in 10 min', 10],
  ]) {
    assert.equal(parseDeadlineText(text, NOW_ISO)?.minutes, minutes, text);
  }
});

test('parseDeadlineText: relative time keeps whole minutes and ignores out-of-range values', () => {
  const r = parseDeadlineText('in 20 minutes', '2026-12-19T16:00:40-03:30');
  assert.equal(r.localTime, '16:20');
  assert.equal(r.deadline.toISOString(), new Date('2026-12-19T16:20:00-03:30').toISOString());
  assert.equal(parseDeadlineText('in 0 minutes', NOW_ISO), null);
  assert.equal(parseDeadlineText('in 30 hours', NOW_ISO), null); // 1800 min > 1440
  assert.equal(parseDeadlineText('within 2 km of the route', NOW_ISO), null);
});

test('parseDeadlineText: clock times with am/pm, 24-hour, and the next 4:30 when am/pm is missing', () => {
  const cases = [
    ['make sure I arrive before 4:30 pm', '16:30', 'by 4:30 PM'],
    ['by 5pm', '17:00', 'by 5:00 PM'],
    ['by 9 a.m.', '09:00', 'by 9:00 AM'],
    ['by 12 am', '00:00', 'by 12:00 AM'],
    ['by 12:15 pm', '12:15', 'by 12:15 PM'],
    ['by 17:45', '17:45', 'by 5:45 PM'],
    ['by 04:30', '04:30', 'by 4:30 AM'], // a leading zero is read as written
    ['arrive before 4:30', '16:30', 'by 4:30 PM'], // 4:00 PM now: the next 4:30 is 16:30
    ['until 6:15', '18:15', 'by 6:15 PM'],
  ];
  for (const [text, localTime, phrase] of cases) {
    const r = parseDeadlineText(text, NOW_ISO);
    assert.equal(r?.kind, 'clock', text);
    assert.equal(r.localTime, localTime, text);
    assert.equal(r.phrase, phrase, text);
  }
  // Morning: "before 11:30" is 11:30 AM, not 23:30.
  assert.equal(parseDeadlineText('before 11:30', '2026-12-19T09:00:00-03:30').localTime, '11:30');
});

test('parseDeadlineText: no time expression, or a bare hour, gives no deadline', () => {
  for (const text of [
    'take me to Avalon Mall',
    'stop for gas and coffee',
    'by 5', // too vague without minutes or am/pm
    'the 2 km detour is fine',
    'keep my deadline',
    'add a pharmacy, I have 3 kids',
  ]) {
    assert.equal(parseDeadlineText(text, NOW_ISO), null, text);
  }
  assert.equal(parseDeadlineText('in 20 minutes', null), null);
});

test('parseDeadlineText: the earliest expression wins', () => {
  assert.equal(parseDeadlineText('in 20 minutes, or by 5 pm at the latest', NOW_ISO).kind, 'relative');
  assert.equal(parseDeadlineText('by 5 pm, ideally in 20 minutes', NOW_ISO).kind, 'clock');
});

test('formatLocalTime12 and changesDeadline (moved here from modify.js)', () => {
  assert.equal(formatLocalTime12('21:52'), '9:52 PM');
  assert.equal(formatLocalTime12('00:05'), '12:05 AM');
  assert.equal(formatLocalTime12('12:00'), '12:00 PM');
  assert.equal(changesDeadline('arrive in 20 minutes'), true);
  assert.equal(changesDeadline('keep my deadline'), false);
});

// ---------- planner ----------

// One destination, a 48.7 min drive (2922 s).
function mallMaps({ durationS = 2922 } = {}) {
  return {
    async geocode() {
      return [{ id: 'm1', label: 'Avalon Mall', address: '48 Kenmount Rd', lat: 47.558, lon: -52.752 }];
    },
    async searchNearby() {
      return [];
    },
    async route() {
      return { distanceM: 30000, durationS, legs: [{ distanceM: 30000, durationS }] };
    },
  };
}

function scriptedModel(steps) {
  let i = 0;
  return {
    name: 'fake-gemini',
    async generate() {
      const next = steps[i];
      i += 1;
      if (!next) throw new Error(`scripted model ran out at step ${i - 1}`);
      return {
        modelContent: { role: 'model', parts: [{ functionCall: { name: next.name, args: next.args ?? {} } }] },
        calls: [next],
        usage: { totalTokenCount: 10 },
      };
    },
  };
}

async function planFor(userText, proposeArgs, { maps = mallMaps(), clientNowIso = EVENING_ISO } = {}) {
  const model = scriptedModel([
    { name: 'geocode_place', args: { query: 'Avalon Mall' } },
    { name: 'propose_plan', args: { stops: [{ ref: 'p1', required: true }], ...proposeArgs } },
  ]);
  const planner = createPlanner({ model, tools: buildToolRegistry({ maps }), prompt, maxSteps: 8 });
  return planner.run({ userText, origin: ORIGIN, clientNowIso });
}

const deadlineRow = (res) => res.trace.find((r) => r.kind === 'deterministic' && r.name === 'deadline');

test('"arrive at Avalon Mall in 20 minutes" with a 48.7 min plan is infeasible, even when the model sends no deadline', async () => {
  const res = await planFor('arrive at Avalon Mall in 20 minutes', {});
  assert.equal(res.status, 'awaiting_confirmation');
  const f = res.plan.feasibility;
  assert.equal(f.totalMin, 48.7);
  assert.equal(f.feasible, false);
  assert.equal(f.slackMin, -28.7);
  assert.equal(f.reasons.length, 1);
  assert.match(f.reasons[0], /20 min deadline/);
  assert.equal(f.reasons[0], 'Misses the 20 min deadline (9:52 PM): arrives 28.7 min late (48.7 min total: 48.7 min drive + 0 min stops).');
  assert.equal(res.plan.deadlineLocalTime, '21:52');
  assert.ok(res.plan.alternatives.length >= 1, 'alternatives offered');
  assert.equal(deadlineRow(res).summary, 'deadline from user text: in 20 min -> 9:52 PM');
});

test('code is authoritative: the user text deadline overrides a different model deadline', async () => {
  const res = await planFor('arrive at Avalon Mall in 20 minutes', { deadlineLocalTime: '23:59' });
  assert.equal(res.plan.deadlineLocalTime, '21:52');
  assert.equal(res.plan.feasibility.feasible, false);
});

test('"before 4:30 pm" still works', async () => {
  const res = await planFor('take me to Avalon Mall before 4:30 pm', {}, {
    maps: mallMaps({ durationS: 600 }),
    clientNowIso: NOW_ISO,
  });
  assert.equal(res.plan.deadlineLocalTime, '16:30');
  assert.equal(res.plan.feasibility.feasible, true);
  assert.equal(res.plan.feasibility.slackMin, 20);
  assert.equal(deadlineRow(res).summary, 'deadline from user text: by 4:30 PM -> 4:30 PM');

  const late = await planFor('take me to Avalon Mall before 4:30 pm', {}, { clientNowIso: NOW_ISO });
  assert.equal(late.plan.feasibility.feasible, false);
  assert.match(late.plan.feasibility.reasons[0], /^Misses the 4:30 PM deadline/);
});

test('no time expression gives no deadline', async () => {
  const res = await planFor('take me to Avalon Mall', {});
  assert.equal(res.plan.deadlineLocalTime, undefined);
  assert.equal(res.plan.feasibility.feasible, true);
  assert.equal(res.plan.feasibility.slackMin, null);
  assert.equal(res.plan.alternatives.length, 0);
  assert.equal(deadlineRow(res), undefined);
});

test('deadlineInMinutes from the model is the fallback when the text has no time code can parse', async () => {
  const res = await planFor('get me to Avalon Mall in twenty minutes', { deadlineInMinutes: 20 });
  assert.equal(res.plan.deadlineLocalTime, '21:52');
  assert.equal(res.plan.feasibility.feasible, false);
  assert.match(res.plan.feasibility.reasons[0], /20 min deadline \(9:52 PM\)/);
  assert.equal(deadlineRow(res).summary, 'deadline from model: in 20 min -> 9:52 PM');
});

test('deadlineInMinutes outside 1-1440 is rejected by the schema', async () => {
  for (const bad of [0, 1441, 2.5]) {
    const model = scriptedModel([
      { name: 'geocode_place', args: { query: 'Avalon Mall' } },
      { name: 'propose_plan', args: { stops: [{ ref: 'p1', required: true }], deadlineInMinutes: bad } },
      { name: 'propose_plan', args: { stops: [{ ref: 'p1', required: true }] } },
    ]);
    const planner = createPlanner({ model, tools: buildToolRegistry({ maps: mallMaps() }), prompt, maxSteps: 8 });
    const res = await planner.run({ userText: 'take me to Avalon Mall', origin: ORIGIN, clientNowIso: EVENING_ISO });
    assert.equal(res.plan?.deadlineLocalTime, undefined, String(bad));
  }
});
