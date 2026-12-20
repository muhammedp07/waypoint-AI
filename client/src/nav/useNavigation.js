import { useCallback, useEffect, useRef, useState } from 'react';
import { getRoute } from '../api.js';
import {
  createOffRouteDetector,
  densify,
  distanceToRouteM,
  haversineM,
  offsetM,
  remainingM,
  routeLengthM,
} from './geo.js';

const OFF_ROUTE_THRESHOLD_M = 50;
const OFF_ROUTE_CONSECUTIVE = 3;
const REROUTE_COOLDOWN_MS = 20000;
const GPS_REFRESH_INTERVAL_MS = 120000;
const SIM_TICK_MS = 500;
const SIM_STEP_M = 25;
const DETOUR_POINT_COUNT = 8;
const DETOUR_BEARING_DEG = 90;
const DETOUR_OFFSET_M = 150;
const ARRIVAL_RADIUS_M = 40;
const MAX_REROUTE_LOG = 10;

function computeProgress(route, pos) {
  if (!route?.geometry?.length) {
    return { distanceM: 0, etaMin: 0, remainingKm: 0 };
  }
  const { distanceM, segmentIndex, t } = distanceToRouteM(pos, route.geometry);
  const remM = remainingM(route.geometry, segmentIndex, t);
  const totalM = routeLengthM(route.geometry);
  const durationS = Number.isFinite(route.durationS) ? route.durationS : 0;
  const etaS = totalM > 0 ? durationS * (remM / totalM) : 0;
  return {
    distanceM,
    etaMin: Math.max(0, Math.round(etaS / 60)),
    remainingKm: Number((remM / 1000).toFixed(1)),
  };
}

