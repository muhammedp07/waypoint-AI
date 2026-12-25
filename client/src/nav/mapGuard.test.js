import test from 'node:test';
import assert from 'node:assert/strict';
import { canDrawOnMap, createAuthFailureWatch, mapLoadFailed } from './mapGuard.js';

const loadedMaps = { Polyline: function Polyline() {} };

test('canDrawOnMap: only with a map instance, a loaded API and google.maps present', () => {
  assert.equal(canDrawOnMap({ map: {}, status: 'LOADED', googleMaps: loadedMaps }), true);
  // Key rejected (RefererNotAllowedMapError) or script failed: nothing is drawn.
  assert.equal(canDrawOnMap({ map: {}, status: 'AUTH_FAILURE', googleMaps: loadedMaps }), false);
  assert.equal(canDrawOnMap({ map: {}, status: 'FAILED', googleMaps: undefined }), false);
  assert.equal(canDrawOnMap({ map: null, status: 'LOADED', googleMaps: loadedMaps }), false);
  assert.equal(canDrawOnMap({ map: {}, status: 'LOADING', googleMaps: loadedMaps }), false);
  assert.equal(canDrawOnMap({ map: {}, status: 'LOADED', googleMaps: undefined }), false);
  assert.equal(canDrawOnMap({ map: {}, status: 'LOADED', googleMaps: {} }), false);
});

test('mapLoadFailed: auth failure and load failure only', () => {
  assert.equal(mapLoadFailed('AUTH_FAILURE'), true);
  assert.equal(mapLoadFailed('FAILED'), true);
  assert.equal(mapLoadFailed('LOADING'), false);
  assert.equal(mapLoadFailed('LOADED'), false);
});

test('canDrawOnMap: a rejected key blocks drawing even though the script loaded', () => {
  assert.equal(canDrawOnMap({ map: {}, status: 'LOADED', googleMaps: loadedMaps, authFailed: true }), false);
  assert.equal(mapLoadFailed('LOADED', true), true);
});

test('createAuthFailureWatch: gm_authFailure flips the flag, notifies, keeps an earlier handler', () => {
  const calls = [];
  const fakeWindow = { gm_authFailure: () => calls.push('previous') };
  const watch = createAuthFailureWatch(fakeWindow);
  const unsubscribe = watch.subscribe(() => calls.push('listener'));
  assert.equal(watch.failed(), false);
  fakeWindow.gm_authFailure();
  assert.equal(watch.failed(), true);
  assert.deepEqual(calls, ['listener', 'previous']);
  unsubscribe();
  fakeWindow.gm_authFailure();
  assert.deepEqual(calls, ['listener', 'previous', 'previous']);
  // No window (tests, SSR): never failed, no throw.
  assert.equal(createAuthFailureWatch(undefined).failed(), false);
});
