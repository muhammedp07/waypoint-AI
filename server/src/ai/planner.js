import { ProviderError } from '../errors.js';
import { getStopDurationMin } from './tools.js';
import { alternatives, deadlineFromLocal, evaluatePlan } from '../planning/feasibility.js';
import { needsClarification, normalizeQuery } from '../planning/ambiguity.js';

const RETRY_DELAY_MS = 300;
const USER_CHOSE_RE = /^User chose (\S+)$/i;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createContext(origin, initialPlaces = [], initialGeocodeCalls = [], initialUserChosenRefs = []) {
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
    });
    return ref;
  }

  return { origin: originEntry, places, geocodeCalls, userChosenRefs, addPlace };
}

function buildState(contents, ctx) {
  return {
    contents: contents.slice(),
    places: Array.from(ctx.places.values()),
    geocodeCalls: ctx.geocodeCalls.map((c) => ({ query: c.query, refs: c.refs.slice() })),
    userChosenRefs: Array.from(ctx.userChosenRefs),
  };
}

function findAmbiguousGeocodeCall(stops, ctx) {
  for (const stop of stops) {
    if (ctx.userChosenRefs.has(stop.ref)) continue;
    for (const call of ctx.geocodeCalls) {
      if (call.refs.includes(stop.ref) && needsClarification({ query: call.query, results: call.refs })) {
        return call;
      }
    }
  }
  return null;
}

async function runWithRetry(fn) {
  try {
    return await fn();
  } catch (err) {
    if (!(err instanceof ProviderError)) throw err;
    await sleep(RETRY_DELAY_MS);
    return fn();
  }
}

