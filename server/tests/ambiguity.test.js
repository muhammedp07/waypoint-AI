import test from 'node:test';
import assert from 'node:assert/strict';

import { isGenericQuery, needsClarification } from '../src/planning/ambiguity.js';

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
