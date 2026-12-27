import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { APIProvider, Map as GoogleMap, AdvancedMarker, useApiLoadingStatus, useMap } from '@vis.gl/react-google-maps';
import MapErrorBoundary, { MAP_UNAVAILABLE_TEXT } from './MapErrorBoundary.jsx';
import { canDrawOnMap, createAuthFailureWatch, mapLoadFailed } from './nav/mapGuard.js';
import {
  deleteAllTrips,
  deleteTrip,
  ensureSession,
  geocode,
  getHealthFlags,
  getRoute,
  getTrip,
  listTrips,
  saveTrip,
} from './api.js';
import { useNavigation } from './nav/useNavigation.js';
import {
  alternativeOptionLabel,
  planAlternativeLabel,
  arrivalLine,
  changeSummary,
  clarificationOptionLines,
  placeShortLabel,
  placeTypeLabel,
  planToWaypoints,
  tripRouteNames,
} from './nav/plan.js';

const ST_JOHNS = { lat: 47.5615, lng: -52.7126 };
const MAX_WAYPOINTS = 10;
const MAX_STOPS = MAX_WAYPOINTS - 2;
// No browser key (e.g. e2e tests): skip the map instead of loading Google's script without auth.
const MAPS_BROWSER_KEY = import.meta.env.VITE_GOOGLE_MAPS_BROWSER_KEY;

function formatKm(distanceM) {
  return Number.isFinite(distanceM) ? `${(distanceM / 1000).toFixed(1)} km` : '— km';
}

function formatMin(durationS) {
  return Number.isFinite(durationS) ? `${Math.round(durationS / 60)} min` : '— min';
}

function formatRouteKm(obj) {
  const distM = Number.isFinite(obj?.distanceM)
    ? obj.distanceM
    : Number.isFinite(obj?.distanceKm)
      ? obj.distanceKm * 1000
      : NaN;
  return formatKm(distM);
}

function formatRouteMin(obj) {
  const durS = Number.isFinite(obj?.durationS)
    ? obj.durationS
    : Number.isFinite(obj?.durationMin)
      ? obj.durationMin * 60
      : NaN;
  return formatMin(durS);
}

function formatDate(value) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

function formatTime(value) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleTimeString(undefined, {
    hour: 'numeric',
    minute: '2-digit',
  });
}

function toLocalIsoWithOffset(date = new Date()) {
  const pad = (n) => String(Math.floor(Math.abs(n))).padStart(2, '0');
  const offsetMin = -date.getTimezoneOffset();
  const sign = offsetMin >= 0 ? '+' : '-';
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}` +
    `${sign}${pad(offsetMin / 60)}:${pad(offsetMin % 60)}`
  );
}

async function postPlanApi(path, body, extraHeaders = {}) {
  const token = await ensureSession();
  const res = await fetch(`/api${path}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      ...extraHeaders,
    },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => null);
  if (data?.error?.code === 'ORIGIN_REQUIRED') throw new Error('Set a start first');
  if (!res.ok) throw new Error(data?.error?.message ?? `Request failed (${res.status})`);
  return data;
}

function Spinner({ label = 'Loading' }) {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="3"
      aria-label={label}
      style={{ verticalAlign: 'middle', marginRight: '6px' }}
    >
      <circle cx="12" cy="12" r="9" opacity="0.25" />
      <path d="M21 12a9 9 0 0 0-9-9">
        <animateTransform
          attributeName="transform"
          type="rotate"
          from="0 12 12"
          to="360 12 12"
          dur="0.8s"
          repeatCount="indefinite"
        />
      </path>
    </svg>
  );
}

// Every badge carries an icon and text; colour is never the only signal.
const TONE_ICON = { ok: '✓', bad: '✗', unknown: '?', info: '' };
const PARKING_CHECK = {
  verified: ['ok', 'verified'],
  not_available: ['bad', 'not available'],
  not_verified: ['unknown', 'not verified'],
};

// Clarification button text: name, then the address once, muted.
function OptionLines({ opt }) {
  const { name, address } = clarificationOptionLines(opt);
  return (
    <span className="opt-lines">
      <span className="opt-name">{name}</span>
      {address && <span className="opt-address muted small">{address}</span>}
    </span>
  );
}

function CheckBadge({ tone, testId, children }) {
  return (
    <span data-testid={testId} className={`badge badge-${tone}`}>
      {TONE_ICON[tone] && <span aria-hidden="true">{TONE_ICON[tone]}</span>}
      {children}
    </span>
  );
}

// One row of badges per stop: role, time, type, then facts the server verified at this stop's
// computed arrival time. Unknown is shown as unknown, never as met.
function StopBadges({ stop }) {
  const checks = stop.checks ?? {};
  const parking = PARKING_CHECK[checks.accessibleParking];
  const detourTone = { within: 'ok', over: 'bad' }[checks.detourLimit] ?? 'info';
  const hours = {
    open: ['ok', `Open at arrival${checks.arrivalAt ? ` (${formatTime(checks.arrivalAt)})` : ''}`],
    closed: ['bad', 'Closed at arrival'],
    unknown: ['unknown', 'Hours unknown'],
  }[checks.openAtArrival];
  const type = placeTypeLabel(stop.primaryType);
  return (
    <>
      <div className="badge-row">
        <span className={`badge ${stop.required ? 'badge-required' : 'badge-info'}`}>
          {stop.required ? 'Required' : 'Optional'}
        </span>
        <span className="badge badge-info">{stop.durationMin > 0 ? `${stop.durationMin} min stop` : 'Destination'}</span>
        {type && <span className="badge badge-info" data-testid="stop-type">{type}</span>}
        {parking && (
          <CheckBadge tone={parking[0]} testId="stop-parking">♿ Accessible parking: {parking[1]}</CheckBadge>
        )}
        {hours && <CheckBadge tone={hours[0]} testId="stop-hours">{hours[1]}</CheckBadge>}
        {Number.isFinite(checks.detourKm) && (
          <CheckBadge tone={detourTone} testId="stop-detour">↪ +{checks.detourKm.toFixed(1)} km detour</CheckBadge>
        )}
      </div>
      {checks.unverifiable?.length > 0 && (
        <p className="muted small" data-testid="stop-unverifiable">
          Can&apos;t be verified from map data: {checks.unverifiable.join(', ')}
        </p>
      )}
    </>
  );
}

const TRACE_KIND_LABEL = { model: 'model', tool: 'tool', guard: 'guard', deterministic: 'code' };

// Redacted, server-built record of the planner's steps: names, codes, counts and timings only.
function AgentTrace({ data }) {
  const rows = Array.isArray(data?.trace) ? data.trace : [];
  if (rows.length === 0) return null;
  const footer = [data.model, data.promptVersion, Number.isFinite(data.totalMs) ? `${data.totalMs} ms` : null]
    .filter(Boolean)
    .join(' · ');
  return (
    <details className="agent-trace" data-testid="agent-trace" open>
      <summary>Agent trace ({rows.length} steps)</summary>
      <ol className="trace-rows">
        {rows.map((row) => (
          <li
            key={row.step}
            data-testid="agent-trace-row"
            className={`trace-row trace-${row.kind}${row.ok ? '' : ' trace-failed'}`}
          >
            <span className="muted" style={{ margin: 0 }}>{row.step}</span>
            <span className="trace-ok" title={row.retries ? `retried ${row.retries}x` : undefined}>
              {row.ok ? '✓' : '✗'}
              {row.retries ? `↻${row.retries}` : ''}
            </span>
            <span className="trace-kind">{TRACE_KIND_LABEL[row.kind] ?? row.kind}</span>
            <span className="trace-detail">
              <span className="trace-name">{row.name}</span>
              {row.summary}
            </span>
            <span className="trace-ms">{row.ms} ms</span>
          </li>
        ))}
      </ol>
      {footer && <p className="muted trace-footer">{footer}</p>}
    </details>
  );
}

function toTripStop(place) {
  const isProvider = Boolean(place.source);
  return {
    label: place.label.slice(0, 300),
    lat: place.lat,
    lon: place.lon,
    provider: place.source ?? 'geolocation',
    providerPlaceId: place.id ?? null,
    source: isProvider ? 'provider' : 'user_entered',
  };
}

