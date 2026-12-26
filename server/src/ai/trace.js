// Agent trace: an ordered, redacted record of what the planner did, shown to the user.
// Rows carry names, codes, counts, distances and timings only. Never user text, tool args,
// coordinates or raw untrusted text. The exceptions are constraint and selection rows, which name the
// provider places swapped or picked by code (labels only, URLs removed, length capped).

const SAFE_NAME_RE = /^[a-z][a-z0-9_]{0,39}$/;
const SAFE_CODE_RE = /^[A-Z][A-Z0-9_]{0,39}$/;

// Tool names come from the model, so treat them as untrusted too.
export function safeName(name) {
  return typeof name === 'string' && SAFE_NAME_RE.test(name) ? name : 'invalid_tool_name';
}

export function safeCode(code) {
  return typeof code === 'string' && SAFE_CODE_RE.test(code) ? code : 'ERROR';
}

// A provider place label, safe to show in a trace row.
export function safeLabel(label, max = 60) {
  const text = String(label ?? '').replace(/https?:\/\/\S+|www\.\S+/gi, '').replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text || 'place';
}

function round1(n) {
  return Math.round(n * 10) / 10;
}

export function routeSummary(route) {
  const km = Number.isFinite(route?.distanceKm)
    ? route.distanceKm
    : Number.isFinite(route?.distanceM)
      ? route.distanceM / 1000
      : NaN;
  const min = Number.isFinite(route?.durationMin)
    ? route.durationMin
    : Number.isFinite(route?.durationS)
      ? route.durationS / 60
      : NaN;
  if (!Number.isFinite(km) || !Number.isFinite(min)) return 'route returned no distance or duration';
  return `route ${round1(km)} km / ${Math.round(min)} min`;
}

export function feasibilitySummary(feasibility) {
  const total = Math.round(feasibility?.totalMin ?? 0);
  const slack = feasibility?.slackMin;
  if (!Number.isFinite(slack)) return `feasible, ${total} min, no deadline`;
  const available = Math.round(total + slack);
  if (feasibility.feasible) return `feasible, ${Math.round(slack)} min slack`;
  return `infeasible: ${total} min vs ${available} min deadline`;
}

export function errorSummary(err, code) {
  return err?.demo ? 'simulated outage (demo)' : `failed: ${code}`;
}

export function createTrace() {
  const rows = [];
  return {
    rows,
    add({ kind, name, ok, errorCode, retries, ms, summary }) {
      rows.push({
        step: rows.length + 1,
        kind,
        name: kind === 'model' ? String(name ?? 'model') : safeName(name),
        ok: Boolean(ok),
        ...(errorCode ? { errorCode: safeCode(errorCode) } : {}),
        ...(retries ? { retries } : {}),
        ms: Math.max(0, Math.round(ms ?? 0)),
        summary,
      });
    },
  };
}
