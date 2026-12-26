import crypto from 'node:crypto';
import express from 'express';
import helmet from 'helmet';
import cors from 'cors';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { demoInjection, maps } from './providers/maps/index.js';
import { pool } from './db/pool.js';
import * as defaultTripsRepo from './db/trips.js';
import * as defaultEventsRepo from './db/events.js';
import { summarizeEvents } from './observability/stats.js';
import { createRequireSession, createSessionHandler, defaultSessionStore } from './auth.js';
import { config } from './config.js';
import { ProviderError } from './errors.js';
import { createGeminiAdapter } from './ai/gemini.js';
import { createFakeModel } from './ai/fakeModel.js';
import { withDemoFailure } from './ai/demoFailure.js';
import { createTrace, feasibilitySummary, routeSummary } from './ai/trace.js';
import { buildToolRegistry } from './ai/tools.js';
import * as plannerPrompt from './ai/prompts/planner.v3.js';
import { createPlanner } from './ai/planner.js';
import { deadlineFromLocal, evaluatePlan } from './planning/feasibility.js';
import { annotateStops } from './planning/constraints.js';
import { buildModifyInput, CURRENT_POSITION_LABEL, factsForPlan, MODIFY_NOTE, planDiff } from './planning/modify.js';
import { redact } from './security/redact.js';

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
const planIdParam = z.string().min(1).max(100);
const planBody = z.object({
  text: z.string().trim().min(3).max(500),
  origin: latLon.extend({ label: z.string().max(300).optional() }),
  clientNowIso: z.string().min(1).max(60),
});
const planAnswerBody = z
  .object({
    ref: z.string().trim().min(1).max(50).optional(),
    text: z.string().trim().min(1).max(500).optional(),
  })
  .refine((b) => Boolean(b.ref || b.text), { message: 'Either ref or text is required.' });
const planConfirmBody = z
  .object({
    alternativeIndex: z.number().int().nonnegative().optional(),
  })
  .optional();
const modifyBody = z.object({
  text: z.string().trim().min(3).max(300),
  currentPosition: latLon,
  clientNowIso: z.string().min(1).max(60),
  // Plan stops already reached on this drive (the client's navigation knows); they are not re-planned.
  visitedStops: z.number().int().min(0).max(10).optional(),
});
const planSwapBody = z.object({
  stopIndex: z.number().int().nonnegative(),
  ref: z.string().trim().min(1).max(50),
});

const PENDING_PLAN_TTL_MS = 15 * 60 * 1000;

export function createPendingStore({ ttlMs = PENDING_PLAN_TTL_MS } = {}) {
  const entries = new Map();

  function prune() {
    const now = Date.now();
    for (const [k, v] of entries.entries()) {
      if (v.expiresAt <= now) entries.delete(k);
    }
  }

  return {
    set(planId, entry) {
      prune();
      entries.set(planId, { ...entry, expiresAt: Date.now() + ttlMs });
    },
    get(planId) {
      prune();
      return entries.get(planId) ?? null;
    },
    delete(planId) {
      return entries.delete(planId);
    },
  };
}

function createDefaultModel() {
  if (config.AI_PROVIDER === 'fake') {
    console.log('[fake] AI provider in use');
    return createFakeModel();
  }
  if (!config.GEMINI_API_KEY || !config.GEMINI_MODEL) return null;
  return createGeminiAdapter({
    apiKey: config.GEMINI_API_KEY,
    model: config.GEMINI_MODEL,
    timeoutMs: config.AI_TIMEOUT_MS,
  });
}

// What the client may show as honesty chips. Only these four fields; never keys, URLs or other config.
export function defaultHealthFlags({ customPlanner = false } = {}) {
  const tools = buildToolRegistry({ maps });
  return {
    demoInjection,
    // Only reported when it is actually applied (known tool, default planner).
    demoFailTool: !customPlanner && config.DEMO_FAIL_TOOL && tools.has(config.DEMO_FAIL_TOOL) ? config.DEMO_FAIL_TOOL : null,
    mapsProvider: config.MAPS_PROVIDER,
    aiProvider: config.AI_PROVIDER,
  };
}

