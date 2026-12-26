// Test-only model (AI_PROVIDER=fake): deterministic rules on the latest request, emitting the
// same tool-call sequences as the eval scripts. Used by the e2e suite. Never the default.
import { AiError } from '../errors.js';
import { UNVERIFIABLE } from '../planning/constraints.js';

const REQUEST_RE = /^Current local time: (\S+)\nOrigin: .*\n(?:Current plan: (.*)\n)?Request: ([\s\S]*)$/;
const PLAN_STOP_RE = /(p\d+) ([a-z_]+)( \(optional\))? "[^"]*"/g;
const USER_CHOSE_RE = /^User chose (\S+)$/i;
const LOCAL_TIME_RE = /T(\d{2}):(\d{2})/;
const DEFAULT_RADIUS_M = 5000;
const MAX_RADIUS_M = 20000;

const call = (name, args = {}) => ({ name, args });

// 'p1 gas_station "Kenmount Gas" -> p2 destination "Avalon Mall"; deadline 17:30' (see planning/modify.js).
function parsePlanLine(line) {
  if (!line) return null;
  const stops = [...line.matchAll(PLAN_STOP_RE)].map((m) => ({ ref: m[1], category: m[2], required: !m[3] }));
  const deadline = /; deadline (\d{2}:\d{2})$/.exec(line)?.[1] ?? null;
  return { stops, deadlineLocalTime: deadline };
}

// The planner's own user message, plus every call made and tool result returned since it.
// firstRequest: the earliest request of the conversation (for a deadline given before a clarification).
function readTurn(contents) {
  const requestAt = (c) => {
    const text = c?.parts?.find((p) => typeof p?.text === 'string')?.text;
    return typeof text === 'string' ? REQUEST_RE.exec(text) : null;
  };
  const first = contents.map(requestAt).find(Boolean);
  for (let i = contents.length - 1; i >= 0; i -= 1) {
    const match = requestAt(contents[i]);
    if (!match) continue;
    const parts = contents.slice(i + 1).flatMap((c) => c.parts ?? []);
    const calls = parts.filter((p) => p?.functionCall).map((p) => p.functionCall);
    const results = parts
      .filter((p) => p?.functionResponse)
      .map((p) => ({ name: p.functionResponse.name, result: p.functionResponse.response?.result }));
    return {
      nowIso: match[1],
      request: match[3].trim(),
      currentPlan: parsePlanLine(match[2]),
      firstRequest: first ? first[3].trim() : match[3].trim(),
      calls,
      results,
    };
  }
  return { nowIso: null, request: '', currentPlan: null, firstRequest: '', calls: [], results: [] };
}

function refsOf(result) {
  if (Array.isArray(result)) return result.map((p) => p.ref);
  return (result?.places ?? []).map((p) => p.ref);
}

