import test from 'node:test';
import assert from 'node:assert/strict';

import {
  addsUngroundedName,
  extractGenericTerm,
  isGenericQuery,
  needsClarification,
} from '../src/planning/ambiguity.js';

test('isGenericQuery returns true for generic queries with modifiers and casing', () => {
  assert.equal(isGenericQuery('the Mall'), true);
  assert.equal(isGenericQuery('nearest gas station'), true);
  assert.equal(isGenericQuery('closest pharmacy'), true);
  assert.equal(isGenericQuery('my bank'), true);
});

test('isGenericQuery returns false for specific named places', () => {
  assert.equal(isGenericQuery('Avalon Mall'), false);
  assert.equal(isGenericQuery('Memorial University'), false);
});

test('needsClarification requires both generic query and at least 2 results', () => {
  assert.equal(needsClarification({ query: 'the Mall', results: [{}, {}] }), true);
  assert.equal(needsClarification({ query: 'the Mall', results: [{}] }), false);
  assert.equal(needsClarification({ query: 'Avalon Mall', results: [{}, {}] }), false);
});

test('addsUngroundedName flags place names not mentioned by user or origin', () => {
  assert.equal(
    addsUngroundedName({
      query: 'Avalon Mall',
      userText: 'take me to the mall',
      originLabel: "Downtown St. John's",
    }),
    true
  );
  assert.equal(
    addsUngroundedName({
      query: 'Avalon Mall',
      userText: 'take me to avalon mall',
      originLabel: "Downtown St. John's",
    }),
    false
  );
});

test('extractGenericTerm returns longest matching generic term', () => {
  assert.equal(extractGenericTerm('take me to the mall and stop for gas'), 'mall');
  assert.equal(extractGenericTerm('find the nearest gas station'), 'gas station');
  assert.equal(extractGenericTerm('drive to Avalon Mall'), 'mall'); // extractGenericTerm only picks the word for the question; whether to ask is decided by needsClarification/addsUngroundedName.
});
