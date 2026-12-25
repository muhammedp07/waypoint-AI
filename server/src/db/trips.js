import { pool } from './pool.js';

function mapStop(row) {
  return {
    id: row.id,
    tripId: row.trip_id,
    position: row.position,
    label: row.label,
    lat: row.lat,
    lon: row.lon,
    provider: row.provider,
    providerPlaceId: row.provider_place_id,
    source: row.source,
  };
}

function mapTrip(row, stops) {
  const trip = {
    id: row.id,
    userId: row.user_id,
    idempotencyKey: row.idempotency_key,
    rawRequest: row.raw_request,
    status: row.status,
    plan: row.plan,
    deadlineAt: row.deadline_at,
    distanceM: row.distance_m,
    durationS: row.duration_s,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
  if (stops !== undefined) {
    trip.stops = stops;
  }
  return trip;
}

async function fetchStopsForTrip(db, userId, tripId) {
  const { rows } = await db.query(
    `SELECT s.id, s.trip_id, s.position, s.label, s.lat, s.lon, s.provider, s.provider_place_id, s.source
     FROM stops s
     JOIN trips t ON t.id = s.trip_id
     WHERE s.trip_id = $1 AND t.user_id = $2
     ORDER BY s.position ASC`,
    [tripId, userId]
  );
  return rows.map(mapStop);
}

export async function createTrip({
  userId,
  idempotencyKey,
  rawRequest = null,
  plan = null,
  stops = [],
  distanceM = null,
  durationS = null,
}) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const insertResult = await client.query(
      `INSERT INTO trips (user_id, idempotency_key, raw_request, plan, distance_m, duration_s)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (user_id, idempotency_key) DO NOTHING
       RETURNING id, user_id, idempotency_key, raw_request, status, plan, deadline_at, distance_m, duration_s, created_at, updated_at`,
      [
        userId,
        idempotencyKey,
        rawRequest,
        plan == null ? null : JSON.stringify(plan),
        distanceM,
        durationS,
      ]
    );

    if (insertResult.rows.length === 0) {
      const existingResult = await client.query(
        `SELECT id, user_id, idempotency_key, raw_request, status, plan, deadline_at, distance_m, duration_s, created_at, updated_at
         FROM trips
         WHERE user_id = $1 AND idempotency_key = $2`,
        [userId, idempotencyKey]
      );
      const existingRow = existingResult.rows[0];
      const existingStops = await fetchStopsForTrip(client, userId, existingRow.id);
      await client.query('COMMIT');
      return mapTrip(existingRow, existingStops);
    }

    const tripRow = insertResult.rows[0];
    const insertedStops = [];
    for (let i = 0; i < stops.length; i += 1) {
      const stop = stops[i];
      const stopResult = await client.query(
        `INSERT INTO stops (trip_id, position, label, lat, lon, provider, provider_place_id, source)
         SELECT t.id, $3, $4, $5, $6, $7, $8, $9
         FROM trips t
         WHERE t.id = $1 AND t.user_id = $2
         RETURNING id, trip_id, position, label, lat, lon, provider, provider_place_id, source`,
        [
          tripRow.id,
          userId,
          i,
          stop.label,
          stop.lat,
          stop.lon,
          stop.provider,
          stop.providerPlaceId ?? null,
          stop.source,
        ]
      );
      insertedStops.push(mapStop(stopResult.rows[0]));
    }

    await client.query('COMMIT');
    return mapTrip(tripRow, insertedStops);
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

// Mid-trip change: new plan, totals and stops for an existing trip, in one transaction.
// Returns null when the trip does not exist or belongs to another user.
export async function updateTrip(userId, tripId, { plan = null, stops = [], distanceM = null, durationS = null }) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const updated = await client.query(
      `UPDATE trips
       SET plan = $3, distance_m = $4, duration_s = $5, updated_at = now()
       WHERE id = $1 AND user_id = $2
       RETURNING id, user_id, idempotency_key, raw_request, status, plan, deadline_at, distance_m, duration_s, created_at, updated_at`,
      [tripId, userId, plan == null ? null : JSON.stringify(plan), distanceM, durationS]
    );
    if (updated.rows.length === 0) {
      await client.query('ROLLBACK');
      return null;
    }
    await client.query('DELETE FROM stops WHERE trip_id = $1', [tripId]);
    const insertedStops = [];
    for (let i = 0; i < stops.length; i += 1) {
      const stop = stops[i];
      const stopResult = await client.query(
        `INSERT INTO stops (trip_id, position, label, lat, lon, provider, provider_place_id, source)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         RETURNING id, trip_id, position, label, lat, lon, provider, provider_place_id, source`,
        [tripId, i, stop.label, stop.lat, stop.lon, stop.provider, stop.providerPlaceId ?? null, stop.source]
      );
      insertedStops.push(mapStop(stopResult.rows[0]));
    }
    await client.query('COMMIT');
    return mapTrip(updated.rows[0], insertedStops);
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

export async function listTrips(userId) {
  const { rows } = await pool.query(
    `SELECT id, user_id, idempotency_key, raw_request, status, plan, deadline_at, distance_m, duration_s, created_at, updated_at
     FROM trips
     WHERE user_id = $1
     ORDER BY created_at DESC`,
    [userId]
  );
  return rows.map((row) => mapTrip(row));
}

export async function getTrip(userId, id) {
  const { rows } = await pool.query(
    `SELECT id, user_id, idempotency_key, raw_request, status, plan, deadline_at, distance_m, duration_s, created_at, updated_at
     FROM trips
     WHERE user_id = $1 AND id = $2`,
    [userId, id]
  );
  if (rows.length === 0) return null;
  const stops = await fetchStopsForTrip(pool, userId, rows[0].id);
  return mapTrip(rows[0], stops);
}

export async function deleteTrip(userId, id) {
  const { rows } = await pool.query(
    `DELETE FROM trips
     WHERE user_id = $1 AND id = $2
     RETURNING id`,
    [userId, id]
  );
  return rows.length > 0;
}

export async function deleteAllTrips(userId) {
  const { rowCount } = await pool.query(
    `DELETE FROM trips
     WHERE user_id = $1`,
    [userId]
  );
  return rowCount;
}