function createDefaultPlanner(mapsProvider) {
  const model = createDefaultModel();
  if (!model) {
    return {
      async run() {
        return { status: 'failed', fallback: 'manual_entry', code: 'AI_NOT_CONFIGURED' };
      },
    };
  }
  let tools = buildToolRegistry({ maps: mapsProvider });
  if (config.DEMO_FAIL_TOOL) {
    if (tools.has(config.DEMO_FAIL_TOOL)) {
      console.log(`[demo] simulated failure for ${config.DEMO_FAIL_TOOL}`);
      tools = withDemoFailure(tools, config.DEMO_FAIL_TOOL);
    } else {
      console.warn(`[demo] DEMO_FAIL_TOOL ignored: unknown tool ${config.DEMO_FAIL_TOOL}`);
    }
  }
  return createPlanner({
    model,
    tools,
    prompt: plannerPrompt,
    maxSteps: config.AI_MAX_STEPS,
    logEvent: (evt) => {
      defaultEventsRepo.insertEvalEvent(evt).catch(() => {});
    },
  });
}

// Redacted agent trace and what produced it (see ai/trace.js). Absent for injected planners that omit it.
function traceFields(result) {
  return {
    ...(Array.isArray(result.trace) ? { trace: result.trace } : {}),
    ...(result.model !== undefined ? { model: result.model } : {}),
    ...(result.promptVersion !== undefined ? { promptVersion: result.promptVersion } : {}),
    ...(result.totalMs !== undefined ? { totalMs: result.totalMs } : {}),
  };
}

function formatPlanResponse(planId, result) {
  if (result.status === 'failed') {
    return {
      status: 'failed',
      fallback: result.fallback ?? 'manual_entry',
      code: result.code,
      ...traceFields(result),
    };
  }
  return {
    status: result.status,
    planId,
    ...(result.question !== undefined ? { question: result.question } : {}),
    ...(result.options !== undefined ? { options: result.options } : {}),
    ...(result.plan !== undefined ? { plan: result.plan } : {}),
    ...traceFields(result),
  };
}

// When the current plan would arrive if driven from here, for the diff's "ETA before". Null if unknown.
async function currentArrival(mapsProvider, origin, stops, clientNowIso) {
  try {
    const route = await mapsProvider.route([
      { lat: origin.lat, lon: origin.lon },
      ...stops.map((s) => ({ lat: s.lat, lon: s.lon })),
    ]);
    return evaluatePlan({ route, stops, now: new Date(clientNowIso) }).arrivalAt;
  } catch {
    return null;
  }
}

// A pending plan that changes a saved trip carries its diff against the trip's remaining stops.
function diffFields(pending, plan) {
  if (!pending?.modify || !plan) return {};
  return {
    tripId: pending.tripId,
    diff: planDiff({
      before: pending.modify.before,
      after: plan,
      etaBefore: pending.modify.etaBefore,
      clientNowIso: pending.clientNowIso,
    }),
  };
}

function toTripStopRow(s) {
  return {
    label: String(s.label ?? 'Stop').slice(0, 300),
    lat: s.lat,
    lon: s.lon,
    provider: s.provider ?? config.MAPS_PROVIDER,
    providerPlaceId: s.providerPlaceId ?? null,
    source: s.source === 'user_entered' ? 'user_entered' : 'provider',
  };
}

function toDistanceM(route) {
  if (Number.isFinite(route?.distanceM)) return Math.round(route.distanceM);
  if (Number.isFinite(route?.distanceKm)) return Math.round(route.distanceKm * 1000);
  return null;
}

function toDurationS(route) {
  if (Number.isFinite(route?.durationS)) return Math.round(route.durationS);
  if (Number.isFinite(route?.durationMin)) return Math.round(route.durationMin * 60);
  return null;
}

const ah = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

