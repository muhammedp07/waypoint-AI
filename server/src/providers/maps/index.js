// The rest of the app imports ONLY this file. Swapping providers = setting MAPS_PROVIDER.
import { config } from '../../config.js';
import * as google from './google.js';
import * as ors from './ors.js';
import { withMapsCache } from './cache.js';

export const maps = withMapsCache(config.MAPS_PROVIDER === 'ors' ? ors : google);
