import { ProviderError } from '../errors.js';
import { getStopDurationMin } from './tools.js';
import { alternatives, deadlineFromLocal, evaluatePlan } from '../planning/feasibility.js';
import {
  addsUngroundedName,
  extractGenericTerm,
  extractGenericTerms,
  needsClarification,
  normalizeQuery,
  tokens,
} from '../planning/ambiguity.js';
import { redact } from '../security/redact.js';
import { createTrace, errorSummary, feasibilitySummary, routeSummary, safeCode, safeLabel, safeName } from './trace.js';
import {
  annotateStops,
  checkStop,
  constraintLabel,
  failingMusts,
  normalizeConstraints,
  stopArrivalTimes,
  stopDetourM,
} from '../planning/constraints.js';
import { fitsCategory, rankPlaces } from '../planning/placeTypes.js';
import { changesDeadline, currentPlanLine } from '../planning/modify.js';
import { formatLocalTime12, parseDeadlineText, relativeDeadline } from '../planning/timeParse.js';
import { detourText, placeName, rankStopCandidates, userNamedPlace } from '../planning/selection.js';
import { destinationName, includesDestination, namedDestination } from '../planning/destination.js';
import { detourM, isPoint } from '../planning/geo.js';

const RETRY_DELAY_MS = 300;

function logError(err) {
  console.error(
    redact(['[planner]', err?.name, err?.code, err?.message, err?.stack?.split('\n')[1]].join(' '))
  );
}
const USER_CHOSE_RE = /^User chose (\S+)$/i;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createContext(
  origin,
  initialPlaces = [],
  initialGeocodeCalls = [],
  initialUserChosenRefs = [],
  initialNearbyCalls = [],
  initialOriginalUserText = null
) {
  const places = new Map();
  let nextRefNum = 1;

  for (const p of initialPlaces) {
    if (!p?.ref) continue;
    places.set(p.ref, { ...p });
    const match = /^p(\d+)$/.exec(p.ref);
    if (match) {
      nextRefNum = Math.max(nextRefNum, Number(match[1]) + 1);
    }
  }

  const originEntry = {
    ref: 'origin',
    label: origin.label ?? 'Origin',
    address: origin.address ?? origin.label ?? null,
    lat: origin.lat,
    lon: origin.lon,
    providerPlaceId: null,
    category: 'origin',
    untrustedDescription: null,
  };
  places.set('origin', originEntry);

  const geocodeCalls = initialGeocodeCalls.map((c) => ({
    query: c.query,
    refs: Array.isArray(c.refs) ? c.refs.slice() : [],
  }));
  const nearbyCalls = initialNearbyCalls.map((c) => ({
    category: c.category,
    nearRef: c.nearRef,
    ...(c.warning ? { warning: c.warning } : {}),
    items: Array.isArray(c.items) ? c.items.map((item) => ({ ...item })) : [],
  }));
  const userChosenRefs = new Set(initialUserChosenRefs);

  function addPlace(place) {
    const ref = `p${nextRefNum}`;
    nextRefNum += 1;
    places.set(ref, {
      ref,
      label: place.label ?? 'Unknown',
      address: place.address ?? null,
      lat: place.lat,
      lon: place.lon,
      providerPlaceId: place.providerPlaceId ?? null,
      category: place.category ?? null,
      untrustedDescription: place.untrustedDescription ?? null,
      injectionSuspected: Boolean(place.injectionSuspected),
      ...(place.demoInjected ? { demoInjected: true } : {}),
      // Provider facts for constraint checks (null = unknown).
      wheelchairParking: typeof place.wheelchairParking === 'boolean' ? place.wheelchairParking : null,
      openingPeriods: Array.isArray(place.openingPeriods) ? place.openingPeriods : null,
      utcOffsetMinutes: Number.isFinite(place.utcOffsetMinutes) ? place.utcOffsetMinutes : null,
      // Provider type and rating, for same-kind swaps and ranking.
      primaryType: typeof place.primaryType === 'string' ? place.primaryType : null,
      rating: Number.isFinite(place.rating) ? place.rating : null,
    });
    return ref;
  }

  return {
    origin: originEntry,
    places,
    geocodeCalls,
    nearbyCalls,
    userChosenRefs,
    originalUserText: initialOriginalUserText,
    addPlace,
  };
}

function buildState(contents, ctx) {
  return {
    contents: contents.slice(),
    places: Array.from(ctx.places.values()),
    geocodeCalls: ctx.geocodeCalls.map((c) => ({ query: c.query, refs: c.refs.slice() })),
    nearbyCalls: ctx.nearbyCalls.map((c) => ({
      category: c.category,
      nearRef: c.nearRef,
      ...(c.warning ? { warning: c.warning } : {}),
      items: c.items.map((item) => ({ ...item })),
    })),
    userChosenRefs: Array.from(ctx.userChosenRefs),
    originalUserText: ctx.originalUserText,
  };
}