function tripSummaryLabel(trip) {
  if (Array.isArray(trip.stops) && trip.stops.length > 0) return tripRouteNames(trip.stops);
  return trip.stopsLoading ? 'Loading stops...' : 'Route unavailable';
}

function Chip({ tone = 'info', icon, testId, children }) {
  return (
    <span className={`chip chip-${tone}`} data-testid={testId}>
      {icon && <span aria-hidden="true">{icon}</span>}
      {children}
    </span>
  );
}

// Legs on one line each: "Memorial University → Second Cup Café" (ellipsis if long, full addresses in
// the tooltip) and "1.7 km · 4 min" right-aligned. points: the route's places in order.
function LegsList({ legs, points, testId }) {
  if (!Array.isArray(legs) || legs.length === 0) return null;
  const total = points?.length ?? 0;
  const describe = (i) => {
    const p = points?.[i];
    if (!p?.label) return { name: total ? waypointShortName(i, total) : `Point ${i + 1}`, title: '' };
    const short = placeShortLabel(p);
    return { name: short.name, title: short.title };
  };
  return (
    <ul className="legs" data-testid={testId}>
      {legs.map((leg, i) => {
        const from = describe(i);
        const to = describe(i + 1);
        return (
          <li key={i} className="leg">
            <span className="leg-names" title={`${from.title || from.name} → ${to.title || to.name}`}>
              {from.name} → {to.name}
            </span>
            <span className="leg-dist">{formatRouteKm(leg)} · {formatRouteMin(leg)}</span>
          </li>
        );
      })}
    </ul>
  );
}

// Map line styles: blue current route (RoutePolyline), dashed grey previous route, grey driven trail,
// red dotted forced-detour fixes. Same meanings as the legend.
function lineStyle(kind) {
  if (kind === 'trail') return { strokeColor: '#6b7280', strokeOpacity: 0.9, strokeWeight: 5, zIndex: 3 };
  if (kind === 'previous') {
    return {
      strokeOpacity: 0,
      zIndex: 1,
      icons: [{ icon: { path: 'M 0,-1 0,1', strokeColor: '#9ca3af', strokeOpacity: 0.8, strokeWeight: 3, scale: 3 }, offset: '0', repeat: '14px' }],
    };
  }
  return {
    strokeOpacity: 0,
    zIndex: 4,
    icons: [{
      icon: { path: google.maps.SymbolPath.CIRCLE, fillColor: '#dc2626', fillOpacity: 1, strokeOpacity: 0, scale: 2.5 },
      offset: '0',
      repeat: '9px',
    }],
  };
}

// Installed before the Maps script loads, so a rejected key is noticed (see mapGuard.js).
const mapsAuth = createAuthFailureWatch(typeof window === 'undefined' ? undefined : window);

// Renders its children (markers, lines, legend) only on a map that loaded; nothing if the key was
// rejected or the script failed, and a short notice instead when `notice` is set.
function MapGate({ children, notice = false }) {
  const map = useMap();
  const status = useApiLoadingStatus();
  const authFailed = useSyncExternalStore(mapsAuth.subscribe, mapsAuth.failed);
  if (canDrawOnMap({ map, status, googleMaps: window.google?.maps, authFailed })) return children;
  if (notice && mapLoadFailed(status, authFailed)) {
    return (
      <p className="map-fallback" role="status" data-testid="map-error">
        {MAP_UNAVAILABLE_TEXT}
      </p>
    );
  }
  return null;
}

// One overlay line, created once and moved with setPath (the trail grows on every fix).
function MapLine({ points, kind }) {
  const map = useMap();
  const lineRef = useRef(null);

  useEffect(() => {
    if (!map || !window.google?.maps) return undefined;
    const line = new google.maps.Polyline({ ...lineStyle(kind), clickable: false, map });
    lineRef.current = line;
    return () => {
      line.setMap(null);
      lineRef.current = null;
    };
  }, [map, kind]);

  useEffect(() => {
    lineRef.current?.setPath((points ?? []).map((p) => ({ lat: p.lat, lng: p.lon })));
  }, [map, points]);

  return null;
}

function MapLegend() {
  return (
    <div className="map-legend" data-testid="map-legend" aria-label="Map legend">
      <span><i className="swatch swatch-route" aria-hidden="true" />Current route</span>
      <span><i className="swatch swatch-previous" aria-hidden="true" />Previous route</span>
      <span><i className="swatch swatch-trail" aria-hidden="true" />Driven</span>
      <span><i className="swatch swatch-detour" aria-hidden="true" />Detour</span>
    </div>
  );
}

function waypointShortName(index, total) {
  if (index === 0) return 'Start';
  if (index === total - 1) return 'Destination';
  return `Stop ${index}`;
}

function RoutePolyline({ origin, stops, dest, route, routeWaypoints }) {
  const map = useMap();

  useEffect(() => {
    if (!map || !window.google?.maps) return;

    let line;
    if (route?.geometry?.length) {
      const path = route.geometry.map(([lat, lng]) => ({ lat, lng }));
      line = new google.maps.Polyline({
        path,
        strokeColor: '#2563eb',
        strokeWeight: 5,
        zIndex: 2,
        map,
      });
      const bounds = new google.maps.LatLngBounds();
      path.forEach((pt) => bounds.extend(pt));
      map.fitBounds(bounds, 30);
    } else {
      const points =
        routeWaypoints?.length >= 2
          ? routeWaypoints
          : [origin, ...stops, dest].filter(Boolean);
      if (points.length > 1) {
        const bounds = new google.maps.LatLngBounds();
        points.forEach((pt) => bounds.extend({ lat: pt.lat, lng: pt.lon }));
        map.fitBounds(bounds, 30);
      } else if (points.length === 1) {
        const pt = points[0];
        map.panTo({ lat: pt.lat, lng: pt.lon });
        map.setZoom(14);
      }
    }

    return () => {
      line?.setMap(null);
    };
  }, [map, origin, stops, dest, route, routeWaypoints]);

  return null;
}

