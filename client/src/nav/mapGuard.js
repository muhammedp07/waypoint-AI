// Map overlays (car and stop markers, route and trail lines, legend) draw only on a map that really
// loaded. When Google rejects the key or the script fails, the map library throws if markers or lines
// are added, so everything map-bound renders nothing and the side panel keeps working.

// Loading states reported by @vis.gl/react-google-maps (APILoadingStatus).
export const MAP_FAILED_STATUSES = new Set(['FAILED', 'AUTH_FAILURE']);

export function canDrawOnMap({ map, status, googleMaps, authFailed = false }) {
  return !authFailed && Boolean(map) && status === 'LOADED' && typeof googleMaps?.Polyline === 'function';
}

export function mapLoadFailed(status, authFailed = false) {
  return authFailed || MAP_FAILED_STATUSES.has(status);
}

/**
 * Google reports a rejected key (e.g. RefererNotAllowedMapError) only by calling the global
 * `gm_authFailure`; the script itself still "loads", so the loader status stays LOADED.
 * This keeps any existing handler and lets components subscribe.
 */
export function createAuthFailureWatch(target) {
  let failed = false;
  const listeners = new Set();
  if (target) {
    const previous = target.gm_authFailure;
    target.gm_authFailure = (...args) => {
      failed = true;
      listeners.forEach((fn) => fn());
      if (typeof previous === 'function') previous(...args);
    };
  }
  return {
    failed: () => failed,
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };
}
