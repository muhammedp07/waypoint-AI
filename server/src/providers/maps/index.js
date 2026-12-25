// The rest of the app imports ONLY this file. Swapping providers = setting MAPS_PROVIDER.
import { config } from '../../config.js';
import * as google from './google.js';
import * as ors from './ors.js';
import { withMapsCache } from './cache.js';
import { withDemoInjection } from './demoInjection.js';
import { createFixtureMaps } from '../../../evals/fixtures.js';

// Read directly (config.js has already loaded .env via the import above).
export const demoInjection = process.env.DEMO_INJECTION === 'true';
// MAPS_PROVIDER=fake is test-only: deterministic St. John's fixtures, no network.
function createBase() {
  if (config.MAPS_PROVIDER === 'fake') {
    console.log('[fake] maps provider in use');
    return createFixtureMaps();
  }
  return withMapsCache(config.MAPS_PROVIDER === 'ors' ? ors : google);
}
const base = createBase();

if (demoInjection) {
  console.log('[demo] simulated injection enabled');
}

export const maps = demoInjection ? withDemoInjection(base) : base;
