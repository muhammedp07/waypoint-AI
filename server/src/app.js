import express from 'express';
import helmet from 'helmet';
import cors from 'cors';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { maps } from './providers/maps/index.js';
import { pool } from './db/pool.js';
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

const ah = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

// mapsProvider is injectable so tests never hit the real API.
export function createApp({ mapsProvider = maps } = {}) {
  const app = express();
  app.use(helmet());
  app.use(cors({ origin: config.CLIENT_ORIGIN }));
  app.use(express.json({ limit: '10kb' }));
  app.use('/api', rateLimit({ windowMs: 60_000, limit: 60, standardHeaders: true, legacyHeaders: false }));

  app.get('/api/health', (_req, res) => res.json({ status: 'ok' }));

  app.get('/api/health/db', async (_req, res) => {
    try {
      await pool.query('SELECT 1');
      res.json({ status: 'ok' });
    } catch {
      res.status(503).json({ error: { code: 'DB_UNAVAILABLE', message: 'Database is unavailable.' } });
    }
  });

  app.post('/api/geocode', ah(async (req, res) => {
    const { text, focus } = geocodeBody.parse(req.body);
    res.json({ places: await mapsProvider.geocode(text, focus) });
  }));

  app.post('/api/route', ah(async (req, res) => {
    const { waypoints } = routeBody.parse(req.body);
    res.json({ route: await mapsProvider.route(waypoints) });
  }));

  app.post('/api/places/nearby', ah(async (req, res) => {
    const { lat, lon, includedTypes, radiusM } = nearbyBody.parse(req.body);
    res.json({ places: await mapsProvider.searchNearby({ lat, lon }, { includedTypes, radiusM }) });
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