export function createPlanner({ model, tools, prompt, maxSteps = 8, logEvent = () => { } }) {
  const declarations = Array.from(tools.values()).map((t) => t.declaration);

  function emitLog({ startMs, success, toolCalls, errorCode }) {
    logEvent({
      kind: 'plan',
      model: model.name,
      promptVersion: prompt.version,
      latencyMs: Date.now() - startMs,
      success,
      toolCalls,
      errorCode: errorCode ?? null,
    });
  }

  async function run({ userText, origin, clientNowIso, history }) {
    const startMs = Date.now();
    const toolCalls = [];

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
    const ctx = createContext(origin, initialPlaces, initialGeocodeCalls, initialUserChosenRefs);

    const choseMatch = typeof userText === 'string' ? USER_CHOSE_RE.exec(userText.trim()) : null;
    if (choseMatch) {
      ctx.userChosenRefs.add(choseMatch[1]);
    }

    const priorContents = Array.isArray(history)
      ? history.slice()
      : Array.isArray(history?.contents)
        ? history.contents.slice()
        : [];

    const userMessage = `Current local time: ${clientNowIso}\nOrigin: origin (${ctx.origin.label})\nRequest: ${userText}`;
    const contents = [...priorContents, { role: 'user', parts: [{ text: userMessage }] }];

    let lastProposal = null;

    for (let step = 0; step < maxSteps; step += 1) {
      let response;
      try {
        response = await model.generate({
          system: prompt.system,
          contents,
          tools: declarations,
        });
      } catch (err) {
        console.error('[planner]', err?.name, err?.code, err?.message, err?.stack?.split('\n')[1]);
        const code = err?.code ?? 'INTERNAL';
        emitLog({ startMs, success: false, toolCalls, errorCode: code });
        return { status: 'failed', fallback: 'manual_entry', code };
      }

      if (response.modelContent) {
        contents.push(response.modelContent);
      }

      const calls = Array.isArray(response.calls) ? response.calls : [];
      const functionResponses = [];

      for (const call of calls) {
        const { name, args } = call;
        const tool = tools.get(name);

        if (!tool) {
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
            emitLog({ startMs, success: true, toolCalls, errorCode: null });
            return lastProposal;
          }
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
          const options = parsed.data.candidateRefs
            .map((ref) => ctx.places.get(ref))
            .filter(Boolean)
            .map((p) => ({ ref: p.ref, label: p.label, address: p.address }));

          toolCalls.push({ name, ok: true, errorCode: null });
          emitLog({ startMs, success: true, toolCalls, errorCode: null });
          return {
            status: 'needs_clarification',
            question: parsed.data.question,
            options,
            state: buildState(contents, ctx),
          };
        }

        if (name === 'propose_plan') {
          const { stops: rawStops, deadlineLocalTime, notes } = parsed.data;
          const missingRef = rawStops.find((s) => !ctx.places.has(s.ref));
          if (missingRef) {
            toolCalls.push({ name, ok: false, errorCode: 'UNKNOWN_REF' });
            functionResponses.push({
              functionResponse: {
                name,
                response: { result: { error: 'UNKNOWN_REF' } },
              },
            });
            continue;
          }

          const ambiguousCall = findAmbiguousGeocodeCall(rawStops, ctx);
          if (ambiguousCall) {
            const normalizedQuery = normalizeQuery(ambiguousCall.query);
            const options = ambiguousCall.refs
              .slice(0, 4)
              .map((ref) => ctx.places.get(ref))
              .filter(Boolean)
              .map((p) => ({ ref: p.ref, label: p.label, address: p.address }));
            toolCalls.push({ name, ok: false, errorCode: 'CLARIFICATION_ENFORCED' });
            emitLog({ startMs, success: true, toolCalls, errorCode: 'CLARIFICATION_ENFORCED' });
            return {
              status: 'needs_clarification',
              question: `Which ${normalizedQuery} did you mean?`,
              options,
              state: buildState(contents, ctx),
              enforcedBy: 'server',
            };
          }

          const lastIdx = rawStops.length - 1;
          const resolvedStops = rawStops.map((s, idx) => {
            const place = ctx.places.get(s.ref);
            const category = s.category ?? place.category ?? null;
            return {
              ref: place.ref,
              label: place.label,
              address: place.address,
              lat: place.lat,
              lon: place.lon,
              category,
              required: s.required,
              durationMin: idx === lastIdx ? 0 : getStopDurationMin(category),
            };
          });

          const computeRouteTool = tools.get('compute_route');
          let route;
          try {
            route = await runWithRetry(() =>
              computeRouteTool.run({ refs: ['origin', ...resolvedStops.map((s) => s.ref)] }, ctx)
            );
          } catch (err) {
            console.error('[planner]', err?.name, err?.code, err?.message, err?.stack?.split('\n')[1]);
            const code = err instanceof ProviderError ? err.code : 'PROVIDER_ERROR';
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
          const deadline = deadlineLocalTime
            ? deadlineFromLocal(deadlineLocalTime, clientNowIso)
            : null;
          const feasibility = evaluatePlan({ route, stops: resolvedStops, now, deadline });

          let altOptions = [];
          if (!feasibility.feasible && computeRouteTool) {
            const refByCoord = new Map();
            refByCoord.set(`${ctx.origin.lat},${ctx.origin.lon}`, 'origin');
            for (const s of resolvedStops) {
              refByCoord.set(`${s.lat},${s.lon}`, s.ref);
            }
            try {
              altOptions = await alternatives({
                stops: resolvedStops,
                origin: ctx.origin,
                now,
                deadline,
                routeFn: (waypoints) =>
                  computeRouteTool.run(
                    { refs: waypoints.map((w) => refByCoord.get(`${w.lat},${w.lon}`)) },
                    ctx
                  ),
              });
            } catch (err) {
              console.error('[planner]', err?.name, err?.code, err?.message, err?.stack?.split('\n')[1]);
              altOptions = [];
            }
          }

          const plan = {
            stops: resolvedStops,
            route,
            feasibility,
            alternatives: altOptions,
            ...(notes !== undefined ? { notes } : {}),
          };

          lastProposal = {
            status: 'awaiting_confirmation',
            plan,
            state: buildState(contents, ctx),
          };

          toolCalls.push({ name, ok: true, errorCode: null });
          emitLog({ startMs, success: true, toolCalls, errorCode: null });
          return lastProposal;
        }

        try {
          const result = await runWithRetry(() => tool.run(parsed.data, ctx));
          if (result && typeof result === 'object' && !Array.isArray(result) && result.error) {
            toolCalls.push({ name, ok: false, errorCode: result.error });
          } else {
            toolCalls.push({ name, ok: true, errorCode: null });
          }
          functionResponses.push({
            functionResponse: {
              name,
              response: { result },
            },
          });
        } catch (err) {
          console.error('[planner]', err?.name, err?.code, err?.message, err?.stack?.split('\n')[1]);
          const code = err instanceof ProviderError ? err.code : 'TOOL_ERROR';
          toolCalls.push({ name, ok: false, errorCode: code });
          functionResponses.push({
            functionResponse: {
              name,
              response: { result: { error: code } },
            },
          });
        }
      }

      if (functionResponses.length > 0) {
        contents.push({ role: 'user', parts: functionResponses });
      }
    }

    console.error('[planner]', undefined, 'MAX_STEPS_EXCEEDED', 'Step limit reached', undefined);
    emitLog({ startMs, success: false, toolCalls, errorCode: 'MAX_STEPS_EXCEEDED' });
    return { status: 'failed', fallback: 'manual_entry', code: 'MAX_STEPS_EXCEEDED' };
  }

  return { run };
}