async function checkStopGrounding(stops, ctx, userText, geocodeTool, trace) {
  for (const stop of stops) {
    if (ctx.userChosenRefs.has(stop.ref)) continue;
    const call = ctx.geocodeCalls.find((c) => c.refs.includes(stop.ref));
    if (!call) continue;

    const generic = needsClarification({ query: call.query, results: call.refs });
    const ungrounded = addsUngroundedName({
      query: call.query,
      userText,
      originLabel: ctx.origin.label,
    });
    if (!generic && !ungrounded) continue;

    const reason = ungrounded ? 'ungrounded_name' : 'generic_query';
    const term = extractGenericTerm(userText) ?? call.query;
    let optionRefs = call.refs.slice();

    if (optionRefs.length < 2 && geocodeTool) {
      // The guard looks up the vague term itself so the options come from real results.
      const stats = {};
      const t0 = Date.now();
      try {
        const res = await runWithRetry(() => geocodeTool.run({ query: term }, ctx), stats);
        if (Array.isArray(res?.places)) {
          optionRefs = res.places.map((p) => p.ref);
        }
        trace?.add({
          kind: 'tool', name: 'geocode_place', ok: true, retries: stats.retries, ms: Date.now() - t0,
          summary: toolResultSummary('geocode_place', res),
        });
      } catch (err) {
        logError(err);
        const code = err?.code ?? 'TOOL_ERROR';
        trace?.add({
          kind: 'tool', name: 'geocode_place', ok: false, errorCode: code, retries: stats.retries,
          ms: Date.now() - t0, summary: errorSummary(err, code),
        });
      }
    }

    if (optionRefs.length >= 2) {
      return { term, optionRefs, reason };
    }
  }
  return null;
}

function placeKey(place) {
  return place.providerPlaceId ?? `${place.lat},${place.lon}`;
}

// Clarification options come from verified tool results, never from the model alone.
// If this session geocoded a vague term from the request ("mall") and got 2+ matches,
// those places are offered even when the model listed fewer. Duplicates are merged.
function clarificationOptionRefs(modelRefs, ctx, userText) {
  const modelPlaces = modelRefs.map((ref) => ctx.places.get(ref)).filter(Boolean);
  const modelKeys = new Set(modelPlaces.map(placeKey));

  const termKeys = extractGenericTerms(userText).map((t) => tokens(t).join(' '));
  const candidates = ctx.geocodeCalls.filter(
    (c) =>
      c.refs.length >= 2 &&
      termKeys.includes(tokens(c.query).join(' ')) &&
      !c.refs.some((ref) => ctx.userChosenRefs.has(ref))
  );
  const callKeys = (c) => c.refs.map((ref) => ctx.places.get(ref)).filter(Boolean).map(placeKey);
  let relevant = candidates.filter((c) => callKeys(c).some((k) => modelKeys.has(k)));
  if (relevant.length === 0 && modelPlaces.length < 2 && candidates.length > 0) {
    // Model offered too little to choose from: use the calls for the first vague term found.
    const firstKey = termKeys.find((k) => candidates.some((c) => tokens(c.query).join(' ') === k));
    relevant = candidates.filter((c) => tokens(c.query).join(' ') === firstKey);
  }

  const verifiedPlaces = relevant.flatMap((c) => c.refs.map((ref) => ctx.places.get(ref)).filter(Boolean));
  const seen = new Set();
  const refs = [];
  for (const place of [...verifiedPlaces, ...modelPlaces]) {
    const key = placeKey(place);
    if (seen.has(key)) continue;
    seen.add(key);
    refs.push(place.ref);
  }
  const added = verifiedPlaces.some((p) => !modelKeys.has(placeKey(p)));
  return { refs: refs.slice(0, 4), added };
}

function nearbyCallFor(ctx, ref) {
  return ctx.nearbyCalls.find((c) => c.items.some((item) => item.ref === ref));
}

// A plan stop built only from a verified place; other nearby results become swap alternatives
// (filtered, ranked and cut to the top 5 by annotateStops once arrival times are known).
function buildStop(ctx, place, { category, required, durationMin, constraints }) {
  const nearbyCall = nearbyCallFor(ctx, place.ref);
  const matchedNearby = nearbyCall?.items.find((item) => item.ref === place.ref);
  const stopAlternatives = nearbyCall
    ? nearbyCall.items
        .filter((item) => item.ref !== place.ref)
        .map(({ ref, label, address, openNow }) => ({
          ref,
          label,
          address: address ?? null,
          openNow: openNow ?? null,
        }))
    : undefined;
  return {
    ref: place.ref,
    label: place.label,
    address: place.address,
    lat: place.lat,
    lon: place.lon,
    providerPlaceId: place.providerPlaceId ?? null,
    primaryType: place.primaryType ?? null,
    category,
    required,
    durationMin,
    constraints,
    injectionSuspected: Boolean(place.injectionSuspected),
    ...(place.demoInjected ? { demoInjected: true } : {}),
    ...(nearbyCall ? { openNow: matchedNearby?.openNow ?? null, alternatives: stopAlternatives } : {}),
    ...(nearbyCall?.warning ? { typeWarning: nearbyCall.warning } : {}),
  };
}