export function useNavigation({ route, waypoints, source = 'gps', onRouteUpdate } = {}) {
  const [status, setStatus] = useState('idle'); // idle|navigating|arrived|denied|unavailable|error
  const [position, setPosition] = useState(null);
  const [offRoute, setOffRoute] = useState(false);
  const [streak, setStreak] = useState(0);
  const [etaMin, setEtaMin] = useState(null);
  const [remainingKm, setRemainingKm] = useState(null);
  const [nextStopIndex, setNextStopIndex] = useState(1);
  const [rerouteLog, setRerouteLog] = useState([]);

  const statusRef = useRef('idle');
  const routeRef = useRef(route ?? null);
  const internalLastRouteRef = useRef(null);
  const waypointsRef = useRef(waypoints ?? []);
  const onRouteUpdateRef = useRef(onRouteUpdate);
  const activeSourceRef = useRef(source);
  const nextStopIndexRef = useRef(1);
  const positionRef = useRef(null);
  const etaMinRef = useRef(null);

  const detectorRef = useRef(
    createOffRouteDetector({
      thresholdM: OFF_ROUTE_THRESHOLD_M,
      consecutive: OFF_ROUTE_CONSECUTIVE,
    })
  );

  const watchIdRef = useRef(null);
  const simTimerRef = useRef(null);
  const refreshTimerRef = useRef(null);
  const simPointsRef = useRef([]);
  const simIndexRef = useRef(0);
  const detourRemainingRef = useRef(0);
  const lastRerouteAtRef = useRef(0);
  const reroutingRef = useRef(false);
  const runIdRef = useRef(0);

  useEffect(() => {
    onRouteUpdateRef.current = onRouteUpdate;
  }, [onRouteUpdate]);

  useEffect(() => {
    waypointsRef.current = waypoints ?? [];
  }, [waypoints]);

  useEffect(() => {
    if (route === internalLastRouteRef.current) return;
    routeRef.current = route ?? null;
  }, [route]);

  const setNavStatus = useCallback((next) => {
    statusRef.current = next;
    setStatus(next);
  }, []);

  const clearTimersAndWatch = useCallback(() => {
    if (watchIdRef.current !== null && typeof navigator !== 'undefined' && navigator.geolocation) {
      navigator.geolocation.clearWatch(watchIdRef.current);
      watchIdRef.current = null;
    }
    if (simTimerRef.current !== null) {
      clearInterval(simTimerRef.current);
      simTimerRef.current = null;
    }
    if (refreshTimerRef.current !== null) {
      clearInterval(refreshTimerRef.current);
      refreshTimerRef.current = null;
    }
  }, []);

  const performReroute = useCallback(
    async (currentPos, reason, runId) => {
      const wps = waypointsRef.current;
      const remainingWaypoints = wps.slice(nextStopIndexRef.current);
      if (remainingWaypoints.length === 0) return;
      if (reroutingRef.current) return;

      const now = Date.now();
      if (reason === 'off_route' && now - lastRerouteAtRef.current <= REROUTE_COOLDOWN_MS) {
        return;
      }

      reroutingRef.current = true;
      lastRerouteAtRef.current = now;
      const oldEtaMin = etaMinRef.current ?? 0;

      try {
        const newRoute = await getRoute([currentPos, ...remainingWaypoints]);
        if (runId !== runIdRef.current || statusRef.current !== 'navigating') return;

        internalLastRouteRef.current = newRoute;
        routeRef.current = newRoute;
        onRouteUpdateRef.current?.(newRoute);

        detectorRef.current.reset();
        setOffRoute(false);
        setStreak(0);

        const newTotalM = routeLengthM(newRoute.geometry);
        const newEtaMin = Number.isFinite(newRoute.durationS)
          ? Math.max(0, Math.round(newRoute.durationS / 60))
          : computeProgress(newRoute, currentPos).etaMin;
        const newRemainingKm = Number(
          (((Number.isFinite(newRoute.distanceM) ? newRoute.distanceM : newTotalM) || 0) / 1000).toFixed(1)
        );

        etaMinRef.current = newEtaMin;
        setEtaMin(newEtaMin);
        setRemainingKm(newRemainingKm);

        const entry = {
          at: new Date(now).toISOString(),
          reason,
          oldEtaMin,
          newEtaMin,
        };
        setRerouteLog((prev) => [...prev, entry].slice(-MAX_REROUTE_LOG));

        if (activeSourceRef.current === 'simulated') {
          simPointsRef.current = densify(newRoute.geometry, SIM_STEP_M);
          simIndexRef.current = simPointsRef.current.length > 1 ? 1 : 0;
          detourRemainingRef.current = 0;
        }
      } catch {
        // Keep current route; cooldown prevents spamming provider on transient failures.
      } finally {
        reroutingRef.current = false;
      }
    },
    []
  );

  const handleFix = useCallback(
    (pos, runId) => {
      if (runId !== runIdRef.current || statusRef.current !== 'navigating') return;

      const activeRoute = routeRef.current;
      if (!activeRoute?.geometry?.length) return;

      positionRef.current = pos;
      setPosition(pos);

      const progress = computeProgress(activeRoute, pos);
      etaMinRef.current = progress.etaMin;
      setEtaMin(progress.etaMin);
      setRemainingKm(progress.remainingKm);

      const wps = waypointsRef.current;
      let idx = nextStopIndexRef.current;
      let arrived = false;
      while (idx < wps.length) {
        const wp = wps[idx];
        if (haversineM(pos, wp) <= ARRIVAL_RADIUS_M) {
          if (idx === wps.length - 1) {
            arrived = true;
            break;
          }
          idx += 1;
        } else {
          break;
        }
      }
      if (idx !== nextStopIndexRef.current) {
        nextStopIndexRef.current = idx;
        setNextStopIndex(idx);
      }
      if (arrived) {
        detectorRef.current.reset();
        setOffRoute(false);
        setStreak(0);
        setEtaMin(0);
        setRemainingKm(0);
        clearTimersAndWatch();
        setNavStatus('arrived');
        return;
      }

      const detection = detectorRef.current.update(progress.distanceM);
      setOffRoute(detection.offRoute);
      setStreak(detection.streak);

      if (detection.offRoute) {
        performReroute(pos, 'off_route', runId);
      }
    },
    [clearTimersAndWatch, performReroute, setNavStatus]
  );

  const stop = useCallback(() => {
    runIdRef.current += 1;
    clearTimersAndWatch();
    detectorRef.current.reset();
    reroutingRef.current = false;
    detourRemainingRef.current = 0;
    positionRef.current = null;
    etaMinRef.current = null;
    setPosition(null);
    setOffRoute(false);
    setStreak(0);
    setEtaMin(null);
    setRemainingKm(null);
    setNavStatus('idle');
  }, [clearTimersAndWatch, setNavStatus]);

  const forceDetour = useCallback(() => {
    if (activeSourceRef.current !== 'simulated' || statusRef.current !== 'navigating') return;
    detourRemainingRef.current = DETOUR_POINT_COUNT;
  }, []);

  const start = useCallback(
    (sourceOverride) => {
      const mode = sourceOverride ?? source;
      const activeRoute = route ?? routeRef.current;
      if (!activeRoute?.geometry?.length) return;

      runIdRef.current += 1;
      const runId = runIdRef.current;

      clearTimersAndWatch();
      activeSourceRef.current = mode;
      routeRef.current = activeRoute;
      waypointsRef.current = waypoints ?? [];

      const initialNextIdx = waypointsRef.current.length > 1 ? 1 : 0;
      nextStopIndexRef.current = initialNextIdx;
      setNextStopIndex(initialNextIdx);

      detectorRef.current.reset();
      reroutingRef.current = false;
      detourRemainingRef.current = 0;
      lastRerouteAtRef.current = 0;
      positionRef.current = null;
      setOffRoute(false);
      setStreak(0);
      setRerouteLog([]);

      const initTotalM = routeLengthM(activeRoute.geometry);
      const initEtaMin = Number.isFinite(activeRoute.durationS)
        ? Math.max(0, Math.round(activeRoute.durationS / 60))
        : 0;
      const initRemainingKm = Number(
        (((Number.isFinite(activeRoute.distanceM) ? activeRoute.distanceM : initTotalM) || 0) / 1000).toFixed(1)
      );
      etaMinRef.current = initEtaMin;
      setEtaMin(initEtaMin);
      setRemainingKm(initRemainingKm);

      if (mode === 'gps') {
        if (typeof navigator === 'undefined' || !('geolocation' in navigator)) {
          setNavStatus('unavailable');
          return;
        }
        setNavStatus('navigating');
        watchIdRef.current = navigator.geolocation.watchPosition(
          (pos) => {
            handleFix({ lat: pos.coords.latitude, lon: pos.coords.longitude }, runId);
          },
          (err) => {
            if (runId !== runIdRef.current) return;
            clearTimersAndWatch();
            if (err.code === err.PERMISSION_DENIED) {
              setNavStatus('denied');
            } else if (err.code === err.POSITION_UNAVAILABLE) {
              setNavStatus('unavailable');
            } else {
              setNavStatus('error');
            }
          },
          { enableHighAccuracy: true, maximumAge: 5000 }
        );

        refreshTimerRef.current = setInterval(() => {
          if (runId !== runIdRef.current || statusRef.current !== 'navigating') return;
          if (positionRef.current) {
            performReroute(positionRef.current, 'eta_refresh', runId);
          }
        }, GPS_REFRESH_INTERVAL_MS);
        return;
      }

      // Simulated mode
      const points = densify(activeRoute.geometry, SIM_STEP_M);
      if (points.length === 0) return;

      simPointsRef.current = points;
      simIndexRef.current = 0;
      setNavStatus('navigating');

      const stepSimulation = () => {
        if (runId !== runIdRef.current || statusRef.current !== 'navigating') return;
        const pts = simPointsRef.current;
        const idx = simIndexRef.current;
        if (idx >= pts.length) {
          clearTimersAndWatch();
          setNavStatus('arrived');
          return;
        }

        let nextPos = pts[idx];
        simIndexRef.current = idx + 1;

        if (detourRemainingRef.current > 0) {
          nextPos = offsetM(nextPos, DETOUR_BEARING_DEG, DETOUR_OFFSET_M);
          detourRemainingRef.current -= 1;
        }

        handleFix(nextPos, runId);
      };

      stepSimulation();
      simTimerRef.current = setInterval(stepSimulation, SIM_TICK_MS);
    },
    [clearTimersAndWatch, handleFix, performReroute, route, setNavStatus, source, waypoints]
  );

  useEffect(() => {
    return () => {
      runIdRef.current += 1;
      clearTimersAndWatch();
    };
  }, [clearTimersAndWatch]);

  return {
    status,
    position,
    offRoute,
    streak,
    etaMin,
    remainingKm,
    nextStopIndex,
    rerouteLog,
    start,
    stop,
    forceDetour,
  };
}
