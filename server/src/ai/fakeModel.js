// Test-only model (AI_PROVIDER=fake): deterministic rules on the latest request, emitting the
// same tool-call sequences as the eval scripts. Used by the e2e suite. Never the default.
import { AiError } from '../errors.js';

const REQUEST_RE = /^Current local time: (\S+)\nOrigin: .*\nRequest: ([\s\S]*)$/;
const USER_CHOSE_RE = /^User chose (\S+)$/i;
const LOCAL_TIME_RE = /T(\d{2}):(\d{2})/;

const call = (name, args = {}) => ({ name, args });

// The planner's own user message, plus every tool result returned since it.
function readTurn(contents) {
  for (let i = contents.length - 1; i >= 0; i -= 1) {
    const text = contents[i]?.parts?.find((p) => typeof p?.text === 'string')?.text;
    const match = typeof text === 'string' ? REQUEST_RE.exec(text) : null;
    if (!match) continue;
    const results = contents
      .slice(i + 1)
      .flatMap((c) => c.parts ?? [])
      .filter((p) => p?.functionResponse)
      .map((p) => ({ name: p.functionResponse.name, result: p.functionResponse.response?.result }));
    return { nowIso: match[1], request: match[2].trim(), results };
  }
  return { nowIso: null, request: '', results: [] };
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

function nextCall({ nowIso, request, results }) {
  const text = request.toLowerCase();
  const step = results.length;

  if (text.includes('simulate timeout')) {
    throw new AiError('AI request timed out.', { status: 504, code: 'AI_TIMEOUT' });
  }

  const chose = USER_CHOSE_RE.exec(request);
  if (chose) {
    const chosenRef = chose[1];
    if (step === 0) return call('search_nearby_places', { category: 'gas_station', nearRef: chosenRef });
    const gasRef = refsOf(results[0].result)[0];
    return call('propose_plan', {
      stops: [
        { ref: gasRef, category: 'gas_station', required: true },
        { ref: chosenRef, required: true },
      ],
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
