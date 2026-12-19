import express from 'express';
import helmet from 'helmet';
import cors from 'cors';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { maps } from './providers/maps/index.js';
import { pool } from './db/pool.js';
import * as defaultTripsRepo from './db/trips.js';
import { createRequireSession, createSessionHandler, defaultSessionStore } from './auth.js';
import { config } from './config.js';
import { ProviderError } from './errors.js';

const latLon = z.object({
  lat: z.number().min(-90).max(90),
  lon: z.number().min(-180).max(180),
});
const geocodeBody = z.object({
  text: z.string().trim().min(2).max(200),
  focus: latLon.optional(),
});
const routeBody = z.object({
  waypoints: z.array(latLon).min(2).max(10),
});
const nearbyBody = z.object({
  lat: z.number().min(-90).max(90),
  lon: z.number().min(-180).max(180),
  includedTypes: z.array(z.string().regex(/^[a-z_]+$/)).min(1).max(3),
  radiusM: z.number().min(100).max(50000).default(5000),
});
const idempotencyKeyHeader = z.string().trim().min(8).max(100);
const uuidParam = z.string().uuid();
const stopSchema = z.object({
  label: z.string().trim().min(1).max(300),
  lat: z.number().min(-90).max(90),
  lon: z.number().min(-180).max(180),
  provider: z.string().trim().min(1).max(50),
  providerPlaceId: z.string().max(200).nullable().optional(),
  source: z.enum(['provider', 'user_entered']),
});
const createTripBody = z.object({
  rawRequest: z.string().max(2000).nullable().optional(),
  plan: z.unknown().nullable().optional(),
  stops: z.array(stopSchema).min(2).max(10),
  distanceM: z.number().int().nonnegative().nullable().optional(),
  durationS: z.number().int().nonnegative().nullable().optional(),
});

const ah = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

// Dependencies are injectable so tests never hit the real API or DB.
export function createApp({
  mapsProvider = maps,
  tripsRepo = defaultTripsRepo,
  sessionStore = defaultSessionStore,
} = {}) {
  const app = express();
  app.use(helmet());
  app.use(cors({ origin: config.CLIENT_ORIGIN }));
  app.use(express.json({ limit: '10kb' }));
  app.use('/api', rateLimit({ windowMs: 60_000, limit: 60, standardHeaders: true, legacyHeaders: false }));

  const requireSession = createRequireSession((tokenHash) => sessionStore.findActiveSession(tokenHash));

  app.get('/api/health', (_req, res) => res.json({ status: 'ok' }));

  app.get('/api/health/db', async (_req, res) => {
    try {
      await pool.query('SELECT 1');
      res.json({ status: 'ok' });
    } catch {
      res.status(503).json({ error: { code: 'DB_UNAVAILABLE', message: 'Database is unavailable.' } });
    }
  });

  app.post('/api/session', createSessionHandler(sessionStore));

  app.post('/api/geocode', requireSession, ah(async (req, res) => {
    const { text, focus } = geocodeBody.parse(req.body);
    res.json({ places: await mapsProvider.geocode(text, focus) });
  }));

  app.post('/api/route', requireSession, ah(async (req, res) => {
    const { waypoints } = routeBody.parse(req.body);
    res.json({ route: await mapsProvider.route(waypoints) });
  }));

  app.post('/api/places/nearby', requireSession, ah(async (req, res) => {
    const { lat, lon, includedTypes, radiusM } = nearbyBody.parse(req.body);
    res.json({ places: await mapsProvider.searchNearby({ lat, lon }, { includedTypes, radiusM }) });
  }));

  app.post('/api/trips', requireSession, ah(async (req, res) => {
    const idempotencyKey = idempotencyKeyHeader.parse(req.get('Idempotency-Key'));
    const body = createTripBody.parse(req.body);
    const trip = await tripsRepo.createTrip({
      userId: req.userId,
      idempotencyKey,
      rawRequest: body.rawRequest ?? null,
      plan: body.plan ?? null,
      stops: body.stops,
      distanceM: body.distanceM ?? null,
      durationS: body.durationS ?? null,
    });
    res.status(201).json({ trip });
  }));

  app.get('/api/trips', requireSession, ah(async (req, res) => {
    res.json({ trips: await tripsRepo.listTrips(req.userId) });
  }));

  app.get('/api/trips/:id', requireSession, ah(async (req, res) => {
    const id = uuidParam.parse(req.params.id);
    const trip = await tripsRepo.getTrip(req.userId, id);
    if (!trip) {
      return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Trip not found.' } });
    }
    return res.json({ trip });
  }));

  app.delete('/api/trips/:id', requireSession, ah(async (req, res) => {
    const id = uuidParam.parse(req.params.id);
    const deleted = await tripsRepo.deleteTrip(req.userId, id);
    if (!deleted) {
      return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Trip not found.' } });
    }
    return res.status(204).end();
  }));

  app.delete('/api/trips', requireSession, ah(async (req, res) => {
    const deleted = await tripsRepo.deleteAllTrips(req.userId);
    res.json({ deleted });
  }));

  // eslint-disable-next-line no-unused-vars
  app.use((err, _req, res, _next) => {
    if (err instanceof z.ZodError) {
      return res.status(400).json({
        error: { code: 'VALIDATION', message: 'Invalid request.', details: err.issues.map((i) => `${i.path.join('.')}: ${i.message}`) },
      });
    }
    if (err.type === 'entity.parse.failed') {
      return res.status(400).json({ error: { code: 'BAD_JSON', message: 'Malformed JSON body.' } });
    }
    if (err instanceof ProviderError) {
      return res.status(err.status).json({ error: { code: err.code, message: err.message } });
    }
    console.error(err); // Day 4: replace with redacted structured logger
    res.status(500).json({ error: { code: 'INTERNAL', message: 'Something went wrong.' } });
  });

  return app;
}