// "HH:MM" local wall-clock time, minutes after the client's local time (same date, as the planner expects).
export function localTimePlus(nowIso, minutes) {
  const m = LOCAL_TIME_RE.exec(nowIso ?? '');
  if (!m) return null;
  const total = (Number(m[1]) * 60 + Number(m[2]) + minutes) % (24 * 60);
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(Math.floor(total / 60))}:${pad(total % 60)}`;
}

// 'before 4:30' / 'by 16:30' / 'before 4 pm' -> 'HH:MM'. Bare hours 1-7 are read as afternoon.
export function parseDeadline(text) {
  const m = /\b(?:before|by)\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\b/.exec(text);
  if (!m) return null;
  let hour = Number(m[1]);
  const minute = Number(m[2] ?? 0);
  if (m[3] === 'pm' && hour < 12) hour += 12;
  else if (m[3] === 'am' && hour === 12) hour = 0;
  else if (!m[3] && hour >= 1 && hour <= 7) hour += 12;
  if (hour > 23 || minute > 59) return null;
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

// need / must / make sure about a thing = must, otherwise prefer (same rule as the prompt).
function levelFor(text, phrase) {
  return new RegExp(`\\b(need|must|make sure)\\b[^,.;]*${phrase}`).test(text) ? 'must' : 'prefer';
}

// 'no more than 2 km out of my way' -> 2 km must; a plain 'on the way' -> 3 km prefer (same rule as the prompt).
export function parseMaxDetour(text) {
  const m = /\b(?:no more than|at most|within|under)\s+(\d+(?:\.\d+)?)\s*km\b/.exec(text);
  if (m && /out of (?:my|the) way|detour|off route/.test(text)) return { maxDetourKm: Number(m[1]), maxDetourLevel: 'must' };
  if (/\bon the way\b/.test(text)) return { maxDetourKm: 3, maxDetourLevel: 'prefer' };
  return null;
}

const isError = (r) => Boolean(r?.result && typeof r.result === 'object' && !Array.isArray(r.result) && r.result.error);

function nextCall({ nowIso, request, currentPlan, firstRequest, calls, results: allResults }) {
  const text = request.toLowerCase();

  if (text.includes('simulate timeout')) {
    throw new AiError('AI request timed out.', { status: 504, code: 'AI_TIMEOUT' });
  }

  // Recover like the eval script (case 11): a failed nearby search is retried with a larger radius.
  const last = allResults.at(-1);
  const lastCall = calls.at(-1);
  if (isError(last) && lastCall?.name === 'search_nearby_places') {
    const radiusM = Math.min((lastCall.args?.radiusM ?? DEFAULT_RADIUS_M) * 2, MAX_RADIUS_M);
    return call('search_nearby_places', { ...lastCall.args, radiusM });
  }
  // Rules below only count tool results that succeeded.
  const results = allResults.filter((r) => !isError(r));
  const step = results.length;

  const chose = USER_CHOSE_RE.exec(request);
  if (chose) {
    const chosenRef = chose[1];
    if (step === 0) return call('search_nearby_places', { category: 'gas_station', nearRef: chosenRef });
    const gasRef = refsOf(results[0].result)[0];
    const deadlineLocalTime = parseDeadline(String(firstRequest).toLowerCase());
    return call('propose_plan', {
      stops: [
        { ref: gasRef, category: 'gas_station', required: true },
        { ref: chosenRef, required: true },
      ],
      ...(deadlineLocalTime ? { deadlineLocalTime } : {}),
    });
  }

  // Mid-trip change (acceptance scenario): a pharmacy right after the gas stop, everything else kept.
  if (text.includes('add a pharmacy') && currentPlan?.stops?.length) {
    const gas = currentPlan.stops.find((s) => s.category === 'gas_station');
    if (step === 0) return call('search_nearby_places', { category: 'pharmacy', nearRef: gas?.ref ?? 'origin' });
    const pharmacyRef = refsOf(results[0].result)[0];
    const stops = currentPlan.stops.map((s) => ({
      ref: s.ref,
      ...(s.category !== 'destination' && s.category !== 'stop' ? { category: s.category } : {}),
      required: s.required,
    }));
    const at = gas ? stops.findIndex((s) => s.ref === gas.ref) + 1 : stops.length - 1;
    stops.splice(at, 0, { ref: pharmacyRef, category: 'pharmacy', required: true });
    return call('propose_plan', {
      stops,
      ...(currentPlan.deadlineLocalTime ? { deadlineLocalTime: currentPlan.deadlineLocalTime } : {}),
    });
  }

  if (text.includes('20 minutes')) {
    const searches = [
      call('geocode_place', { query: 'Avalon Mall' }),
      call('search_nearby_places', { category: 'gas_station', nearRef: 'origin' }),
      call('search_nearby_places', { category: 'pharmacy', nearRef: 'origin' }),
      call('search_nearby_places', { category: 'cafe', nearRef: 'origin' }),
    ];
    if (step < searches.length) return searches[step];
    const [dest, gas, pharmacy, cafe] = results.map((r) => refsOf(r.result)[0]);
    return call('propose_plan', {
      stops: [
        { ref: gas, category: 'gas_station', required: false },
        { ref: pharmacy, category: 'pharmacy', required: false },
        { ref: cafe, category: 'cafe', required: false },
        { ref: dest, required: true },
      ],
      deadlineLocalTime: localTimePlus(nowIso, 20),
    });
  }

  // Headline brief: 'take me to Avalon Mall, stop for gas and a quiet coffee shop with accessible parking,
  // and make sure I arrive before 4:30' (gas and the mall optional: 'find a quiet coffee shop ...').
  if (text.includes('coffee shop') || text.includes('accessible parking')) {
    const toMall = text.includes('avalon mall');
    const wantsGas = /\bgas\b/.test(text);
    const searches = [
      ...(toMall ? [call('geocode_place', { query: 'Avalon Mall' })] : []),
      ...(wantsGas ? [call('search_nearby_places', { category: 'gas_station', nearRef: toMall ? 'p1' : 'origin' })] : []),
      call('search_nearby_places', { category: 'cafe', nearRef: toMall ? 'p1' : 'origin' }),
    ];
    if (step < searches.length) return searches[step];
    const destRef = toMall ? refsOf(results[0].result)[0] : null;
    const gasRef = wantsGas ? refsOf(results[toMall ? 1 : 0].result)[0] : null;
    const cafeResult = results[searches.length - 1].result;
    const cafes = Array.isArray(cafeResult) ? cafeResult : [];
    const wantsParking = text.includes('accessible parking');
    // Like a careful model: prefer a candidate whose result already shows the fact. Code re-verifies.
    const pick = (wantsParking && cafes.find((c) => c.wheelchairParking === true)) || cafes[0];
    const qualities = UNVERIFIABLE.filter((q) => new RegExp(`\\b${q}\\b`).test(text));
    const deadlineLocalTime = parseDeadline(text);
    return call('propose_plan', {
      stops: [
        ...(gasRef ? [{ ref: gasRef, category: 'gas_station', required: true }] : []),
        {
          ref: pick?.ref,
          category: 'cafe',
          required: true,
          constraints: {
            ...(wantsParking ? { accessibleParking: levelFor(text, 'accessible parking') } : {}),
            openAtArrival: levelFor(text, 'open'),
            ...(qualities.length ? { qualities } : {}),
            ...(parseMaxDetour(text) ?? {}),
          },
        },
        ...(destRef ? [{ ref: destRef, required: true }] : []),
      ],
      ...(deadlineLocalTime ? { deadlineLocalTime } : {}),
    });
  }

  if (text.includes('the mall')) {
    if (step === 0) return call('geocode_place', { query: 'the mall' });
    return call('ask_clarification', {
      question: 'Which mall did you mean?',
      candidateRefs: refsOf(results[0].result),
    });
  }

  throw new AiError('Fake model has no rule for this request.', { code: 'AI_ERROR' });
}

export function createFakeModel() {
  return {
    name: 'fake',
    async generate({ contents }) {
      const c = nextCall(readTurn(contents));
      return {
        modelContent: { role: 'model', parts: [{ functionCall: c }] },
        calls: [c],
      };
    },
  };
}
