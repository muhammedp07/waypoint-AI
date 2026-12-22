// The rest of the app imports ONLY this file. Swapping providers = setting MAPS_PROVIDER.
import { config } from '../../config.js';
import * as google from './google.js';
import * as ors from './ors.js';
import { withMapsCache } from './cache.js';
import { withDemoInjection } from './demoInjection.js';

// Read directly (config.js has already loaded .env via the import above).
const demoInjection = process.env.DEMO_INJECTION === 'true';
const base = withMapsCache(config.MAPS_PROVIDER === 'ors' ? ors : google);

if (demoInjection) {
  console.log('[demo] simulated injection enabled');
}

export const maps = demoInjection ? withDemoInjection(base) : base;
