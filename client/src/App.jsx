import { useEffect, useState } from 'react';
import { APIProvider, Map, AdvancedMarker, useMap } from '@vis.gl/react-google-maps';
import { geocode, getRoute } from './api.js';

const ST_JOHNS = { lat: 47.5615, lng: -52.7126 };

function RoutePolyline({ origin, dest, route }) {
  const map = useMap();

  useEffect(() => {
    if (!map) return;

    let line;
    if (route?.geometry?.length) {
      const path = route.geometry.map(([lat, lng]) => ({ lat, lng }));
      line = new google.maps.Polyline({
        path,
        strokeColor: '#2563eb',
        strokeWeight: 5,
        map,
      });
      const bounds = new google.maps.LatLngBounds();
      path.forEach((pt) => bounds.extend(pt));
      map.fitBounds(bounds, 30);
    } else if (origin || dest) {
      const bounds = new google.maps.LatLngBounds();
      if (origin) bounds.extend({ lat: origin.lat, lng: origin.lon });
      if (dest) bounds.extend({ lat: dest.lat, lng: dest.lon });
      if (origin && dest) {
        map.fitBounds(bounds, 30);
      } else {
        const pt = origin ?? dest;
        map.panTo({ lat: pt.lat, lng: pt.lon });
        map.setZoom(14);
      }
    }

    return () => {
      line?.setMap(null);
    };
  }, [map, origin, dest, route]);

  return null;
}

export default function App() {
  const [locStatus, setLocStatus] = useState('idle'); // idle|requesting|granted|denied|unavailable|error
  const [origin, setOrigin] = useState(null);
  const [dest, setDest] = useState(null);
  const [originText, setOriginText] = useState('');
  const [destText, setDestText] = useState('');
  const [candidates, setCandidates] = useState(null); // { target, items }
  const [route, setRoute] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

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
            <br />
            <span className="muted">
              {route.trafficAware ? 'Traffic-aware estimate (Google Routes)' : 'Free-flow estimate. No live traffic data.'}
            </span>
          </p>
        )}
        {error && <p className="error">{error}</p>}
      </aside>
      <div className="map">
        <APIProvider apiKey={import.meta.env.VITE_GOOGLE_MAPS_BROWSER_KEY}>
          <Map
            defaultCenter={ST_JOHNS}
            defaultZoom={12}
            mapId="DEMO_MAP_ID"
            style={{ width: '100%', height: '100%' }}
          >
            {origin && (
              <AdvancedMarker position={{ lat: origin.lat, lng: origin.lon }} title="Start">
                <span
                  style={{
                    display: 'block',
                    width: 16,
                    height: 16,
                    borderRadius: '50%',
                    background: '#2563eb',
                    border: '2px solid #fff',
                    boxShadow: '0 1px 4px rgba(0,0,0,0.4)',
                  }}
                />
              </AdvancedMarker>
            )}
            {dest && (
              <AdvancedMarker position={{ lat: dest.lat, lng: dest.lon }} title="Destination">
                <span
                  style={{
                    display: 'block',
                    width: 16,
                    height: 16,
                    borderRadius: '50%',
                    background: '#dc2626',
                    border: '2px solid #fff',
                    boxShadow: '0 1px 4px rgba(0,0,0,0.4)',
                  }}
                />
              </AdvancedMarker>
            )}
            <RoutePolyline origin={origin} dest={dest} route={route} />
          </Map>
        </APIProvider>
      </div>
    </div>
  );
}