// Dependencies are injectable so tests never hit the real API or DB.
export function createApp({
  mapsProvider = maps,
  tripsRepo = defaultTripsRepo,
  eventsRepo = defaultEventsRepo,
  sessionStore = defaultSessionStore,
  planner,
  pendingStore = createPendingStore(),
  planRateLimit = 10,
  healthFlags,
} = {}) {
  const flags = healthFlags ?? defaultHealthFlags({ customPlanner: Boolean(planner) });
  const activePlanner = planner ?? createDefaultPlanner(mapsProvider);
  const confirmedPlans = createPendingStore();

  const app = express();
  app.use(helmet());
  app.use(cors({ origin: config.CLIENT_ORIGIN }));
  app.use(express.json({ limit: '10kb' }));
  app.use('/api', rateLimit({ windowMs: 60_000, limit: 60, standardHeaders: true, legacyHeaders: false }));

  const requireSession = createRequireSession((tokenHash) => sessionStore.findActiveSession(tokenHash));

  // Planner calls cost LLM quota: stricter per-user limit, applied after requireSession sets req.userId.
  const planLimiter = rateLimit({
    windowMs: 60_000,
    limit: planRateLimit,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => (req.userId ? `user:${req.userId}` : `ip:${req.ip}`),
    message: { error: { code: 'RATE_LIMITED', message: 'Too many planning requests. Try again in a minute.' } },
  });

  app.get('/api/health', (_req, res) => res.json({ status: 'ok' }));

  // Public: lets the UI label demo modes and providers honestly.
  app.get('/api/health/flags', (_req, res) =>
    res.json({
      demoInjection: Boolean(flags.demoInjection),
      demoFailTool: typeof flags.demoFailTool === 'string' && flags.demoFailTool ? flags.demoFailTool : null,
      mapsProvider: flags.mapsProvider ?? null,
      aiProvider: flags.aiProvider ?? null,
    })
  );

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

  app.post('/api/plan', requireSession, planLimiter, ah(async (req, res) => {
    // Location denied and no typed start: a clear code the client can act on, not a generic 400.
    if (req.body?.origin == null) {
      return res.status(400).json({ error: { code: 'ORIGIN_REQUIRED', message: 'Set a start first.' } });
    }
    const body = planBody.parse(req.body);
    const result = await activePlanner.run({
      userText: body.text,
      origin: body.origin,
      clientNowIso: body.clientNowIso,
      userId: req.userId,
    });
    if (result.status === 'failed') {
      return res.status(200).json(formatPlanResponse(null, result));
    }
    const planId = crypto.randomUUID();
    pendingStore.set(planId, {
      userId: req.userId,
      status: result.status,
      state: result.state ?? null,
      plan: result.plan ?? null,
      origin: body.origin,
      rawRequest: body.text,
      clientNowIso: body.clientNowIso,
      model: result.model ?? null,
      promptVersion: result.promptVersion ?? null,
    });
    return res.status(200).json(formatPlanResponse(planId, result));
  }));

  app.post('/api/plan/:planId/answer', requireSession, planLimiter, ah(async (req, res) => {
    const planId = planIdParam.parse(req.params.planId);
    const body = planAnswerBody.parse(req.body);
    const pending = pendingStore.get(planId);
    if (!pending || pending.userId !== req.userId) {
      return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Plan not found.' } });
    }
    const userText = body.ref ? `User chose ${body.ref}` : body.text;
    const result = await activePlanner.run({
      userText,
      origin: pending.origin,
      clientNowIso: pending.clientNowIso ?? new Date().toISOString(),
      history: pending.state,
      userId: req.userId,
      ...(pending.modify ? { currentPlan: pending.modify.currentPlan, systemNote: MODIFY_NOTE } : {}),
    });
    if (result.status === 'failed') {
      pendingStore.delete(planId);
      return res.status(200).json(formatPlanResponse(null, result));
    }
    pendingStore.set(planId, {
      ...pending,
      status: result.status,
      state: result.state ?? null,
      plan: result.plan ?? null,
      model: result.model ?? pending.model ?? null,
      promptVersion: result.promptVersion ?? pending.promptVersion ?? null,
    });
    return res.status(200).json({ ...formatPlanResponse(planId, result), ...diffFields(pending, result.plan) });
  }));

  // Mid-trip change: re-plan a saved trip from the car's position. The result waits for confirmation
  // like any plan; confirming it updates this trip instead of creating a new one.
  app.post('/api/trips/:id/modify', requireSession, planLimiter, ah(async (req, res) => {
    const id = uuidParam.parse(req.params.id);
    const body = modifyBody.parse(req.body);
    const trip = await tripsRepo.getTrip(req.userId, id);
    if (!trip) {
      return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Trip not found.' } });
    }
    const input = trip.plan
      ? buildModifyInput(trip.plan, { visitedStops: body.visitedStops ?? 0, rawRequest: trip.rawRequest ?? null })
      : null;
    if (!input) {
      return res.status(409).json({
        error: { code: 'NO_PLAN', message: 'This trip has no AI-planned stops left to change.' },
      });
    }

    const origin = { ...body.currentPosition, label: CURRENT_POSITION_LABEL };
    const [etaBefore, result] = await Promise.all([
      currentArrival(mapsProvider, origin, input.remaining, body.clientNowIso),
      activePlanner.run({
        userText: body.text,
        origin,
        clientNowIso: body.clientNowIso,
        history: input.history,
        userId: req.userId,
        currentPlan: input.currentPlan,
        systemNote: MODIFY_NOTE,
      }),
    ]);
    if (result.status === 'failed') {
      return res.status(200).json({ ...formatPlanResponse(null, result), tripId: id });
    }

    const planId = crypto.randomUUID();
    const pending = {
      userId: req.userId,
      status: result.status,
      state: result.state ?? null,
      plan: result.plan ?? null,
      origin,
      rawRequest: trip.rawRequest ?? null,
      clientNowIso: body.clientNowIso,
      model: result.model ?? null,
      promptVersion: result.promptVersion ?? null,
      tripId: id,
      visitedStops: body.visitedStops ?? 0,
      modify: {
        currentPlan: input.currentPlan,
        before: input.remaining.map((s) => ({
          label: s.label ?? null,
          lat: s.lat,
          lon: s.lon,
          providerPlaceId: s.providerPlaceId ?? null,
        })),
        etaBefore: etaBefore ? new Date(etaBefore).toISOString() : null,
      },
    };
    pendingStore.set(planId, pending);
    return res.status(200).json({ ...formatPlanResponse(planId, result), tripId: id, ...diffFields(pending, result.plan) });
  }));

  app.post('/api/plan/:planId/swap', requireSession, planLimiter, ah(async (req, res) => {
    const planId = planIdParam.parse(req.params.planId);
    const body = planSwapBody.parse(req.body);
    const startMs = Date.now();
    const pending = pendingStore.get(planId);
    if (!pending || pending.userId !== req.userId) {
      return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Plan not found.' } });
    }
    if (pending.status !== 'awaiting_confirmation' || !pending.plan) {
      return res.status(409).json({
        error: { code: 'INVALID_STATE', message: 'Plan is not awaiting confirmation.' },
      });
    }

    const stops = pending.plan.stops ?? [];
    const targetStop = stops[body.stopIndex];
    if (!targetStop) {
      return res.status(400).json({
        error: { code: 'VALIDATION', message: 'Invalid stopIndex.' },
      });
    }

    const alts = Array.isArray(targetStop.alternatives) ? targetStop.alternatives : [];
    const chosenAlt = alts.find((a) => a.ref === body.ref);
    if (!chosenAlt) {
      return res.status(400).json({
        error: { code: 'VALIDATION', message: 'Ref is not one of this stop\'s alternatives.' },
      });
    }

    const placeByRef = new Map((pending.state?.places ?? []).map((p) => [p.ref, p]));
    const newPlace = placeByRef.get(body.ref);
    if (!newPlace) {
      return res.status(400).json({
        error: { code: 'VALIDATION', message: 'Alternative place details not found.' },
      });
    }

    const oldAlt = {
      ref: targetStop.ref,
      label: targetStop.label,
      address: targetStop.address ?? null,
      openNow: targetStop.openNow ?? null,
    };
    // annotateStops re-ranks these (same kind, detour) and keeps the top 5.
    const updatedAlts = [oldAlt, ...alts.filter((a) => a.ref !== body.ref)];
    const updatedStop = {
      ...targetStop,
      ref: newPlace.ref,
      label: newPlace.label ?? chosenAlt.label,
      address: newPlace.address ?? chosenAlt.address ?? null,
      lat: newPlace.lat,
      lon: newPlace.lon,
      providerPlaceId: newPlace.providerPlaceId ?? null,
      primaryType: newPlace.primaryType ?? null,
      openNow: chosenAlt.openNow ?? null,
      injectionSuspected: Boolean(newPlace.injectionSuspected),
      demoInjected: Boolean(newPlace.demoInjected),
      alternatives: updatedAlts,
    };
    const updatedStops = stops.map((s, idx) => (idx === body.stopIndex ? updatedStop : s));

    const waypoints = pending.origin
      ? [
          { lat: pending.origin.lat, lon: pending.origin.lon },
          ...updatedStops.map((s) => ({ lat: s.lat, lon: s.lon })),
        ]
      : updatedStops.map((s) => ({ lat: s.lat, lon: s.lon }));
    // Swap runs in code, no model call: the trace shows the re-route and the feasibility check.
    const trace = createTrace();
    const routeT0 = Date.now();
    const route = await mapsProvider.route(waypoints);
    trace.add({ kind: 'tool', name: 'compute_route', ok: true, ms: Date.now() - routeT0, summary: routeSummary(route) });

    const now = pending.clientNowIso ? new Date(pending.clientNowIso) : new Date();
    let deadline = null;
    if (pending.plan.deadlineLocalTime && pending.clientNowIso) {
      try {
        deadline = deadlineFromLocal(pending.plan.deadlineLocalTime, pending.clientNowIso);
      } catch {
        deadline = null;
      }
    } else if (
      pending.plan.feasibility?.arrivalAt &&
      Number.isFinite(pending.plan.feasibility?.slackMin)
    ) {
      deadline = new Date(
        new Date(pending.plan.feasibility.arrivalAt).getTime() +
          pending.plan.feasibility.slackMin * 60_000
      );
    }

    // The user's swap is not overridden, but its constraint checks are recomputed honestly.
    const checked = annotateStops(updatedStops, { route, now, places: placeByRef, origin: pending.origin ?? null });
    const feasibility = evaluatePlan({ route, stops: checked.stops, now, deadline });
    trace.add({ kind: 'deterministic', name: 'feasibility', ok: true, ms: 0, summary: feasibilitySummary(feasibility) });
    const updatedPlan = {
      ...pending.plan,
      stops: checked.stops,
      route,
      feasibility,
      constraints: {
        swaps: pending.plan.constraints?.swaps ?? [],
        conflicts: checked.conflicts,
        warnings: checked.warnings,
      },
      conflict: checked.conflicts.length > 0,
      unverifiable: checked.unverifiable,
    };

    pendingStore.set(planId, {
      ...pending,
      plan: updatedPlan,
    });

    return res.status(200).json({
      status: 'awaiting_confirmation',
      plan: updatedPlan,
      trace: trace.rows,
      model: pending.model ?? null,
      promptVersion: pending.promptVersion ?? null,
      totalMs: Date.now() - startMs,
      ...diffFields(pending, updatedPlan),
    });
  }));

  app.post('/api/plan/:planId/confirm', requireSession, planLimiter, ah(async (req, res) => {
    const planId = planIdParam.parse(req.params.planId);
    const idempotencyKey = idempotencyKeyHeader.parse(req.get('Idempotency-Key'));
    const body = planConfirmBody.parse(req.body);

    const confirmCacheKey = `${req.userId}:${planId}:${idempotencyKey}`;
    const alreadyConfirmed = confirmedPlans.get(confirmCacheKey);
    if (alreadyConfirmed) {
      const existingTrip = (await tripsRepo.getTrip(req.userId, alreadyConfirmed.tripId)) ?? alreadyConfirmed.trip;
      return res.status(201).json({ trip: existingTrip });
    }

    const pending = pendingStore.get(planId);
    if (!pending || pending.userId !== req.userId) {
      return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Plan not found.' } });
    }
    if (pending.status !== 'awaiting_confirmation' || !pending.plan) {
      return res.status(409).json({
        error: { code: 'INVALID_STATE', message: 'Plan is not awaiting confirmation.' },
      });
    }

    let selectedStops = pending.plan.stops ?? [];
    let selectedRoute = pending.plan.route ?? null;
    if (body?.alternativeIndex !== undefined) {
      const alt = pending.plan.alternatives?.[body.alternativeIndex];
      if (!alt) {
        return res.status(400).json({
          error: { code: 'VALIDATION', message: 'Invalid alternativeIndex.' },
        });
      }
      selectedStops = alt.stops ?? selectedStops;
      selectedRoute = alt.route ?? selectedRoute;
    }

    const providerName = config.MAPS_PROVIDER;
    const originStop = pending.origin
      ? [{
          label: (pending.origin.label ?? 'Start').slice(0, 300),
          lat: pending.origin.lat,
          lon: pending.origin.lon,
          provider: providerName,
          providerPlaceId: null,
          source: 'provider',
        }]
      : [];

    const planStops = selectedStops.map((s) => ({
      label: (s.label ?? s.address ?? 'Stop').slice(0, 300),
      lat: s.lat,
      lon: s.lon,
      provider: s.provider ?? providerName,
      providerPlaceId: s.providerPlaceId ?? null,
      source: 'provider',
    }));

    // The saved plan is what was confirmed (an alternative replaces stops and route), plus the stops'
    // provider facts, so a later mid-trip change can re-check constraints.
    const selectedAlt = body?.alternativeIndex !== undefined ? pending.plan.alternatives?.[body.alternativeIndex] : null;
    const savedPlan = {
      ...pending.plan,
      stops: selectedStops,
      route: selectedRoute,
      ...(selectedAlt?.feasibility ? { feasibility: selectedAlt.feasibility } : {}),
      // "Keep all stops, arrive at HH:MM": the confirmed plan has that later deadline.
      ...(selectedAlt?.deadlineLocalTime ? { deadlineLocalTime: selectedAlt.deadlineLocalTime } : {}),
      facts: factsForPlan(selectedStops, pending.state?.places),
    };

    let trip;
    if (pending.tripId) {
      // Mid-trip change: same trip, new stops. Kept: the trip's start and stops already driven past.
      const existing = await tripsRepo.getTrip(req.userId, pending.tripId);
      if (!existing) {
        return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Trip not found.' } });
      }
      const oldStops = Array.isArray(existing.stops) ? existing.stops : [];
      const oldPlanCount = Array.isArray(existing.plan?.stops) ? existing.plan.stops.length : 0;
      const keepCount = Math.min(
        oldStops.length,
        Math.max(0, oldStops.length - oldPlanCount) + (pending.visitedStops ?? 0)
      );
      const kept = oldStops.slice(0, keepCount).map(toTripStopRow);
      const stops = [...(kept.length ? kept : originStop), ...planStops];
      // Totals for the whole trip as now planned; the new plan's own route if that cannot be computed.
      let totals = selectedRoute;
      if (stops.length <= 10) {
        try {
          totals = await mapsProvider.route(stops.map((s) => ({ lat: s.lat, lon: s.lon })));
        } catch {
          totals = selectedRoute;
        }
      }
      trip = await tripsRepo.updateTrip(req.userId, pending.tripId, {
        plan: savedPlan,
        stops,
        distanceM: toDistanceM(totals),
        durationS: toDurationS(totals),
      });
      if (!trip) {
        return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Trip not found.' } });
      }
    } else {
      trip = await tripsRepo.createTrip({
        userId: req.userId,
        idempotencyKey,
        rawRequest: pending.rawRequest ?? null,
        plan: savedPlan,
        stops: [...originStop, ...planStops],
        distanceM: toDistanceM(selectedRoute),
        durationS: toDurationS(selectedRoute),
      });
    }

    pendingStore.delete(planId);
    confirmedPlans.set(confirmCacheKey, { tripId: trip.id, trip });

    return res.status(201).json({ trip });
  }));

  app.get('/api/eval/summary', requireSession, ah(async (req, res) => {
    const events = await eventsRepo.listEvalEventsForUser(req.userId);
    res.json(summarizeEvents(events));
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
    console.error(redact(err?.stack ?? String(err)));
    res.status(500).json({ error: { code: 'INTERNAL', message: 'Something went wrong.' } });
  });

  return app;
}