// Code, not the model, picks which result of a nearby search each stop uses: the top-ranked candidate
// of that search (category fit, must constraints, preferences, detour from the stop before, rating).
// Kept as the model sent it: a place the user named in their own words or chose from a clarification.
// Returns the stops and the picks that differ from the model's choice.
function selectNearbyStops(stops, arrivals, ctx, userText) {
  const lastIdx = stops.length - 1;
  const destination = stops[lastIdx];
  const used = new Set(stops.map((s) => s.ref));
  const picks = [];
  const out = [];
  let prev = ctx.origin;
  stops.forEach((stop, i) => {
    let chosen = stop;
    const call = nearbyCallFor(ctx, stop.ref);
    const modelPlace = ctx.places.get(stop.ref) ?? stop;
    if (call && !ctx.userChosenRefs.has(stop.ref) && !userNamedPlace(modelPlace, userText)) {
      const candidates = call.items
        .map((item) => ctx.places.get(item.ref))
        .filter((p) => p && (p.ref === stop.ref || !used.has(p.ref)));
      const ranked = rankStopCandidates(candidates, {
        category: stop.category ?? call.category ?? null,
        constraints: stop.constraints,
        arrivalAt: arrivals[i],
        isDestination: i === lastIdx,
        origin: ctx.origin,
        prev,
        destination,
      });
      const best = ranked[0];
      if (best && best.place.ref !== stop.ref) {
        used.delete(stop.ref);
        used.add(best.place.ref);
        picks.push({
          stopIndex: i,
          from: placeName(modelPlace.label),
          to: placeName(best.place.label),
          fromDetourM: ranked.find((r) => r.place.ref === stop.ref)?.detourM ?? null,
          toDetourM: best.detourM,
        });
        chosen = buildStop(ctx, best.place, {
          category: stop.category,
          required: stop.required,
          durationMin: stop.durationMin,
          constraints: stop.constraints,
        });
      }
    }
    out.push(chosen);
    prev = chosen;
  });
  return { stops: out, picks };
}

// Per stop (destination excluded): same-search candidates with a smaller detour than the stop has
// now, best first, that meet its must constraints. Used for "swap" alternatives of an infeasible plan.
function lowerDetourCandidates(stops, arrivals, ctx) {
  const lastIdx = stops.length - 1;
  const destination = stops[lastIdx];
  const used = new Set(stops.map((s) => s.ref));
  return stops.map((stop, i) => {
    if (i === lastIdx) return [];
    const call = nearbyCallFor(ctx, stop.ref);
    const prev = i === 0 ? ctx.origin : stops[i - 1];
    if (!call || !isPoint(prev) || !isPoint(destination) || !isPoint(stop)) return [];
    const current = detourM(prev, stop, destination);
    const ranked = rankStopCandidates(
      call.items.map((item) => ctx.places.get(item.ref)).filter((p) => p && !used.has(p.ref)),
      {
        category: stop.category ?? call.category ?? null,
        constraints: stop.constraints,
        arrivalAt: arrivals[i],
        isDestination: false,
        origin: ctx.origin,
        prev,
        destination,
      }
    );
    return ranked
      .filter((r) => r.mustFails === 0 && fitsCategory(r.place, stop.category ?? call.category ?? null))
      .filter((r) => Number.isFinite(r.detourM) && r.detourM < current - 100)
      .sort((a, b) => a.detourM - b.detourM)
      .map((r) => buildStop(ctx, r.place, {
        category: stop.category,
        required: stop.required,
        durationMin: stop.durationMin,
        constraints: stop.constraints,
      }));
  });
}

// A stop that does not verifiably meet a 'must' constraint is swapped for the best-ranked result of
// the same nearby search that does (checked at the original arrival time; re-checked after re-routing).
// Only places of the same kind qualify: if none meets the constraint the stop is kept and the plan
// reports a conflict, rather than sending a coffee run to a fast-food counter.
function enforceMustConstraints(stops, arrivals, ctx) {
  const used = new Set(stops.map((s) => s.ref));
  const lastIdx = stops.length - 1;
  const destination = stops[lastIdx];
  const swaps = [];
  const out = stops.map((stop, i) => {
    const isDestination = i === lastIdx;
    const checkAt = (p) =>
      failingMusts(
        checkStop(p, stop.constraints, arrivals[i], {
          isDestination,
          detourM: isDestination ? null : stopDetourM(p, ctx.origin, destination),
        })
      );
    const failing = checkAt(ctx.places.get(stop.ref) ?? stop);
    if (failing.length === 0) return stop;
    const call = nearbyCallFor(ctx, stop.ref);
    const category = stop.category ?? call?.category ?? null;
    const candidates = (call?.items ?? [])
      .map((item) => ctx.places.get(item.ref))
      .filter((p) => p && !used.has(p.ref) && fitsCategory(p, category));
    const ranked = rankPlaces(
      candidates,
      category,
      isDestination ? { center: ctx.origin } : { origin: ctx.origin, destination }
    );
    const replacement = ranked.find((p) => checkAt(p).length === 0);
    if (!replacement) return stop;
    used.add(replacement.ref);
    swaps.push({
      stopIndex: i,
      from: stop.label,
      to: replacement.label,
      reason: failing.map((e) => constraintLabel(e.constraint, stop.constraints)).join(', '),
    });
    return buildStop(ctx, ctx.places.get(replacement.ref), {
      category: stop.category,
      required: stop.required,
      durationMin: stop.durationMin,
      constraints: stop.constraints,
    });
  });
  return { stops: out, swaps };
}