export default function App() {
  const [locStatus, setLocStatus] = useState('idle'); // idle|requesting|granted|denied|unavailable|error
  const [origin, setOrigin] = useState(null);
  const [stops, setStops] = useState([]);
  const [dest, setDest] = useState(null);
  const [originText, setOriginText] = useState('');
  const [stopText, setStopText] = useState('');
  const [destText, setDestText] = useState('');
  const [addingStop, setAddingStop] = useState(false);
  const [candidates, setCandidates] = useState(null); // { target: 'origin'|'stop'|'dest', items }
  const [route, setRoute] = useState(null);
  const [routeWaypoints, setRouteWaypoints] = useState(null);
  const [routeIdempotencyKey, setRouteIdempotencyKey] = useState(null);
  const [error, setError] = useState('');
  // Which request is running ('find-origin' | 'find-stop' | 'find-dest' | 'route'), so only its button spins.
  const [busyAction, setBusyAction] = useState(null);
  const busy = busyAction !== null;
  const [flags, setFlags] = useState(null);
  const [tripOpen, setTripOpen] = useState(true);
  const [viewingTripId, setViewingTripId] = useState(null);

  const [saving, setSaving] = useState(false);
  const [saveStatus, setSaveStatus] = useState('idle'); // idle|saved
  const [history, setHistory] = useState([]);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState('');
  const [deletingId, setDeletingId] = useState(null);
  const [confirmClearAll, setConfirmClearAll] = useState(false);
  const [clearingAll, setClearingAll] = useState(false);

  const [aiText, setAiText] = useState('');
  const [aiBusy, setAiBusy] = useState(false);
  const [aiError, setAiError] = useState('');
  const [aiState, setAiState] = useState(null);
  const [selectedAltIndex, setSelectedAltIndex] = useState(null);
  const [confirmingPlan, setConfirmingPlan] = useState(false);
  const [swappingStopIndex, setSwappingStopIndex] = useState(null);
  const [aiTrace, setAiTrace] = useState(null); // { trace, model, promptVersion, totalMs, seq }

  const [navSource, setNavSource] = useState('gps');
  const [rerouteToast, setRerouteToast] = useState(null);

  // The confirmed AI trip on the map ({ id, planStopCount }), so it can be changed mid-trip.
  const [activeTrip, setActiveTrip] = useState(null);
  const [changeText, setChangeText] = useState('');
  const [change, setChange] = useState(null); // modify response: status, planId, plan, diff, question, options
  const [changeBusy, setChangeBusy] = useState(false);
  const [changeConfirming, setChangeConfirming] = useState(false);
  const [changeError, setChangeError] = useState('');
  const [changeSaved, setChangeSaved] = useState(false);
  const changeStartRef = useRef(null); // where the change was planned from (the new route's start)
  const changeCardRef = useRef(null);

  const tripStopsCacheRef = useRef(new Map());
  const lastToastAtRef = useRef(null);

  const nav = useNavigation({
    route,
    waypoints: routeWaypoints ?? [],
    source: navSource,
    onRouteUpdate: setRoute,
  });

  useEffect(() => {
    if (!nav.rerouteLog.length) return;
    const latest = nav.rerouteLog[nav.rerouteLog.length - 1];
    if (latest.at === lastToastAtRef.current) return;
    lastToastAtRef.current = latest.at;
    const reasonLabel = latest.reason === 'off_route' ? 'off route' : 'ETA refresh';
    setRerouteToast(`Rerouted: ETA ${latest.oldEtaMin} → ${latest.newEtaMin} min (${reasonLabel})`);
    const timer = setTimeout(() => setRerouteToast(null), 6000);
    return () => clearTimeout(timer);
  }, [nav.rerouteLog]);

  function startNavigation(mode) {
    setNavSource(mode);
    setRerouteToast(null);
    lastToastAtRef.current = null;
    nav.start(mode);
  }

  function resetChange() {
    setChange(null);
    setChangeError('');
    setChangeSaved(false);
  }

  function clearRoute() {
    nav.stop();
    nav.clearTrail();
    setActiveTrip(null);
    resetChange();
    setRerouteToast(null);
    setRoute(null);
    setRouteWaypoints(null);
    setRouteIdempotencyKey(null);
    setSaveStatus('idle');
  }

  useEffect(() => {
    let cancelled = false;
    getHealthFlags().then((f) => {
      if (!cancelled) setFlags(f);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;

    async function init() {
      setHistoryLoading(true);
      setHistoryError('');
      try {
        await ensureSession();
        const trips = await listTrips();
        if (cancelled) return;

        const initial = trips.map((trip) => {
          const cachedStops = trip.stops ?? tripStopsCacheRef.current.get(trip.id);
          if (cachedStops) {
            tripStopsCacheRef.current.set(trip.id, cachedStops);
            return { ...trip, stops: cachedStops, stopsLoading: false };
          }
          return { ...trip, stops: undefined, stopsLoading: true };
        });
        setHistory(initial);

        const missing = initial.filter((t) => !t.stops);
        if (missing.length > 0) {
          const results = await Promise.allSettled(missing.map((t) => getTrip(t.id)));
          if (cancelled) return;
          const loadedStops = new Map();
          results.forEach((result, i) => {
            const id = missing[i].id;
            if (result.status === 'fulfilled' && result.value?.stops) {
              tripStopsCacheRef.current.set(id, result.value.stops);
              loadedStops.set(id, result.value.stops);
            } else {
              loadedStops.set(id, null);
            }
          });
          setHistory((prev) =>
            prev.map((trip) => {
              if (!loadedStops.has(trip.id)) return trip;
              const fetched = loadedStops.get(trip.id);
              return {
                ...trip,
                stops: fetched ?? trip.stops,
                stopsLoading: false,
              };
            })
          );
        }
      } catch (e) {
        if (!cancelled) setHistoryError(e.message);
      } finally {
        if (!cancelled) setHistoryLoading(false);
      }
    }

    init();
    return () => {
      cancelled = true;
    };
  }, []);

  function requestLocation() {
    if (!('geolocation' in navigator)) return setLocStatus('unavailable');
    setLocStatus('requesting');
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        setOrigin({ lat: pos.coords.latitude, lon: pos.coords.longitude, label: 'My location' });
        setLocStatus('granted');
        clearRoute();
      },
      (err) => setLocStatus(err.code === err.PERMISSION_DENIED ? 'denied' : 'error'),
      { enableHighAccuracy: false, timeout: 10000, maximumAge: 60000 }
    );
  }

  async function search(target) {
    const text = target === 'origin' ? originText : target === 'stop' ? stopText : destText;
    setError('');
    setCandidates(null);
    setBusyAction(`find-${target}`);
    try {
      const items = await geocode(text, origin);
      if (!items.length) setError('No matching places found. Try a more specific address.');
      else setCandidates({ target, items });
    } catch (e) {
      setError(e.message);
    } finally {
      setBusyAction(null);
    }
  }

  function pick(item) {
    if (candidates.target === 'origin') {
      setOrigin(item);
    } else if (candidates.target === 'stop') {
      setStops((prev) => (prev.length >= MAX_STOPS ? prev : [...prev, { ...item, _key: crypto.randomUUID() }]));
      setStopText('');
      setAddingStop(false);
    } else {
      setDest(item);
    }
    clearRoute();
    setCandidates(null);
  }

  function moveStop(index, delta) {
    const nextIndex = index + delta;
    if (nextIndex < 0 || nextIndex >= stops.length) return;
    setStops((prev) => {
      const copy = [...prev];
      const [item] = copy.splice(index, 1);
      copy.splice(nextIndex, 0, item);
      return copy;
    });
    clearRoute();
  }

  function removeStop(index) {
    setStops((prev) => prev.filter((_, i) => i !== index));
    clearRoute();
  }

  async function go() {
    nav.stop();
    nav.clearTrail();
    setActiveTrip(null);
    resetChange();
    setRerouteToast(null);
    const waypoints = [origin, ...stops, dest];
    setError('');
    setBusyAction('route');
    setSaveStatus('idle');
    try {
      const result = await getRoute(waypoints);
      setRoute(result);
      setRouteWaypoints(waypoints);
      setRouteIdempotencyKey(crypto.randomUUID());
    } catch (e) {
      clearRoute();
      setError(e.message);
    } finally {
      setBusyAction(null);
    }
  }

  // Show a saved trip on the map: its stored stops, with a freshly computed route.
  async function handleViewTrip(trip) {
    const tripStops = (trip.stops ?? []).filter((s) => Number.isFinite(s.lat) && Number.isFinite(s.lon));
    if (tripStops.length < 2 || viewingTripId) return;
    setHistoryError('');
    setViewingTripId(trip.id);
    nav.stop();
    nav.clearTrail();
    resetChange();
    setRerouteToast(null);
    const waypoints = tripStops.map((s) => ({ lat: s.lat, lon: s.lon, label: s.label }));
    try {
      const fetched = await getRoute(waypoints);
      setRoute(fetched);
      setRouteWaypoints(waypoints);
      // A trip planned by the AI can be changed again from here.
      const planStopCount = trip.plan?.stops?.length ?? 0;
      setActiveTrip(planStopCount > 0 && planStopCount < waypoints.length ? { id: trip.id, planStopCount } : null);
      // Already saved: no idempotency key, so "Save trip" stays off for it.
      setRouteIdempotencyKey(null);
      setSaveStatus('idle');
    } catch (e) {
      setHistoryError(e.message);
    } finally {
      setViewingTripId(null);
    }
  }

  async function handleSaveTrip() {
    if (!route || !routeWaypoints || !routeIdempotencyKey || saving) return;
    setError('');
    setSaving(true);
    try {
      const saved = await saveTrip(
        {
          stops: routeWaypoints.map(toTripStop),
          distanceM: Number.isFinite(route.distanceM) ? Math.round(route.distanceM) : null,
          durationS: Number.isFinite(route.durationS) ? Math.round(route.durationS) : null,
        },
        routeIdempotencyKey
      );
      if (saved?.stops) {
        tripStopsCacheRef.current.set(saved.id, saved.stops);
      }
      setHistory((prev) => {
        const entry = { ...saved, stopsLoading: false };
        const exists = prev.some((t) => t.id === saved.id);
        return exists ? prev.map((t) => (t.id === saved.id ? entry : t)) : [entry, ...prev];
      });
      setSaveStatus('saved');
    } catch (e) {
      setError(e.message);
    } finally {
      setSaving(false);
    }
  }

  async function handleDeleteTrip(id) {
    setHistoryError('');
    setDeletingId(id);
    try {
      await deleteTrip(id);
      tripStopsCacheRef.current.delete(id);
      setHistory((prev) => prev.filter((t) => t.id !== id));
      if (activeTrip?.id === id) {
        setActiveTrip(null);
        resetChange();
      }
    } catch (e) {
      setHistoryError(e.message);
    } finally {
      setDeletingId(null);
    }
  }

  async function handleDeleteAllTrips() {
    setHistoryError('');
    setClearingAll(true);
    try {
      await deleteAllTrips();
      tripStopsCacheRef.current.clear();
      setHistory([]);
      setActiveTrip(null);
      resetChange();
      setConfirmClearAll(false);
    } catch (e) {
      setHistoryError(e.message);
    } finally {
      setClearingAll(false);
    }
  }

  async function drawPlanRoute(planStops, planRoute) {
    if (!origin || !Array.isArray(planStops) || planStops.length === 0) return;
    const waypoints = planToWaypoints({ stops: planStops }, origin);
    if (planRoute?.geometry?.length) {
      setRoute(planRoute);
      setRouteWaypoints(waypoints);
      return;
    }
    try {
      const fetched = await getRoute(waypoints);
      setRoute(fetched);
      setRouteWaypoints(waypoints);
    } catch {
      // Non-fatal: confirmation card still displays totals and stops.
    }
  }

  // Kept separately from aiState so the trace stays visible after the plan is confirmed.
  // seq remounts the panel, so it opens again for every new response.
  function showTrace(data) {
    if (!Array.isArray(data?.trace)) return;
    const { trace, model, promptVersion, totalMs } = data;
    setAiTrace((prev) => ({ trace, model, promptVersion, totalMs, seq: (prev?.seq ?? 0) + 1 }));
  }

  async function applyAiResponse(data) {
    showTrace(data);
    setAiState(data);
    setSelectedAltIndex(null);
    if (data?.status === 'awaiting_confirmation' && data.plan) {
      await drawPlanRoute(data.plan.stops, data.plan.route);
    }
  }

  async function handlePlan() {
    setAiError('');
    if (!origin) {
      setAiError('Set a start first');
      return;
    }
    if (aiText.trim().length < 3) {
      setAiError('Describe your trip (at least 3 characters).');
      return;
    }
    setAiBusy(true);
    setSaveStatus('idle');
    setAiTrace(null);
    try {
      const data = await postPlanApi('/plan', {
        text: aiText.trim(),
        origin: { lat: origin.lat, lon: origin.lon, label: origin.label },
        clientNowIso: toLocalIsoWithOffset(new Date()),
      });
      await applyAiResponse(data);
    } catch (e) {
      setAiError(e.message);
    } finally {
      setAiBusy(false);
    }
  }

  async function handlePlanAnswer(ref) {
    if (!aiState?.planId || aiBusy) return;
    setAiError('');
    setAiBusy(true);
    try {
      const data = await postPlanApi(`/plan/${aiState.planId}/answer`, { ref });
      await applyAiResponse(data);
    } catch (e) {
      setAiError(e.message);
    } finally {
      setAiBusy(false);
    }
  }

  async function handleSelectAlternative(index) {
    const alt = aiState?.plan?.alternatives?.[index];
    if (!alt) return;
    setSelectedAltIndex(index);
    await drawPlanRoute(alt.stops, alt.route);
  }

  async function handleSwapStop(stopIndex, ref) {
    if (!aiState?.planId || !ref || swappingStopIndex !== null) return;
    setAiError('');
    setSwappingStopIndex(stopIndex);
    try {
      const data = await postPlanApi(`/plan/${aiState.planId}/swap`, { stopIndex, ref });
      showTrace(data);
      setAiState((prev) => (prev ? { ...prev, status: data.status, plan: data.plan } : prev));
      setSelectedAltIndex(null);
      await drawPlanRoute(data.plan.stops, data.plan.route);
    } catch (e) {
      setAiError(e.message);
    } finally {
      setSwappingStopIndex(null);
    }
  }

  async function handleConfirmPlan() {
    if (!aiState?.planId || aiState.status !== 'awaiting_confirmation' || confirmingPlan || !activePlan) return;
    setAiError('');
    setConfirmingPlan(true);
    const confirmedPlan = activePlan;
    const confirmedWaypoints = origin ? planToWaypoints(confirmedPlan, origin) : null;
    try {
      const body = selectedAltIndex !== null ? { alternativeIndex: selectedAltIndex } : {};
      const data = await postPlanApi(`/plan/${aiState.planId}/confirm`, body, {
        'Idempotency-Key': crypto.randomUUID(),
      });
      const saved = data.trip;
      if (saved?.stops) {
        tripStopsCacheRef.current.set(saved.id, saved.stops);
      }
      setHistory((prev) => {
        const entry = { ...saved, stopsLoading: false };
        const exists = prev.some((t) => t.id === saved.id);
        return exists ? prev.map((t) => (t.id === saved.id ? entry : t)) : [entry, ...prev];
      });

      nav.stop();
      nav.clearTrail();
      resetChange();
      setRerouteToast(null);
      setActiveTrip({ id: saved.id, planStopCount: confirmedPlan.stops?.length ?? 0 });
      if (confirmedWaypoints) {
        setRouteWaypoints(confirmedWaypoints);
        if (confirmedPlan.route?.geometry?.length) {
          setRoute(confirmedPlan.route);
        } else if (!route?.geometry?.length || routeWaypoints?.length !== confirmedWaypoints.length) {
          try {
            const fetched = await getRoute(confirmedWaypoints);
            setRoute(fetched);
          } catch {
            if (confirmedPlan.route) setRoute(confirmedPlan.route);
          }
        }
      }

      setSaveStatus('saved');
      setAiState(null);
      setSelectedAltIndex(null);
    } catch (e) {
      setAiError(e.message);
    } finally {
      setConfirmingPlan(false);
    }
  }

  // Mid-trip change: re-plan the saved trip from the car's position (or the route start when not driving).
  async function handleChangePlan() {
    if (!activeTrip || changeBusy) return;
    const text = changeText.trim();
    if (text.length < 3) {
      setChangeError('Describe the change (at least 3 characters).');
      return;
    }
    const driving = nav.status === 'navigating';
    const pos = (driving && nav.position) || routeWaypoints?.[0];
    if (!pos) return;
    // Plan stops already reached: waypoints before the plan's first stop are the start (and earlier stops).
    const planStart = (routeWaypoints?.length ?? 0) - activeTrip.planStopCount;
    const visitedStops = driving ? Math.max(0, nav.nextStopIndex - Math.max(1, planStart)) : 0;
    setChangeError('');
    setChangeSaved(false);
    setChange(null);
    setChangeBusy(true);
    try {
      const data = await postPlanApi(`/trips/${activeTrip.id}/modify`, {
        text,
        currentPosition: { lat: pos.lat, lon: pos.lon },
        clientNowIso: toLocalIsoWithOffset(new Date()),
        visitedStops,
      });
      showTrace(data);
      if (data.status === 'failed') {
        setChangeError('AI planner unavailable - your current plan is unchanged.');
        return;
      }
      changeStartRef.current = { lat: pos.lat, lon: pos.lon };
      setChange(data);
    } catch (e) {
      setChangeError(e.message);
    } finally {
      setChangeBusy(false);
    }
  }

  async function handleChangeAnswer(ref) {
    if (!change?.planId || changeBusy) return;
    setChangeError('');
    setChangeBusy(true);
    try {
      const data = await postPlanApi(`/plan/${change.planId}/answer`, { ref });
      showTrace(data);
      if (data.status === 'failed') {
        setChange(null);
        setChangeError('AI planner unavailable - your current plan is unchanged.');
        return;
      }
      setChange(data);
    } catch (e) {
      setChangeError(e.message);
    } finally {
      setChangeBusy(false);
    }
  }

  // Saves the change on the same trip, then keeps driving: the new route starts where it was planned from.
  async function handleConfirmChange() {
    if (!change?.planId || change.status !== 'awaiting_confirmation' || !change.plan || changeConfirming) return;
    setChangeError('');
    setChangeConfirming(true);
    const newPlan = change.plan;
    try {
      const data = await postPlanApi(`/plan/${change.planId}/confirm`, {}, {
        'Idempotency-Key': crypto.randomUUID(),
      });
      const saved = data.trip;
      if (saved?.stops) tripStopsCacheRef.current.set(saved.id, saved.stops);
      setHistory((prev) => {
        const entry = { ...saved, stopsLoading: false };
        return prev.some((t) => t.id === saved.id) ? prev.map((t) => (t.id === saved.id ? entry : t)) : [entry, ...prev];
      });

      const start = { ...(changeStartRef.current ?? routeWaypoints?.[0]), label: 'Current position' };
      const newWaypoints = planToWaypoints(newPlan, start);
      let newRoute = newPlan.route;
      if (!newRoute?.geometry?.length) {
        try {
          newRoute = await getRoute(newWaypoints);
        } catch {
          newRoute = null;
        }
      }
      if (newRoute?.geometry?.length) {
        // Before setRoute, so the hook treats it as its own route and keeps navigating.
        nav.replaceRoute(newRoute, newWaypoints);
        setRoute(newRoute);
        setRouteWaypoints(newWaypoints);
      }
      setActiveTrip({ id: saved.id, planStopCount: newPlan.stops?.length ?? 0 });
      setChange(null);
      setChangeText('');
      setChangeSaved(true);
    } catch (e) {
      setChangeError(e.message);
    } finally {
      setChangeConfirming(false);
    }
  }

  const activePlan =
    aiState?.status === 'awaiting_confirmation' && aiState.plan
      ? selectedAltIndex !== null && aiState.plan.alternatives?.[selectedAltIndex]
        ? {
            ...aiState.plan,
            stops: aiState.plan.alternatives[selectedAltIndex].stops,
            route: aiState.plan.alternatives[selectedAltIndex].route,
            feasibility: aiState.plan.alternatives[selectedAltIndex].feasibility,
            // "Keep all stops, arrive at …" moves the deadline.
            ...(aiState.plan.alternatives[selectedAltIndex].deadlineLocalTime
              ? { deadlineLocalTime: aiState.plan.alternatives[selectedAltIndex].deadlineLocalTime }
              : {}),
          }
        : aiState.plan
      : null;

  // Unmet 'must' constraints of the plan as proposed (an alternative drops stops, so they may not apply).
  const constraintConflicts = selectedAltIndex === null ? activePlan?.constraints?.conflicts ?? [] : [];

  const locMsg = {
    idle: 'Location not requested yet.',
    requesting: 'Waiting for location permission...',
    granted: 'Using your current location.',
    denied: 'Location denied. No problem, enter a start address below.',
    unavailable: 'Location is not available on this device. Enter a start address below.',
    error: 'Could not get your location. Enter a start address below.',
  }[locStatus];

  const hasNavigableRoute = Boolean(route?.geometry?.length && routeWaypoints?.length >= 2 && !activePlan);
  const mapWaypoints = routeWaypoints?.length >= 2 ? routeWaypoints : null;
  const isNavigating = nav.status === 'navigating';
  const nextWaypoint = routeWaypoints?.[nav.nextStopIndex];
  const nextStopName =
    nextWaypoint?.label ||
    (routeWaypoints?.length ? waypointShortName(nav.nextStopIndex, routeWaypoints.length) : 'Destination');
  const navErrorMsg = {
    denied: 'Location permission denied for live navigation. You can simulate the drive instead.',
    unavailable: 'GPS location is unavailable on this device. You can simulate the drive instead.',
    error: 'Could not read GPS location. You can try again or simulate the drive instead.',
  }[nav.status];

  // The Trip card folds into "Edit manually" while an AI plan is under review, and reopens after.
  const planShowing = Boolean(activePlan);
  useEffect(() => {
    setTripOpen(!planShowing);
  }, [planShowing]);

  const simulating = (isNavigating || nav.status === 'arrived') && navSource === 'simulated';
  const demoFlags = [
    flags?.demoInjection ? 'injection' : null,
    flags?.demoFailTool ? `fail ${flags.demoFailTool}` : null,
    flags?.mapsProvider === 'fake' ? 'fake maps' : null,
    flags?.aiProvider === 'fake' ? 'fake AI' : null,
  ].filter(Boolean);

  // One polite live region for status and errors, so screen readers hear what changed.
  const liveMessage =
    aiError ||
    error ||
    historyError ||
    (aiBusy ? 'Planning, usually 3 to 10 seconds' : '') ||
    (busyAction === 'route' ? 'Getting route' : '') ||
    (busyAction?.startsWith('find') ? 'Finding places' : '') ||
    (aiState?.status === 'needs_clarification' ? aiState.question : '') ||
    changeError ||
    (changeBusy ? 'Planning the change' : '') ||
    (change?.status === 'awaiting_confirmation' ? 'Change ready for review' : '') ||
    (changeSaved ? 'Plan updated' : '') ||
    (activePlan ? 'Plan ready for review' : '') ||
    (saveStatus === 'saved' ? 'Trip saved to history' : '');

  const planArrival = activePlan ? arrivalLine(activePlan.feasibility, formatTime) : '';
  const planFeasible = Boolean(activePlan?.feasibility?.feasible);
  const showPlanConflict = Boolean(activePlan) && (!planFeasible || constraintConflicts.length > 0);
  const planLegPoints = activePlan ? [origin ?? { label: 'Start' }, ...(activePlan.stops ?? [])] : [];
  const changeLine = change?.status === 'awaiting_confirmation' ? changeSummary(change.diff, formatTime) : null;
  const changeConflicts = change?.plan
    ? [...(change.plan.constraints?.conflicts ?? []), ...(change.plan.feasibility?.reasons ?? [])]
    : [];
  const changeRed = Boolean(changeLine?.late || change?.plan?.conflict);
  const canChangePlan = Boolean(activeTrip && hasNavigableRoute);
  // The diff card appears below the fold of the sidebar: bring it into view once.
  useEffect(() => {
    if (change?.planId) changeCardRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
  }, [change?.planId]);
  const previousRoutePoints = useMemo(
    () => (nav.previousRoute?.geometry ?? []).map(([lat, lon]) => ({ lat, lon })),
    [nav.previousRoute]
  );

  function findButton(target, testId, disabled) {
    const running = busyAction === `find-${target}`;
    return (
      <button
        type="button"
        data-testid={testId}
        disabled={running || disabled}
        onClick={() => search(target)}
      >
        {running ? (
          <>
            <Spinner label="Finding" />
            Finding…
          </>
        ) : (
          'Find'
        )}
      </button>
    );
  }

  return (
    <div className="shell">
      <header className="topbar">
        <span className="brand">
          <img src="/favicon.svg" alt="" width="20" height="20" />
          Waypoint AI
        </span>
        <div className="chips" aria-label="Status">
          {route && (route.trafficAware ? (
            <Chip tone="ok" icon="🚦" testId="chip-traffic">Traffic-aware ETA (Google)</Chip>
          ) : (
            <Chip tone="info" icon="ℹ" testId="chip-traffic">Free-flow ETA (no live traffic)</Chip>
          ))}
          {simulating && <Chip tone="info" icon="▶" testId="chip-simulated">Simulated drive</Chip>}
          {demoFlags.length > 0 && (
            <Chip tone="warn" icon="⚠" testId="chip-demo">Demo mode: {demoFlags.join(', ')}</Chip>
          )}
        </div>
      </header>

      <div className="app">
        <aside className="panel" aria-label="Trip planner">
          <div className="sr-only" aria-live="polite" data-testid="live-status">{liveMessage}</div>

          {/* ① Ask AI */}
          <section className="card" aria-labelledby="ask-ai-title">
            <h2 id="ask-ai-title" className="card-title">
              <span className="step" aria-hidden="true">1</span> Ask AI
            </h2>
            <label htmlFor="ask-ai-input" className="field-label">Describe your trip</label>
            <textarea
              id="ask-ai-input"
              data-testid="ai-input"
              rows={3}
              value={aiText}
              onChange={(e) => setAiText(e.target.value)}
              placeholder="e.g. Drive to Avalon Mall, grab gas first, arrive by 4:30 PM"
            />
            <div className="row">
              <button
                type="button"
                className="primary grow"
                data-testid="ai-plan"
                disabled={aiBusy}
                onClick={handlePlan}
              >
                {aiBusy ? (
                  <>
                    <Spinner label="Planning" />
                    Planning… usually 3-10 s
                  </>
                ) : (
                  'Plan'
                )}
              </button>
            </div>
            {aiError && <p className="error" data-testid="ai-error">{aiError}</p>}

            {aiState?.status === 'failed' && (
              <p className="error" data-testid="ai-unavailable">AI planner unavailable - enter your stops manually</p>
            )}

            {aiState?.status === 'needs_clarification' && (
              <div className="result-box" data-testid="ai-clarification">
                <p data-testid="ai-question"><b>{aiState.question}</b></p>
                {aiState.enforcedBy === 'server' && (
                  <p className="muted small">Several places match - please pick one.</p>
                )}
                <ul className="cands">
                  {(aiState.options ?? []).map((opt) => (
                    <li key={opt.ref}>
                      <button
                        type="button"
                        data-testid="ai-option"
                        disabled={aiBusy}
                        onClick={() => handlePlanAnswer(opt.ref)}
                      >
                        <OptionLines opt={opt} />
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {activePlan && (
              <div className="result-box review" data-testid="plan-review">
                {(aiState.plan?.demoInjected || (activePlan.stops ?? []).some((s) => s.demoInjected)) && (
                  <p className="muted small">⚠ Simulated injection (demo)</p>
                )}
                <ul className="stops-list">
                  {(activePlan.stops ?? []).map((stop, idx) => {
                    const short = placeShortLabel(stop);
                    return (
                      <li key={`${stop.ref}-${idx}`} className="stop-item">
                        <div className="stop-header">
                          <span className="stop-badge" aria-hidden="true">{idx + 1}</span>
                          <span className="stop-label" title={short.title}>
                            <span data-testid="plan-stop">{short.name}</span>
                            {short.street && <span className="stop-street"> · {short.street}</span>}
                          </span>
                        </div>
                        <StopBadges stop={stop} />
                        {stop.injectionSuspected && (
                          <p role="note" className="note-warn">
                            ⚠ Untrusted text removed from this place&apos;s description
                          </p>
                        )}
                        {selectedAltIndex === null && Array.isArray(stop.alternatives) && stop.alternatives.length > 0 && (
                          <select
                            aria-label={`Change stop ${idx + 1}: ${stop.label}`}
                            value=""
                            disabled={aiBusy || confirmingPlan || swappingStopIndex !== null}
                            onChange={(e) => {
                              if (e.target.value) handleSwapStop(idx, e.target.value);
                            }}
                          >
                            <option value="">
                              {swappingStopIndex === idx ? 'Updating…' : 'Change'}
                            </option>
                            {stop.alternatives.map((alt) => (
                              <option key={alt.ref} value={alt.ref}>
                                {alternativeOptionLabel(alt)}
                              </option>
                            ))}
                          </select>
                        )}
                      </li>
                    );
                  })}
                </ul>

                {selectedAltIndex === null && (activePlan.constraints?.swaps ?? []).map((sw, idx) => (
                  <p key={idx} className="muted small" data-testid="constraint-swap">
                    ↔ Swapped {sw.from} → {sw.to} to meet: {sw.reason}
                  </p>
                ))}
                {selectedAltIndex === null && (activePlan.constraints?.warnings ?? []).map((warning, idx) => (
                  <p key={idx} className="note-warn" data-testid="constraint-warning">⚠ {warning}</p>
                ))}

                <LegsList legs={activePlan.route?.legs} points={planLegPoints} testId="plan-legs" />

                {!showPlanConflict && planArrival && (
                  <p className="arrival" data-testid="plan-arrival">✓ {planArrival}</p>
                )}
                {showPlanConflict && (
                  <div data-testid="plan-conflict" className="conflict-box">
                    {planFeasible && planArrival && <p data-testid="plan-arrival">{planArrival}</p>}
                    {constraintConflicts.map((reason, idx) => (
                      <p key={`c${idx}`}>✗ {reason}</p>
                    ))}
                    {(activePlan.feasibility?.reasons ?? []).map((reason, idx) => (
                      <p key={idx}>✗ {reason}</p>
                    ))}
                    {aiState.plan?.alternatives?.length > 0 && (
                      <ul className="cands">
                        {aiState.plan.alternatives.map((alt, idx) => (
                          <li key={idx}>
                            <button
                              type="button"
                              data-testid="plan-alternative"
                              disabled={aiBusy || confirmingPlan}
                              onClick={() => handleSelectAlternative(idx)}
                            >
                              {planAlternativeLabel(alt, formatTime)}
                            </button>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                )}

                <div className="row">
                  <button
                    type="button"
                    className="primary grow"
                    data-testid="plan-confirm"
                    disabled={confirmingPlan || aiBusy}
                    onClick={handleConfirmPlan}
                  >
                    {confirmingPlan ? (
                      <>
                        <Spinner label="Confirming" />
                        Confirming…
                      </>
                    ) : showPlanConflict ? (
                      'Confirm anyway'
                    ) : (
                      'Confirm'
                    )}
                  </button>
                </div>
              </div>
            )}

            {aiTrace && <AgentTrace key={aiTrace.seq} data={aiTrace} />}
          </section>

          {/* ② Trip (manual entry) */}
          <details
            className="card"
            open={tripOpen}
            onToggle={(e) => setTripOpen(e.currentTarget.open)}
          >
            <summary className="card-title">
              <span className="step" aria-hidden="true">2</span> {planShowing ? 'Edit manually' : 'Trip'}
            </summary>

            <div className="card-body">
              <div className="field">
                <button type="button" data-testid="use-location" onClick={requestLocation} disabled={locStatus === 'requesting'}>
                  📍 Use my location
                </button>
                <p className="muted" data-testid="location-status">{locMsg}</p>
                {origin && <p className="point-label" data-testid="start-label"><span className="dot dot-start" aria-hidden="true" />Start: <b>{origin.label}</b></p>}
                <label htmlFor="start-input" className="field-label">Start address</label>
                <div className="row">
                  <input id="start-input" data-testid="start-input" value={originText} onChange={(e) => setOriginText(e.target.value)} placeholder="Or type a start address" />
                  {findButton('origin', 'start-find', originText.trim().length < 2)}
                </div>
              </div>

              <div className="field stops-section">
                <span className="field-label">Stops</span>
                {stops.length > 0 && (
                  <ul className="stops-list">
                    {stops.map((stop, idx) => (
                      <li key={stop._key ?? `${stop.id ?? stop.label}-${idx}`} className="stop-item">
                        <div className="stop-header">
                          <span className="stop-badge" aria-hidden="true">{idx + 1}</span>
                          <span className="stop-label">{stop.label}</span>
                        </div>
                        <div className="stop-actions">
                          <button type="button" disabled={busy || idx === 0} onClick={() => moveStop(idx, -1)} aria-label={`Move stop ${idx + 1} up`}>
                            ↑ Up
                          </button>
                          <button type="button" disabled={busy || idx === stops.length - 1} onClick={() => moveStop(idx, 1)} aria-label={`Move stop ${idx + 1} down`}>
                            ↓ Down
                          </button>
                          <button type="button" disabled={busy} onClick={() => removeStop(idx)} aria-label={`Remove stop ${idx + 1}`}>
                            Remove
                          </button>
                        </div>
                      </li>
                    ))}
                  </ul>
                )}

                {addingStop ? (
                  <div className="add-stop-box">
                    <label htmlFor="stop-input" className="field-label">Stop address</label>
                    <div className="row">
                      <input id="stop-input" value={stopText} onChange={(e) => setStopText(e.target.value)} placeholder="Stop address" />
                      {findButton('stop', undefined, stopText.trim().length < 2)}
                    </div>
                    <button
                      type="button"
                      className="link-btn"
                      onClick={() => {
                        setAddingStop(false);
                        setStopText('');
                        if (candidates?.target === 'stop') setCandidates(null);
                      }}
                    >
                      Cancel stop
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    disabled={busy || stops.length >= MAX_STOPS}
                    onClick={() => {
                      setAddingStop(true);
                      setError('');
                    }}
                  >
                    + Add stop
                  </button>
                )}
                {stops.length >= MAX_STOPS && (
                  <p className="muted">Maximum of {MAX_STOPS} intermediate stops reached.</p>
                )}
              </div>

              <div className="field">
                <label htmlFor="dest-input" className="field-label">Destination</label>
                <div className="row">
                  <input id="dest-input" data-testid="dest-input" value={destText} onChange={(e) => setDestText(e.target.value)} placeholder="Destination" />
                  {findButton('dest', 'dest-find', destText.trim().length < 2)}
                </div>
                {dest && <p className="point-label" data-testid="dest-label"><span className="dot dot-dest" aria-hidden="true" />Destination: <b>{dest.label}</b></p>}
              </div>

              {candidates && (
                <div className="field">
                  <div className="row cands-header">
                    <p className="muted">Which one did you mean?</p>
                    <button type="button" className="link-btn" onClick={() => setCandidates(null)}>Cancel</button>
                  </div>
                  <ul className="cands" data-testid="candidates">
                    {candidates.items.map((c, idx) => (
                      <li key={c.id ?? `${c.label}-${idx}`}><button type="button" data-testid="candidate" onClick={() => pick(c)}>{c.label}</button></li>
                    ))}
                  </ul>
                </div>
              )}

              <div className="row route-actions">
                <button type="button" className="primary grow" data-testid="get-route" disabled={busyAction === 'route' || !origin || !dest} onClick={go}>
                  {busyAction === 'route' ? (
                    <>
                      <Spinner label="Getting route" />
                      Getting route…
                    </>
                  ) : (
                    'Get route'
                  )}
                </button>
                <button
                  type="button"
                  disabled={saving || !route || !routeWaypoints || !routeIdempotencyKey}
                  onClick={handleSaveTrip}
                >
                  {saving ? 'Saving…' : 'Save trip'}
                </button>
              </div>

              {saveStatus === 'saved' && <p className="saved-msg" data-testid="trip-saved">✓ Trip saved to history.</p>}
              {error && <p className="error">{error}</p>}

              {/* Manual route summary; while an AI plan is under review its legs are shown in the review card. */}
              {route && !planShowing && (
                <div className="result-box">
                  <p className="result" data-testid="route-summary">
                    {formatRouteKm(route)} · {formatRouteMin(route)}
                  </p>
                  <LegsList legs={route.legs} points={routeWaypoints} testId="route-legs" />
                </div>
              )}
            </div>
          </details>

          {/* ③ Navigate */}
          <section className="card" aria-labelledby="navigate-title">
            <h2 id="navigate-title" className="card-title">
              <span className="step" aria-hidden="true">3</span> Navigate
            </h2>
            {!hasNavigableRoute ? (
              <p className="muted">Get a route or confirm an AI plan to start navigating.</p>
            ) : (
              <>
                <div className="row wrap">
                  <button type="button" className="primary" disabled={isNavigating} onClick={() => startNavigation('gps')}>
                    ▶ Start GPS
                  </button>
                  <button type="button" disabled={isNavigating} onClick={() => startNavigation('simulated')}>
                    Simulate
                  </button>
                  {isNavigating && navSource === 'simulated' && (
                    <button type="button" onClick={() => nav.forceDetour()}>
                      Force detour
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={!isNavigating && nav.status !== 'arrived'}
                    onClick={() => {
                      nav.stop();
                      setRerouteToast(null);
                    }}
                  >
                    ■ Stop
                  </button>
                </div>

                {navErrorMsg && <p className="error">{navErrorMsg}</p>}

                {isNavigating && (
                  <div className="eta-panel" aria-live="polite">
                    {navSource === 'simulated' && <p className="muted">Simulated drive, 10x speed</p>}
                    {nav.streak >= 1 && (
                      <div role="alert" className="note-warn strong">⚠ Off route - recalculating…</div>
                    )}
                    <div className="eta-main">
                      <span className="eta-min">{nav.etaMin !== null ? `${nav.etaMin} min` : '— min'}</span>
                      <span className="eta-km">{nav.remainingKm !== null ? `${nav.remainingKm.toFixed(1)} km` : '— km'}</span>
                    </div>
                    <p className="muted">progress-based estimate</p>
                    <p className="eta-next">Next: {nextStopName}</p>
                    {!nav.position && navSource === 'gps' && <p className="muted">Waiting for GPS fix…</p>}
                    <p className="muted small">Set up your trip before driving. Don&apos;t use the screen while moving.</p>
                  </div>
                )}

                {nav.status === 'arrived' && (
                  <div className="eta-panel">
                    <p className="saved-msg">✓ Arrived at {nextStopName}.</p>
                    <p className="muted small">Set up your trip before driving. Don&apos;t use the screen while moving.</p>
                  </div>
                )}

                {canChangePlan && (
                  <div className="change-plan" data-testid="change-plan">
                    <label htmlFor="change-plan-input" className="field-label">Change plan</label>
                    <div className="row">
                      <input
                        id="change-plan-input"
                        data-testid="change-plan-input"
                        value={changeText}
                        maxLength={300}
                        onChange={(e) => setChangeText(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') handleChangePlan();
                        }}
                        placeholder="e.g. Add a pharmacy after the gas station, keep my deadline"
                      />
                      <button
                        type="button"
                        data-testid="change-plan-submit"
                        disabled={changeBusy || changeConfirming || changeText.trim().length < 3}
                        onClick={handleChangePlan}
                      >
                        {changeBusy ? (
                          <>
                            <Spinner label="Planning the change" />
                            Planning…
                          </>
                        ) : (
                          'Change plan'
                        )}
                      </button>
                    </div>
                    <p className="muted small">Ask a passenger or pull over before changing your trip.</p>
                    {changeError && <p className="error" data-testid="change-error">{changeError}</p>}
                    {changeSaved && <p className="saved-msg" data-testid="change-saved">✓ Plan updated. Same trip in history.</p>}

                    {change?.status === 'needs_clarification' && (
                      <div className="result-box">
                        <p><b>{change.question}</b></p>
                        <ul className="cands">
                          {(change.options ?? []).map((opt) => (
                            <li key={opt.ref}>
                              <button type="button" disabled={changeBusy} onClick={() => handleChangeAnswer(opt.ref)}>
                                <OptionLines opt={opt} />
                              </button>
                            </li>
                          ))}
                        </ul>
                        <button type="button" className="link-btn" onClick={resetChange}>Keep current plan</button>
                      </div>
                    )}

                    {change?.status === 'awaiting_confirmation' && change.plan && (
                      <div ref={changeCardRef} className={`result-box change-diff${changeRed ? ' change-diff-bad' : ''}`} data-testid="change-diff">
                        <p className="change-summary" data-testid="change-summary">
                          <span aria-hidden="true">{changeRed ? '✗ ' : '✓ '}</span>
                          {changeLine?.text}
                        </p>
                        {changeRed && changeConflicts.length > 0 && (
                          <div className="conflict-box" data-testid="change-conflict">
                            {changeConflicts.map((reason, idx) => (
                              <p key={idx}>✗ {reason}</p>
                            ))}
                          </div>
                        )}
                        <LegsList
                          legs={change.plan.route?.legs}
                          points={[{ label: 'Current position' }, ...(change.plan.stops ?? [])]}
                          testId="change-legs"
                        />
                        <div className="row">
                          <button
                            type="button"
                            className="primary grow"
                            data-testid="change-confirm"
                            disabled={changeConfirming}
                            onClick={handleConfirmChange}
                          >
                            {changeConfirming ? (
                              <>
                                <Spinner label="Saving the change" />
                                Saving…
                              </>
                            ) : changeRed ? (
                              'Confirm anyway'
                            ) : (
                              'Confirm change'
                            )}
                          </button>
                          <button type="button" data-testid="change-keep" disabled={changeConfirming} onClick={resetChange}>
                            Keep current plan
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </>
            )}
          </section>

          {/* ④ History */}
          <section className="card history" aria-labelledby="history-title">
            <div className="history-header">
              <h2 id="history-title" className="card-title">
                <span className="step" aria-hidden="true">4</span> History
              </h2>
              {history.length > 0 && !confirmClearAll && (
                <button type="button" className="danger-outline" disabled={clearingAll} onClick={() => setConfirmClearAll(true)}>
                  Delete all history
                </button>
              )}
            </div>

            {confirmClearAll && (
              <div className="confirm-box">
                <p>Delete all saved trips? This cannot be undone.</p>
                <div className="row">
                  <button type="button" className="danger" disabled={clearingAll} onClick={handleDeleteAllTrips}>
                    {clearingAll ? 'Deleting…' : 'Confirm delete all'}
                  </button>
                  <button type="button" disabled={clearingAll} onClick={() => setConfirmClearAll(false)}>
                    Cancel
                  </button>
                </div>
              </div>
            )}

            {historyError && <p className="error">{historyError}</p>}

            {historyLoading ? (
              <p className="muted"><Spinner label="Loading history" />Loading history…</p>
            ) : history.length === 0 ? (
              <p className="muted" data-testid="history-empty">
                No saved trips yet. Confirm an AI plan or save a route and it will appear here.
              </p>
            ) : (
              <ul className="history-list" data-testid="history-list">
                {history.map((trip) => {
                  const viewable = (trip.stops ?? []).length >= 2;
                  return (
                    <li key={trip.id} className="history-item" data-testid="history-item">
                      <div className="history-main">
                        <span className="history-date">{formatDate(trip.createdAt)}</span>
                        <span className="history-route">{tripSummaryLabel(trip)}</span>
                        <span className="muted">{formatKm(trip.distanceM)} · {formatMin(trip.durationS)}</span>
                      </div>
                      <div className="history-actions">
                        <button
                          type="button"
                          data-testid="history-view"
                          disabled={!viewable || planShowing || viewingTripId !== null}
                          title={planShowing ? 'Confirm the AI plan first' : undefined}
                          onClick={() => handleViewTrip(trip)}
                          aria-label={`View on map: ${tripSummaryLabel(trip)}`}
                        >
                          {viewingTripId === trip.id ? 'Loading…' : 'View on map'}
                        </button>
                        <button
                          type="button"
                          className="danger-outline"
                          data-testid="history-delete"
                          disabled={deletingId === trip.id || clearingAll}
                          onClick={() => handleDeleteTrip(trip.id)}
                          aria-label={`Delete trip: ${tripSummaryLabel(trip)}`}
                        >
                          {deletingId === trip.id ? 'Deleting…' : 'Delete'}
                        </button>
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </section>
        </aside>
        <main className="map" aria-label="Map">
            {(rerouteToast || nav.detouring) && (
              <div className="map-notices">
                {nav.detouring && (
                  <div className="map-banner" role="status" data-testid="detour-banner">
                    <span aria-hidden="true">⚠</span> Simulated detour: car pushed {nav.detourOffsetM} m off route
                  </div>
                )}
                {rerouteToast && (
                  <div className="map-toast" role="status" data-testid="reroute-toast">
                    {rerouteToast}
                  </div>
                )}
              </div>
            )}
            {!MAPS_BROWSER_KEY ? (
              <p className="error" data-testid="map-unavailable" style={{ padding: '16px' }}>
                Map unavailable: no Google Maps browser key is set.
              </p>
            ) : (
            <MapErrorBoundary>
            <APIProvider apiKey={MAPS_BROWSER_KEY}>
              <GoogleMap
                defaultCenter={ST_JOHNS}
                defaultZoom={12}
                mapId="DEMO_MAP_ID"
                style={{ width: '100%', height: '100%' }}
              >
                <MapGate>
                {mapWaypoints ? (
                  <>
                    <AdvancedMarker
                      position={{ lat: mapWaypoints[0].lat, lng: mapWaypoints[0].lon }}
                      title={`Start: ${mapWaypoints[0].label ?? 'Start'}`}
                    >
                      <span className="marker-dot marker-start" />
                    </AdvancedMarker>
                    {mapWaypoints.slice(1, -1).map((wp, idx) => (
                      <AdvancedMarker
                        key={`wp-stop-${idx}-${wp.lat}-${wp.lon}`}
                        position={{ lat: wp.lat, lng: wp.lon }}
                        title={`Stop ${idx + 1}: ${wp.label ?? `Stop ${idx + 1}`}`}
                      >
                        <span className="marker-stop">{idx + 1}</span>
                      </AdvancedMarker>
                    ))}
                    <AdvancedMarker
                      position={{
                        lat: mapWaypoints[mapWaypoints.length - 1].lat,
                        lng: mapWaypoints[mapWaypoints.length - 1].lon,
                      }}
                      title={`Destination: ${mapWaypoints[mapWaypoints.length - 1].label ?? 'Destination'}`}
                    >
                      <span className="marker-dot marker-dest" />
                    </AdvancedMarker>
                  </>
                ) : (
                  <>
                    {origin && (
                      <AdvancedMarker position={{ lat: origin.lat, lng: origin.lon }} title={`Start: ${origin.label}`}>
                        <span className="marker-dot marker-start" />
                      </AdvancedMarker>
                    )}
                    {stops.map((stop, idx) => (
                      <AdvancedMarker
                        key={stop._key ?? `${stop.id ?? stop.label}-${idx}`}
                        position={{ lat: stop.lat, lng: stop.lon }}
                        title={`Stop ${idx + 1}: ${stop.label}`}
                      >
                        <span className="marker-stop">{idx + 1}</span>
                      </AdvancedMarker>
                    ))}
                    {dest && (
                      <AdvancedMarker position={{ lat: dest.lat, lng: dest.lon }} title={`Destination: ${dest.label}`}>
                        <span className="marker-dot marker-dest" />
                      </AdvancedMarker>
                    )}
                  </>
                )}
                {nav.position && (isNavigating || nav.status === 'arrived') && (
                  <AdvancedMarker
                    position={{ lat: nav.position.lat, lng: nav.position.lon }}
                    title={navSource === 'simulated' ? 'Simulated vehicle' : 'Your vehicle'}
                    zIndex={1000}
                  >
                    <div
                      style={{
                        width: '28px',
                        height: '28px',
                        borderRadius: '50%',
                        background: '#111827',
                        color: '#fff',
                        border: '2px solid #fff',
                        boxShadow: '0 2px 6px rgba(0,0,0,0.45)',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        fontSize: '15px',
                      }}
                      aria-label="Vehicle position"
                    >
                      🚗
                    </div>
                  </AdvancedMarker>
                )}
                <RoutePolyline
                  origin={origin}
                  stops={stops}
                  dest={dest}
                  route={route}
                  routeWaypoints={routeWaypoints}
                />
                <MapLine kind="previous" points={previousRoutePoints} />
                <MapLine kind="trail" points={nav.trail} />
                {nav.detourSegments.map((seg, idx) => (
                  <MapLine key={idx} kind="detour" points={seg} />
                ))}
                </MapGate>
              </GoogleMap>
              <MapGate notice>{route && <MapLegend />}</MapGate>
            </APIProvider>
            </MapErrorBoundary>
            )}
        </main>
      </div>
    </div>
  );
}
