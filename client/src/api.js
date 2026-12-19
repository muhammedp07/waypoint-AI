async function post(path, body) {
  const res = await fetch(`/api${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(data?.error?.message ?? `Request failed (${res.status})`);
  return data;
}

export const geocode = (text, focus) =>
  post('/geocode', { text, focus: focus ? { lat: focus.lat, lon: focus.lon } : undefined }).then((d) => d.places);

export const getRoute = (waypoints) =>
  post('/route', { waypoints: waypoints.map(({ lat, lon }) => ({ lat, lon })) }).then((d) => d.route);
