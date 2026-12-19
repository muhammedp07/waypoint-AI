import { useEffect, useRef, useState } from 'react';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import { geocode, getRoute } from './api.js';

const ST_JOHNS = [47.5615, -52.7126];

export default function App() {
  const mapEl = useRef(null);
  const map = useRef(null);
  const layers = useRef({});

  const [locStatus, setLocStatus] = useState('idle'); // idle|requesting|granted|denied|unavailable|error
  const [origin, setOrigin] = useState(null);
  const [dest, setDest] = useState(null);
  const [originText, setOriginText] = useState('');
  const [destText, setDestText] = useState('');
  const [candidates, setCandidates] = useState(null); // { target, items }
  const [route, setRoute] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (map.current) return;
    map.current = L.map(mapEl.current).setView(ST_JOHNS, 12);
    L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19,
      attribution: '&copy; OpenStreetMap contributors',
    }).addTo(map.current);
    return () => {
      map.current?.remove();
      map.current = null;
    };
  }, []);

  useEffect(() => {
    const m = map.current;
    if (!m) return;
    Object.values(layers.current).forEach((l) => m.removeLayer(l));
    layers.current = {};
    const pts = [];
    if (origin) {
      layers.current.origin = L.circleMarker([origin.lat, origin.lon], { radius: 8, color: '#2563eb' })
        .addTo(m).bindTooltip('Start');
      pts.push([origin.lat, origin.lon]);
    }
    if (dest) {
      layers.current.dest = L.circleMarker([dest.lat, dest.lon], { radius: 8, color: '#dc2626' })
        .addTo(m).bindTooltip('Destination');
      pts.push([dest.lat, dest.lon]);
    }
    if (route) {
      layers.current.line = L.polyline(route.geometry, { weight: 5 }).addTo(m);
      m.fitBounds(layers.current.line.getBounds(), { padding: [30, 30] });
    } else if (pts.length) {
      m.fitBounds(pts, { maxZoom: 14, padding: [30, 30] });
    }
  }, [origin, dest, route]);

  function requestLocation() {
    if (!('geolocation' in navigator)) return setLocStatus('unavailable');
    setLocStatus('requesting');
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        setOrigin({ lat: pos.coords.latitude, lon: pos.coords.longitude, label: 'My location' });
        setLocStatus('granted');
        setRoute(null);
      },
      (err) => setLocStatus(err.code === err.PERMISSION_DENIED ? 'denied' : 'error'),
      { enableHighAccuracy: false, timeout: 10000, maximumAge: 60000 }
    );
  }

  async function search(target) {
    const text = target === 'origin' ? originText : destText;
    setError('');
    setCandidates(null);
    setBusy(true);
    try {
      const items = await geocode(text, origin);
      if (!items.length) setError('No matching places found. Try a more specific address.');
      else setCandidates({ target, items });
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }

  function pick(item) {
    if (candidates.target === 'origin') setOrigin(item);
    else setDest(item);
    setRoute(null);
    setCandidates(null);
  }

  async function go() {
    setError('');
    setBusy(true);
    try {
      setRoute(await getRoute([origin, dest]));
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }

  const locMsg = {
    idle: 'Location not requested yet.',
    requesting: 'Waiting for location permission...',
    granted: 'Using your current location.',
    denied: 'Location denied. No problem, enter a start address below.',
    unavailable: 'Location is not available on this device. Enter a start address below.',
    error: 'Could not get your location. Enter a start address below.',
  }[locStatus];

  return (
    <div className="app">
      <aside className="panel">
        <h1>Hariat Nav</h1>

        <section>
          <button onClick={requestLocation} disabled={locStatus === 'requesting'}>Use my location</button>
          <p className="muted">{locMsg}</p>
          {origin && <p>Start: <b>{origin.label}</b></p>}
          <div className="row">
            <input value={originText} onChange={(e) => setOriginText(e.target.value)} placeholder="Or type a start address" />
            <button disabled={busy || originText.trim().length < 2} onClick={() => search('origin')}>Find</button>
          </div>
        </section>

        <section>
          <div className="row">
            <input value={destText} onChange={(e) => setDestText(e.target.value)} placeholder="Destination" />
            <button disabled={busy || destText.trim().length < 2} onClick={() => search('dest')}>Find</button>
          </div>
          {dest && <p>Destination: <b>{dest.label}</b></p>}
        </section>

        {candidates && (
          <section>
            <p className="muted">Which one did you mean?</p>
            <ul className="cands">
              {candidates.items.map((c) => (
                <li key={c.id ?? c.label}><button onClick={() => pick(c)}>{c.label}</button></li>
              ))}
            </ul>
          </section>
        )}

        <button className="primary" disabled={busy || !origin || !dest} onClick={go}>Get route</button>

        {route && (
          <p className="result">
            {(route.distanceM / 1000).toFixed(1)} km · {Math.round(route.durationS / 60)} min
            <br /><span className="muted">Free-flow estimate. No live traffic data.</span>
          </p>
        )}
        {error && <p className="error">{error}</p>}
      </aside>
      <div ref={mapEl} className="map" />
    </div>
  );
}