// One retry on provider errors. `stats.retries` counts it for the trace.
async function runWithRetry(fn, stats = {}) {
  try {
    return await fn();
  } catch (err) {
    if (!(err instanceof ProviderError)) throw err;
    stats.retries = (stats.retries ?? 0) + 1;
    await sleep(RETRY_DELAY_MS);
    return fn();
  }
}

// Short, redacted description of a tool result: counts and codes, never labels or text.
function toolResultSummary(name, result) {
  if (result && typeof result === 'object' && !Array.isArray(result) && result.error) {
    return `rejected: ${safeCode(result.error)}`;
  }
  if (name === 'compute_route') return routeSummary(result);
  if (name === 'estimate_stop_duration') return `${result?.durationMin ?? '?'} min`;
  const places = Array.isArray(result) ? result : Array.isArray(result?.places) ? result.places : null;
  if (!places) return 'ok';
  const parts = [`${places.length} ${places.length === 1 ? 'place' : 'places'}`];
  if (places.some((p) => p?.injectionSuspected)) parts.push('sanitized untrusted text');
  return parts.join(', ');
}

export function createPlanner({ model, tools, prompt, maxSteps = 8, logEvent = () => { } }) {
  const declarations = Array.from(tools.values()).map((t) => t.declaration);

  function emitLog({ startMs, meta, success, toolCalls, errorCode }) {
    logEvent({
      kind: 'plan',
      model: model.name,
      promptVersion: prompt.version,
      latencyMs: Date.now() - startMs,
      success,
      toolCalls,
      errorCode: errorCode ?? null,
      userId: meta.userId,
      tokensIn: meta.tokensIn,
      tokensOut: meta.tokensOut,
    });
  }

  // currentPlan / systemNote: set when changing a saved plan (POST /api/trips/:id/modify).
  async function run({ userText, origin, clientNowIso, history, userId = null, currentPlan = null, systemNote = null }) {
    const startMs = Date.now();
    const toolCalls = [];
    // Token counts stay null when the model reports no usage (e.g. fakes in tests).
    const meta = { userId, tokensIn: null, tokensOut: null };
    const trace = createTrace();
    // Every result carries the redacted trace and what produced it.
    const finish = (result) => ({
      ...result,
      trace: trace.rows,
      model: model.name,
      promptVersion: prompt.version,
      totalMs: Date.now() - startMs,
    });

    const initialPlaces =
      history && !Array.isArray(history) && Array.isArray(history.places) ? history.places : [];
    const initialGeocodeCalls =
      history && !Array.isArray(history) && Array.isArray(history.geocodeCalls)
        ? history.geocodeCalls
        : [];
    const initialUserChosenRefs =
      history && !Array.isArray(history) && Array.isArray(history.userChosenRefs)
        ? history.userChosenRefs
        : [];
    const initialNearbyCalls =
      history && !Array.isArray(history) && Array.isArray(history.nearbyCalls)
        ? history.nearbyCalls
        : [];
    const initialOriginalUserText =
      history && !Array.isArray(history) && typeof history.originalUserText === 'string'
        ? history.originalUserText
        : null;
    const ctx = createContext(
      origin,
      initialPlaces,
      initialGeocodeCalls,
      initialUserChosenRefs,
      initialNearbyCalls,
      initialOriginalUserText
    );

    const choseMatch = typeof userText === 'string' ? USER_CHOSE_RE.exec(userText.trim()) : null;
    if (choseMatch) {
      ctx.userChosenRefs.add(choseMatch[1]);
    } else if (!ctx.originalUserText && typeof userText === 'string') {
      ctx.originalUserText = userText;
    }
    // Names grounded in the original request stay grounded on follow-ups ("add a pharmacy ...").
    let effectiveUserText = userText;
    if (choseMatch && ctx.originalUserText) {
      effectiveUserText = ctx.originalUserText;
    } else if (ctx.originalUserText && ctx.originalUserText !== userText) {
      effectiveUserText = `${ctx.originalUserText}\n${userText}`;
    }
    // Tools read the user's words for search-area choices ("near the mall" vs along the way).
    ctx.userText = effectiveUserText;

    const priorContents = Array.isArray(history)
      ? history.slice()
      : Array.isArray(history?.contents)
        ? history.contents.slice()
        : [];

    const planLine = currentPlan ? `Current plan: ${currentPlanLine(currentPlan)}\n` : '';
    const userMessage = `Current local time: ${clientNowIso}\nOrigin: origin (${ctx.origin.label})\n${planLine}Request: ${userText}`;
    const system = systemNote ? `${prompt.system}\n\n${systemNote}` : prompt.system;
    const currentByRef = new Map((currentPlan?.stops ?? []).map((s) => [s.ref, s]));
    const contents = [...priorContents, { role: 'user', parts: [{ text: userMessage }] }];

    let lastProposal = null;

    // The same tool failing with the same code twice in a row will not recover: stop instead of
    // spending the rest of the step budget (e.g. a provider that keeps sending a malformed route).
    const repeatedFailureCode = () => {
      const [a, b] = toolCalls.slice(-2);
      return a && b && !a.ok && !b.ok && a.name === b.name && a.errorCode && a.errorCode === b.errorCode
        ? b.errorCode
        : null;
    };
    const stopRepeated = (code) => {
      trace.add({ kind: 'guard', name: 'repeat_guard', ok: false, errorCode: code, ms: 0, summary: `stopped: repeated ${safeCode(code)}` });
      console.error(redact(`[planner] REPEATED_FAILURE ${safeCode(code)}`));
      emitLog({ startMs, meta, success: false, toolCalls, errorCode: code });
      return finish({ status: 'failed', fallback: 'manual_entry', code });
    };

    for (let step = 0; step < maxSteps; step += 1) {
      let response;
      const modelT0 = Date.now();
      try {
        response = await model.generate({
          system,
          contents,
          tools: declarations,
        });
      } catch (err) {
        logError(err);
        const code = err?.code ?? 'INTERNAL';
        trace.add({
          kind: 'model', name: model.name, ok: false, errorCode: code, ms: Date.now() - modelT0,
          summary: `failed: ${safeCode(code)}`,
        });
        emitLog({ startMs, meta, success: false, toolCalls, errorCode: code });
        return finish({ status: 'failed', fallback: 'manual_entry', code });
      }
      const requested = (Array.isArray(response.calls) ? response.calls : []).map((c) => safeName(c?.name));
      trace.add({
        kind: 'model', name: model.name, ok: true, ms: Date.now() - modelT0,
        summary: requested.length ? `requested: ${requested.join(', ')}` : 'requested: nothing',
      });

      const usage = response.usage;
      if (Number.isFinite(usage?.promptTokenCount)) {
        meta.tokensIn = (meta.tokensIn ?? 0) + usage.promptTokenCount;
      }
      if (Number.isFinite(usage?.candidatesTokenCount)) {
        meta.tokensOut = (meta.tokensOut ?? 0) + usage.candidatesTokenCount;
      }

      if (response.modelContent) {
        contents.push(response.modelContent);
      }

      const calls = Array.isArray(response.calls) ? response.calls : [];
      const functionResponses = [];

      for (const call of calls) {
        const repeatedBefore = repeatedFailureCode();
        if (repeatedBefore) return stopRepeated(repeatedBefore);
        const { name, args } = call;
        const tool = tools.get(name);
        const toolT0 = Date.now();
        const rejectRow = (code) =>
          trace.add({ kind: 'tool', name, ok: false, errorCode: code, ms: Date.now() - toolT0, summary: `rejected: ${code}` });

        if (!tool) {
          rejectRow('TOOL_NOT_ALLOWED');
          toolCalls.push({ name, ok: false, errorCode: 'TOOL_NOT_ALLOWED' });
          functionResponses.push({
            functionResponse: {
              name,
              response: { result: { error: 'TOOL_NOT_ALLOWED' } },
            },
          });
          continue;
        }

        if (tool.requiresConfirmation) {
          if (lastProposal) {
            toolCalls.push({ name, ok: true, errorCode: null });
            emitLog({ startMs, meta, success: true, toolCalls, errorCode: null });
            return finish(lastProposal);
          }
          rejectRow('NO_PROPOSAL');
          toolCalls.push({ name, ok: false, errorCode: 'NO_PROPOSAL' });
          functionResponses.push({
            functionResponse: {
              name,
              response: { result: { error: 'NO_PROPOSAL' } },
            },
          });
          continue;
        }

        const parsed = tool.schema.safeParse(args ?? {});
        if (!parsed.success) {
          rejectRow('INVALID_ARGS');
          toolCalls.push({ name, ok: false, errorCode: 'INVALID_ARGS' });
          functionResponses.push({
            functionResponse: {
              name,
              response: { result: { error: 'INVALID_ARGS', issues: parsed.error.issues } },
            },
          });
          continue;
        }

        if (name === 'ask_clarification') {
          const { refs: optionRefs, added } = clarificationOptionRefs(
            parsed.data.candidateRefs,
            ctx,
            effectiveUserText
          );
          const options = optionRefs
            .map((ref) => ctx.places.get(ref))
            .map((p) => ({ ref: p.ref, label: p.label, address: p.address }));

          trace.add({
            kind: 'tool', name, ok: true, ms: Date.now() - toolT0,
            summary: `asked: ${options.length} ${options.length === 1 ? 'option' : 'options'}`,
          });
          if (added) {
            trace.add({ kind: 'guard', name: 'clarification_guard', ok: true, ms: 0, summary: 'clarification enforced: verified_options' });
          }
          toolCalls.push({ name, ok: true, errorCode: null });
          emitLog({ startMs, meta, success: true, toolCalls, errorCode: null });
          return finish({
            status: 'needs_clarification',
            question: parsed.data.question,
            options,
            state: buildState(contents, ctx),
            ...(added ? { enforcedBy: 'server', reason: 'verified_options' } : {}),
          });
        }

        if (name === 'propose_plan') {
          const { stops: rawStops, notes } = parsed.data;
          let { deadlineLocalTime } = parsed.data;
          const missingRef = rawStops.find((s) => !ctx.places.has(s.ref));
          if (missingRef) {
            rejectRow('UNKNOWN_REF');
            toolCalls.push({ name, ok: false, errorCode: 'UNKNOWN_REF' });
            functionResponses.push({
              functionResponse: {
                name,
                response: { result: { error: 'UNKNOWN_REF' } },
              },
            });
            continue;
          }

          // A destination the user named must be in the plan; the model is told so and can retry.
          const destination = namedDestination(ctx, effectiveUserText);
          if (destination && !includesDestination(rawStops.map((s) => s.ref), destination, ctx.places)) {
            rejectRow('DESTINATION_MISSING');
            toolCalls.push({ name, ok: false, errorCode: 'DESTINATION_MISSING' });
            functionResponses.push({
              functionResponse: {
                name,
                response: {
                  result: {
                    error: 'DESTINATION_MISSING',
                    message: `destination missing: ${destinationName(destination.name)}`,
                  },
                },
              },
            });
            continue;
          }

          trace.add({
            kind: 'tool', name, ok: true, ms: Date.now() - toolT0,
            summary: `${rawStops.length} ${rawStops.length === 1 ? 'stop' : 'stops'} proposed`,
          });

          const groundingIssue = await checkStopGrounding(
            rawStops,
            ctx,
            effectiveUserText,
            tools.get('geocode_place'),
            trace
          );
          if (groundingIssue) {
            trace.add({
              kind: 'guard', name: 'grounding_guard', ok: true, ms: 0,
              summary: `clarification enforced: ${groundingIssue.reason}`,
            });
            const normalizedTerm = normalizeQuery(groundingIssue.term);
            const options = groundingIssue.optionRefs
              .slice(0, 4)
              .map((ref) => ctx.places.get(ref))
              .filter(Boolean)
              .map((p) => ({ ref: p.ref, label: p.label, address: p.address }));
            toolCalls.push({ name, ok: false, errorCode: 'CLARIFICATION_ENFORCED' });
            emitLog({ startMs, meta, success: true, toolCalls, errorCode: 'CLARIFICATION_ENFORCED' });
            return finish({
              status: 'needs_clarification',
              question: `Which ${normalizedTerm} did you mean?`,
              options,
              state: buildState(contents, ctx),
              enforcedBy: 'server',
              reason: groundingIssue.reason,
            });
          }

          if (currentPlan) {
            // A kept stop keeps the constraints the model does not restate. openAtArrival always has a
            // value after validation ('prefer' by default), so a saved 'must' is not loosened by omission.
            rawStops.forEach((s, i) => {
              const kept = currentByRef.get(s.ref)?.constraints;
              if (!kept) return;
              const merged = { ...kept, ...(s.constraints ?? {}) };
              if (kept.openAtArrival === 'must') merged.openAtArrival = 'must';
              rawStops[i] = { ...s, constraints: merged };
            });
            // The deadline stays unless the user's words change it ("by 5 pm", "no deadline").
            const keptDeadline = currentPlan.deadlineLocalTime ?? undefined;
            if (!changesDeadline(userText) && deadlineLocalTime !== keptDeadline) {
              deadlineLocalTime = keptDeadline;
              trace.add({
                kind: 'deterministic', name: 'deadline', ok: true, ms: 0,
                summary: keptDeadline ? `deadline kept: ${keptDeadline}` : 'deadline kept: none',
              });
            }
          }

          // Deadline: a time in the user's own words wins over the model's (parsed in code, timeParse.js).
          // A follow-up's words first, then the original request; on a change, only words that change it.
          let deadlineDate = null;
          const deadlineTexts = currentPlan
            ? (changesDeadline(userText) ? [userText] : [])
            : [userText, ctx.originalUserText];
          const fromText = deadlineTexts.map((t) => parseDeadlineText(t, clientNowIso)).find(Boolean);
          if (fromText) {
            deadlineLocalTime = fromText.localTime;
            deadlineDate = fromText.deadline;
            trace.add({
              kind: 'deterministic', name: 'deadline', ok: true, ms: 0,
              summary: `deadline from user text: ${fromText.phrase} -> ${formatLocalTime12(fromText.localTime)}`,
            });
          } else if (
            !deadlineLocalTime &&
            parsed.data.deadlineInMinutes !== undefined &&
            (!currentPlan || changesDeadline(userText))
          ) {
            const rel = relativeDeadline(parsed.data.deadlineInMinutes, clientNowIso);
            if (rel) {
              deadlineLocalTime = rel.localTime;
              deadlineDate = rel.deadline;
              trace.add({
                kind: 'deterministic', name: 'deadline', ok: true, ms: 0,
                summary: `deadline from model: in ${parsed.data.deadlineInMinutes} min -> ${formatLocalTime12(rel.localTime)}`,
              });
            }
          }
          const deadlineLabel = fromText?.label
            ?? (deadlineDate && parsed.data.deadlineInMinutes !== undefined
              ? `${parsed.data.deadlineInMinutes} min deadline (${formatLocalTime12(deadlineLocalTime)})`
              : deadlineLocalTime ? `${formatLocalTime12(deadlineLocalTime)} deadline` : null);

          // The final destination is always required, whatever the model sent.
          const lastIdx = rawStops.length - 1;
          if (rawStops[lastIdx].required !== true) {
            rawStops[lastIdx] = { ...rawStops[lastIdx], required: true };
            trace.add({ kind: 'deterministic', name: 'destination', ok: true, ms: 0, summary: 'destination marked required' });
          }
          let resolvedStops = rawStops.map((s, idx) => {
            const place = ctx.places.get(s.ref);
            const category = s.category ?? place.category ?? null;
            return buildStop(ctx, place, {
              category,
              required: s.required,
              durationMin: idx === lastIdx ? 0 : getStopDurationMin(category),
              constraints: normalizeConstraints(s.constraints),
            });
          });

          const computeRouteTool = tools.get('compute_route');
          let route;
          const routeStats = {};
          const routeT0 = Date.now();
          try {
            route = await runWithRetry(
              () => computeRouteTool.run({ refs: ['origin', ...resolvedStops.map((s) => s.ref)] }, ctx),
              routeStats
            );
            trace.add({
              kind: 'tool', name: 'compute_route', ok: true, retries: routeStats.retries,
              ms: Date.now() - routeT0, summary: routeSummary(route),
            });
          } catch (err) {
            logError(err);
            const code = err instanceof ProviderError ? err.code : 'PROVIDER_ERROR';
            trace.add({
              kind: 'tool', name: 'compute_route', ok: false, errorCode: code, retries: routeStats.retries,
              ms: Date.now() - routeT0, summary: errorSummary(err, code),
            });
            toolCalls.push({ name, ok: false, errorCode: code });
            functionResponses.push({
              functionResponse: {
                name,
                response: { result: { error: code } },
              },
            });
            continue;
          }

          const now = new Date(clientNowIso);

          // Code picks which nearby result each stop uses, then checks must constraints, both at each
          // stop's computed arrival time. Any change is re-routed once.
          const firstArrivals = stopArrivalTimes(route, resolvedStops, now);
          const selected = selectNearbyStops(resolvedStops, firstArrivals, ctx, effectiveUserText);
          const enforced = enforceMustConstraints(selected.stops, firstArrivals, ctx);
          let swaps = [];
          if (selected.picks.length > 0 || enforced.swaps.length > 0) {
            for (const pick of selected.picks) {
              trace.add({
                kind: 'deterministic', name: 'selection', ok: true, ms: 0,
                summary: `code selected ${safeLabel(pick.to)}${detourText(pick.toDetourM)} over model choice ${safeLabel(pick.from)}${detourText(pick.fromDetourM)}`,
              });
            }
            for (const sw of enforced.swaps) {
              trace.add({
                kind: 'deterministic', name: 'constraints', ok: true, ms: 0,
                summary: `constraint: swapped ${safeLabel(sw.from)} -> ${safeLabel(sw.to)} (${sw.reason})`,
              });
            }
            const rerouteStats = {};
            const rerouteT0 = Date.now();
            try {
              route = await runWithRetry(
                () => computeRouteTool.run({ refs: ['origin', ...enforced.stops.map((s) => s.ref)] }, ctx),
                rerouteStats
              );
              resolvedStops = enforced.stops;
              swaps = enforced.swaps;
              trace.add({
                kind: 'tool', name: 'compute_route', ok: true, retries: rerouteStats.retries,
                ms: Date.now() - rerouteT0, summary: routeSummary(route),
              });
            } catch (err) {
              // Keep the original stops and route; the unmet constraint is reported as a conflict below.
              logError(err);
              const code = err instanceof ProviderError ? err.code : 'PROVIDER_ERROR';
              trace.add({
                kind: 'tool', name: 'compute_route', ok: false, errorCode: code, retries: rerouteStats.retries,
                ms: Date.now() - rerouteT0, summary: errorSummary(err, code),
              });
            }
          }
          const checked = annotateStops(resolvedStops, { route, now, places: ctx.places, origin: ctx.origin });
          resolvedStops = checked.stops;
          for (const reason of checked.conflicts) {
            trace.add({ kind: 'deterministic', name: 'constraints', ok: false, ms: 0, summary: `constraint not met: ${safeLabel(reason, 80)}` });
          }

          const deadline = deadlineDate
            ?? (deadlineLocalTime ? deadlineFromLocal(deadlineLocalTime, clientNowIso) : null);
          const feasibility = evaluatePlan({ route, stops: resolvedStops, now, deadline, deadlineLabel });
          trace.add({ kind: 'deterministic', name: 'feasibility', ok: true, ms: 0, summary: feasibilitySummary(feasibility) });

          let altOptions = [];
          if (!feasibility.feasible && computeRouteTool) {
            const altT0 = Date.now();
            const refByCoord = new Map();
            refByCoord.set(`${ctx.origin.lat},${ctx.origin.lon}`, 'origin');
            const swapCandidates = lowerDetourCandidates(resolvedStops, stopArrivalTimes(route, resolvedStops, now), ctx);
            for (const s of [...resolvedStops, ...swapCandidates.flat()]) {
              refByCoord.set(`${s.lat},${s.lon}`, s.ref);
            }
            try {
              altOptions = await alternatives({
                stops: resolvedStops,
                origin: ctx.origin,
                now,
                deadline,
                baseRoute: route,
                clientNowIso,
                swapCandidates,
                routeFn: (waypoints) =>
                  computeRouteTool.run(
                    { refs: waypoints.map((w) => refByCoord.get(`${w.lat},${w.lon}`)) },
                    ctx
                  ),
              });
            } catch (err) {
              logError(err);
              altOptions = [];
            }
            // Dropping a stop changes arrival times, so each alternative gets its own checks.
            altOptions = altOptions.map((alt) => ({
              ...alt,
              stops: annotateStops(alt.stops, { route: alt.route, now, places: ctx.places, origin: ctx.origin }).stops,
            }));
            const feasibleCount = altOptions.filter((a) => a.feasible).length;
            trace.add({
              kind: 'deterministic', name: 'alternatives', ok: true, ms: Date.now() - altT0,
              summary: `${altOptions.length} alternatives, ${feasibleCount} feasible`,
            });
          }

          const plan = {
            stops: resolvedStops,
            route,
            feasibility,
            alternatives: altOptions,
            // Constraint results: swaps made in code, unmet musts (conflict), unmet preferences (warnings).
            constraints: { swaps, conflicts: checked.conflicts, warnings: checked.warnings },
            conflict: checked.conflicts.length > 0,
            unverifiable: checked.unverifiable,
            ...(deadlineLocalTime ? { deadlineLocalTime } : {}),
            ...(notes !== undefined ? { notes } : {}),
            ...(Array.from(ctx.places.values()).some((p) => p.demoInjected) ? { demoInjected: true } : {}),
          };

          lastProposal = {
            status: 'awaiting_confirmation',
            plan,
            state: buildState(contents, ctx),
          };

          toolCalls.push({ name, ok: true, errorCode: null });
          emitLog({ startMs, meta, success: true, toolCalls, errorCode: null });
          return finish(lastProposal);
        }

        const stats = {};
        try {
          const result = await runWithRetry(() => tool.run(parsed.data, ctx), stats);
          const failed = Boolean(result && typeof result === 'object' && !Array.isArray(result) && result.error);
          trace.add({
            kind: 'tool', name, ok: !failed, errorCode: failed ? result.error : undefined, retries: stats.retries,
            ms: Date.now() - toolT0, summary: toolResultSummary(name, result),
          });
          if (failed) {
            toolCalls.push({ name, ok: false, errorCode: result.error });
          } else {
            toolCalls.push({ name, ok: true, errorCode: null });
            if (name === 'search_nearby_places' && Array.isArray(result)) {
              const warning = result.find((p) => p.warning)?.warning;
              ctx.nearbyCalls.push({
                category: parsed.data.category,
                nearRef: parsed.data.nearRef,
                ...(warning ? { warning } : {}),
                items: result.map((p) => ({
                  ref: p.ref,
                  label: p.label,
                  address: p.address ?? null,
                  openNow: p.openNow ?? null,
                })),
              });
            }
          }
          functionResponses.push({
            functionResponse: {
              name,
              response: { result },
            },
          });
        } catch (err) {
          logError(err);
          const code = err instanceof ProviderError ? err.code : 'TOOL_ERROR';
          trace.add({
            kind: 'tool', name, ok: false, errorCode: code, retries: stats.retries,
            ms: Date.now() - toolT0, summary: errorSummary(err, code),
          });
          toolCalls.push({ name, ok: false, errorCode: code });
          functionResponses.push({
            functionResponse: {
              name,
              response: { result: { error: code } },
            },
          });
        }
      }

      const repeated = repeatedFailureCode();
      if (repeated) return stopRepeated(repeated);

      if (functionResponses.length > 0) {
        contents.push({ role: 'user', parts: functionResponses });
      }
    }

    console.error(redact('[planner] MAX_STEPS_EXCEEDED Step limit reached'));
    emitLog({ startMs, meta, success: false, toolCalls, errorCode: 'MAX_STEPS_EXCEEDED' });
    return finish({ status: 'failed', fallback: 'manual_entry', code: 'MAX_STEPS_EXCEEDED' });
  }

  return { run };
}
