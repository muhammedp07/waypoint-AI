const TOKEN_KEY = 'hariat_token';

let sessionPromise = null;

function getToken() {
  return localStorage.getItem(TOKEN_KEY);
}

function setToken(token) {
  localStorage.setItem(TOKEN_KEY, token);
}

function clearToken() {
  localStorage.removeItem(TOKEN_KEY);
}

async function createSession() {
  if (sessionPromise) return sessionPromise;
  sessionPromise = (async () => {
    const res = await fetch('/api/session', { method: 'POST' });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data?.token) {
      throw new Error(data?.error?.message ?? `Failed to create session (${res.status})`);
    }
    setToken(data.token);
    return data.token;
  })().finally(() => {
    sessionPromise = null;
  });
  return sessionPromise;
}

export async function ensureSession() {
  const existing = getToken();
  if (existing) return existing;
  return createSession();
}

async function refreshSession(failedToken) {
  const current = getToken();
  if (current && current !== failedToken) return current;
  clearToken();
  return createSession();
}

async function request(path, { method = 'GET', body, headers = {} } = {}, retried = false) {
  const token = await ensureSession();
  const reqHeaders = {
    Authorization: `Bearer ${token}`,
    ...headers,
  };
  if (body !== undefined) {
    reqHeaders['Content-Type'] = 'application/json';
  }

  const res = await fetch(`/api${path}`, {
    method,
    headers: reqHeaders,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });

  if (res.status === 401 && !retried) {
    await refreshSession(token);
    return request(path, { method, body, headers }, true);
  }

  if (res.status === 204) return null;

  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(data?.error?.message ?? `Request failed (${res.status})`);
  return data;
}

export const geocode = (text, focus) =>
  request('/geocode', {
    method: 'POST',
    body: { text, focus: focus ? { lat: focus.lat, lon: focus.lon } : undefined },
  }).then((d) => d.places);

export const getRoute = (waypoints) =>
  request('/route', {
    method: 'POST',
    body: { waypoints: waypoints.map(({ lat, lon }) => ({ lat, lon })) },
  }).then((d) => d.route);

export const saveTrip = (trip, idempotencyKey) =>
  request('/trips', {
    method: 'POST',
    headers: { 'Idempotency-Key': idempotencyKey },
    body: trip,
  }).then((d) => d.trip);

export const listTrips = () =>
  request('/trips').then((d) => d.trips);

export const getTrip = (id) =>
  request(`/trips/${id}`).then((d) => d.trip);

export const deleteTrip = (id) =>
  request(`/trips/${id}`, { method: 'DELETE' });

export const deleteAllTrips = () =>
  request('/trips', { method: 'DELETE' }).then((d) => d.deleted);

// Public: which demo modes / providers are active, for the header chips. Null if unreachable.
export async function getHealthFlags() {
  try {
    const res = await fetch('/api/health/flags');
    return res.ok ? await res.json() : null;
  } catch {
    return null;
  }
}
