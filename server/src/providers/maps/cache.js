const DEFAULT_TTL_MS = 10 * 60 * 1000;
const DEFAULT_MAX_ENTRIES = 200;

function makeCacheKey(method, args) {
  const normalized = args.slice();
  while (normalized.length > 0 && normalized[normalized.length - 1] === undefined) {
    normalized.pop();
  }
  return `${method}:${JSON.stringify(normalized)}`;
}

export function withMapsCache(
  provider,
  { ttlMs = DEFAULT_TTL_MS, maxEntries = DEFAULT_MAX_ENTRIES, now = () => Date.now() } = {}
) {
  const cache = new Map();

  function getCached(key) {
    const entry = cache.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= now()) {
      cache.delete(key);
      return undefined;
    }
    cache.delete(key);
    cache.set(key, entry);
    return entry.value;
  }

  function setCached(key, value) {
    if (cache.has(key)) {
      cache.delete(key);
    } else if (cache.size >= maxEntries) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey !== undefined) cache.delete(oldestKey);
    }
    cache.set(key, { value, expiresAt: now() + ttlMs });
  }

  function cachedCall(method) {
    return async (...args) => {
      const key = makeCacheKey(method, args);
      const hit = getCached(key);
      if (hit !== undefined) return hit;

      const result = await provider[method](...args);
      setCached(key, result);
      return result;
    };
  }

  return {
    ...provider,
    geocode: typeof provider.geocode === 'function' ? cachedCall('geocode') : provider.geocode,
    searchNearby: typeof provider.searchNearby === 'function' ? cachedCall('searchNearby') : provider.searchNearby,
    route: (...args) => provider.route(...args),
  };
}
