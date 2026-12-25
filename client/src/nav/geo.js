const EARTH_RADIUS_M = 6371000;

function toRad(deg) {
  return (deg * Math.PI) / 180;
}

function toDeg(rad) {
  return (rad * 180) / Math.PI;
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function tupleToPoint(pair) {
  return { lat: pair[0], lon: pair[1] };
}

export function haversineM(a, b) {
  const dLat = toRad(b.lat - a.lat);
  const dLon = toRad(b.lon - a.lon);
  const lat1 = toRad(a.lat);
  const lat2 = toRad(b.lat);

  const sinDLat = Math.sin(dLat / 2);
  const sinDLon = Math.sin(dLon / 2);
  const h =
    sinDLat * sinDLat +
    Math.cos(lat1) * Math.cos(lat2) * sinDLon * sinDLon;

  return 2 * EARTH_RADIUS_M * Math.atan2(Math.sqrt(h), Math.sqrt(Math.max(0, 1 - h)));
}

export function pointToSegmentM(p, a, b) {
  const cosLat = Math.cos(toRad(p.lat));
  const ax = toRad(a.lon - p.lon) * EARTH_RADIUS_M * cosLat;
  const ay = toRad(a.lat - p.lat) * EARTH_RADIUS_M;
  const bx = toRad(b.lon - p.lon) * EARTH_RADIUS_M * cosLat;
  const by = toRad(b.lat - p.lat) * EARTH_RADIUS_M;

  const abx = bx - ax;
  const aby = by - ay;
  const abLenSq = abx * abx + aby * aby;

  if (abLenSq === 0) {
    return { distanceM: Math.hypot(ax, ay), t: 0 };
  }

  const t = clamp((-ax * abx - ay * aby) / abLenSq, 0, 1);
  const cx = ax + t * abx;
  const cy = ay + t * aby;

  return { distanceM: Math.hypot(cx, cy), t };
}

export function distanceToRouteM(p, geometry) {
  if (!Array.isArray(geometry) || geometry.length === 0) {
    return { distanceM: Infinity, segmentIndex: 0, t: 0 };
  }
  if (geometry.length === 1) {
    return {
      distanceM: haversineM(p, tupleToPoint(geometry[0])),
      segmentIndex: 0,
      t: 0,
    };
  }

  let bestDistanceM = Infinity;
  let bestSegmentIndex = 0;
  let bestT = 0;

  for (let i = 0; i < geometry.length - 1; i++) {
    const { distanceM, t } = pointToSegmentM(
      p,
      tupleToPoint(geometry[i]),
      tupleToPoint(geometry[i + 1])
    );
    if (distanceM < bestDistanceM) {
      bestDistanceM = distanceM;
      bestSegmentIndex = i;
      bestT = t;
    }
  }

  return { distanceM: bestDistanceM, segmentIndex: bestSegmentIndex, t: bestT };
}

export function remainingM(geometry, segmentIndex, t) {
  if (!Array.isArray(geometry) || geometry.length < 2) {
    return 0;
  }
  if (segmentIndex >= geometry.length - 1) {
    return 0;
  }

  const idx = Math.max(0, segmentIndex);
  const clampedT = clamp(t, 0, 1);
  const segLen = haversineM(tupleToPoint(geometry[idx]), tupleToPoint(geometry[idx + 1]));
  let total = (1 - clampedT) * segLen;

  for (let i = idx + 1; i < geometry.length - 1; i++) {
    total += haversineM(tupleToPoint(geometry[i]), tupleToPoint(geometry[i + 1]));
  }

  return total;
}

export function routeLengthM(geometry) {
  if (!Array.isArray(geometry) || geometry.length < 2) {
    return 0;
  }

  let total = 0;
  for (let i = 0; i < geometry.length - 1; i++) {
    total += haversineM(tupleToPoint(geometry[i]), tupleToPoint(geometry[i + 1]));
  }
  return total;
}

export function createOffRouteDetector({ thresholdM = 50, consecutive = 3 } = {}) {
  let streak = 0;

  return {
    update(distanceM) {
      if (distanceM > thresholdM) {
        streak += 1;
      } else {
        streak = 0;
      }
      return { offRoute: streak >= consecutive, streak };
    },
    reset() {
      streak = 0;
    },
  };
}

export function densify(geometry, stepM = 25) {
  if (!Array.isArray(geometry) || geometry.length === 0) {
    return [];
  }
  if (geometry.length === 1) {
    return [tupleToPoint(geometry[0])];
  }

  const totalLen = routeLengthM(geometry);
  const start = tupleToPoint(geometry[0]);
  const end = tupleToPoint(geometry[geometry.length - 1]);

  if (totalLen === 0) {
    return [start];
  }

  const safeStep = stepM > 0 ? stepM : 25;
  const steps = Math.max(1, Math.round(totalLen / safeStep));
  const actualStep = totalLen / steps;

  const points = [start];
  let distAlong = 0;
  let nextTargetIdx = 1;
  let nextDist = actualStep;

  for (let i = 0; i < geometry.length - 1 && nextTargetIdx < steps; i++) {
    const a = tupleToPoint(geometry[i]);
    const b = tupleToPoint(geometry[i + 1]);
    const segLen = haversineM(a, b);

    if (segLen === 0) continue;

    while (nextTargetIdx < steps && nextDist <= distAlong + segLen) {
      const frac = clamp((nextDist - distAlong) / segLen, 0, 1);
      points.push({
        lat: a.lat + frac * (b.lat - a.lat),
        lon: a.lon + frac * (b.lon - a.lon),
      });
      nextTargetIdx += 1;
      nextDist = nextTargetIdx * actualStep;
    }

    distAlong += segLen;
  }

  points.push(end);
  return points;
}

export function offsetM(point, bearingDeg, metres) {
  const angularDist = metres / EARTH_RADIUS_M;
  const bearing = toRad(bearingDeg);
  const lat1 = toRad(point.lat);
  const lon1 = toRad(point.lon);

  const sinLat1 = Math.sin(lat1);
  const cosLat1 = Math.cos(lat1);
  const sinAd = Math.sin(angularDist);
  const cosAd = Math.cos(angularDist);

  const sinLat2 = sinLat1 * cosAd + cosLat1 * sinAd * Math.cos(bearing);
  const lat2 = Math.asin(clamp(sinLat2, -1, 1));
  const lon2 =
    lon1 +
    Math.atan2(
      Math.sin(bearing) * sinAd * cosLat1,
      cosAd - sinLat1 * Math.sin(lat2)
    );

  return { lat: toDeg(lat2), lon: toDeg(lon2) };
}

// Initial compass bearing from a to b, 0-360 degrees (0 = north, 90 = east).
export function bearingDeg(a, b) {
  const lat1 = toRad(a.lat);
  const lat2 = toRad(b.lat);
  const dLon = toRad(b.lon - a.lon);
  const y = Math.sin(dLon) * Math.cos(lat2);
  const x = Math.cos(lat1) * Math.sin(lat2) - Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLon);
  return (toDeg(Math.atan2(y, x)) + 360) % 360;
}
