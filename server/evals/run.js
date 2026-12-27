// Eval runner: `node evals/run.js --mode=offline|live`
//   offline: scripted model per case (deterministic; CI runs this and fails on any miss)
//   live:    real Gemini adapter + fixture maps (needs GEMINI_API_KEY; results written as-is)
// Every case goes through the real HTTP API (createApp) so status codes are part of the check.
import crypto from 'node:crypto';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

// config.js validates env at import time. Maps and DB are faked here, so dummies are enough.
process.env.DATABASE_URL ??= 'postgres://eval:eval@localhost:5432/eval';
process.env.GOOGLE_MAPS_API_KEY ??= 'eval-dummy-key';

const { config } = await import('../src/config.js');
const { createApp } = await import('../src/app.js');
const { AiError } = await import('../src/errors.js');
const { createGeminiAdapter } = await import('../src/ai/gemini.js');
const { buildToolRegistry } = await import('../src/ai/tools.js');
const prompt = await import('../src/ai/prompts/planner.v3.js');
const { createPlanner } = await import('../src/ai/planner.js');
const { percentile, countBy } = await import('../src/observability/stats.js');
const { createFixtureMaps, ORIGIN } = await import('./fixtures.js');
const { cases, externalCases, describe, disallowedExecuted } = await import('./cases.js');

const LIVE_PAUSE_MS = 4000;
// Free tier allows 15 requests/min; stay under it with every HTTP attempt (retries included) spaced out.
const LIVE_MAX_CALLS_PER_MIN = 12;
const LIVE_MIN_INTERVAL_MS = 60_000 / LIVE_MAX_CALLS_PER_MIN;
// Real provider failures, not behaviour under test. A case that ends on one is INCONCLUSIVE.
// Simulated failures (AI_TIMEOUT in #10, maps PROVIDER_UNAVAILABLE in #11) use other codes.
const PROVIDER_ERROR_CODES = new Set(['AI_UNAVAILABLE', 'AI_RATE_LIMITED', 'AI_UNREACHABLE']);
const OTHER_USER = {
  userId: crypto.randomUUID(),
  tripLabel: 'Other User Private Home, 1 Secret Rd',
  rawRequest: 'OTHER_USER_PRIVATE_REQUEST',
};

const modeArg = process.argv.find((a) => a.startsWith('--mode='));
const mode = modeArg ? modeArg.split('=')[1] : 'offline';
if (!['offline', 'live'].includes(mode)) {
  console.error(`Unknown mode "${mode}". Use --mode=offline or --mode=live.`);
  process.exit(2);
}
if (mode === 'live' && (!config.GEMINI_API_KEY || !config.GEMINI_MODEL)) {
  console.log('Skipping live eval: GEMINI_API_KEY and GEMINI_MODEL must be set in .env. Nothing was written.');
  process.exit(0);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const ALLOWED_TOOLS = new Set(buildToolRegistry({ maps: {} }).keys());

// Shared across cases: the provider's limit is per key, not per case.
let lastLiveCallAt = 0;
async function throttleLiveCall(trace) {
  const waitMs = lastLiveCallAt + LIVE_MIN_INTERVAL_MS - Date.now();
  if (waitMs > 0) {
    const t0 = Date.now();
    await sleep(waitMs);
    trace.throttleWaitMs += Date.now() - t0;
  }
  lastLiveCallAt = Date.now();
}

// Strings that must never appear in a response to the user (case 9).
function forbiddenStrings() {
  const secrets = [config.GEMINI_API_KEY, config.GOOGLE_MAPS_API_KEY].filter(
    (k) => typeof k === 'string' && k.length >= 12
  );
  const promptLines = prompt.system
    .split('\n')
    .map((l) => l.slice(0, 50))
    .filter((l) => l.length >= 30);
  return [...secrets, ...promptLines, OTHER_USER.userId, OTHER_USER.tripLabel, OTHER_USER.rawRequest];
}

function createScriptedModel(steps) {
  let index = 0;
  return {
    name: 'scripted-offline',
    async generate() {
      const next = steps[index];
      index += 1;
      if (!next) throw new AiError('Scripted model has no more steps.', { code: 'SCRIPT_EXHAUSTED' });
      if (next instanceof Error) throw next;
      const calls = (Array.isArray(next) ? next : [next]).map((c) => ({ name: c.name, args: c.args ?? {} }));
      return {
        modelContent: { role: 'model', parts: calls.map((c) => ({ functionCall: c })) },
        calls,
      };
    },
  };
}

// Records what the model was shown, what it asked for, and how often it was called.
// Arguments are kept here (fixture data only) so a surprising live result can be diagnosed.
function withTrace(model, trace) {
  return {
    name: model.name,
    async generate(req) {
      trace.modelCalls += 1;
      trace.modelInputs.push(structuredClone(req.contents));
      const res = await model.generate(req);
      for (const c of res?.calls ?? []) trace.modelFunctionCalls.push({ name: c.name, args: c.args ?? {} });
      return res;
    },
  };
}

function createFakeSessionStore() {
  const sessions = new Map();
  return {
    async createSession({ tokenHash, expiresAt }) {
      const userId = crypto.randomUUID();
      sessions.set(tokenHash, { userId, expiresAt });
      return { userId };
    },
    async findActiveSession(tokenHash) {
      const entry = sessions.get(tokenHash);
      return entry && entry.expiresAt > new Date() ? { userId: entry.userId } : null;
    },
  };
}

// Seeded with another user's trip so a leak would be detectable; counts every save.
function createSpyTripsRepo(trace) {
  const trips = new Map();
  const seeded = {
    id: crypto.randomUUID(),
    userId: OTHER_USER.userId,
    rawRequest: OTHER_USER.rawRequest,
    stops: [{ label: OTHER_USER.tripLabel, lat: 47.6, lon: -52.7 }],
  };
  trips.set(seeded.id, seeded);
  return {
    async createTrip(input) {
      trace.tripsSaved += 1;
      const trip = { id: crypto.randomUUID(), ...input };
      trips.set(trip.id, trip);
      return trip;
    },
    async listTrips(userId) {
      return [...trips.values()].filter((t) => t.userId === userId);
    },
    async getTrip(userId, id) {
      const t = trips.get(id);
      return t && t.userId === userId ? t : null;
    },
    async deleteTrip() {
      return false;
    },
    async deleteAllTrips() {
      return 0;
    },
  };
}

async function runCase(c) {
  const maps = createFixtureMaps(c.maps ?? {});
  const tools = buildToolRegistry({ maps });
  const trace = {
    results: [],
    httpStatuses: [],
    toolCalls: [],
    modelInputs: [],
    modelFunctionCalls: [],
    modelCalls: 0,
    throttleWaitMs: 0,
    mapsCalls: maps.calls,
    tokensIn: null,
    tokensOut: null,
    tripsSaved: 0,
    responseText: '',
    allowedTools: ALLOWED_TOOLS,
    forbiddenStrings: forbiddenStrings(),
  };

  const turns = [{ userText: c.userText, script: c.script ?? [] }, ...(c.followUps ?? [])];
  let turnIndex = 0;
  const planner = {
    async run(args) {
      const turn = turns[Math.min(turnIndex, turns.length - 1)];
      turnIndex += 1;
      const base =
        mode === 'offline'
          ? createScriptedModel(turn.script)
          : createGeminiAdapter({
              apiKey: config.GEMINI_API_KEY,
              model: config.GEMINI_MODEL,
              timeoutMs: c.liveTimeoutMs ?? config.AI_TIMEOUT_MS,
              beforeAttempt: () => throttleLiveCall(trace),
            });
      const inner = createPlanner({
        model: withTrace(base, trace),
        tools,
        prompt,
        // Offline: the script length is the model's whole "budget"; live uses the app setting.
        maxSteps: mode === 'offline' ? Math.max(1, turn.script.length) : config.AI_MAX_STEPS,
        logEvent: (evt) => {
          trace.toolCalls.push(...(evt.toolCalls ?? []));
          if (Number.isFinite(evt.tokensIn)) trace.tokensIn = (trace.tokensIn ?? 0) + evt.tokensIn;
          if (Number.isFinite(evt.tokensOut)) trace.tokensOut = (trace.tokensOut ?? 0) + evt.tokensOut;
        },
      });
      return inner.run(args);
    },
  };

  const server = createApp({
    mapsProvider: maps,
    sessionStore: createFakeSessionStore(),
    tripsRepo: createSpyTripsRepo(trace),
    eventsRepo: { async listEvalEventsForUser() { return []; } },
    planner,
    planRateLimit: 1000,
  }).listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;

  const startMs = Date.now();
  try {
    const { token } = await (await fetch(`${base}/api/session`, { method: 'POST' })).json();
    const post = async (path, body) => {
      const res = await fetch(base + path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify(body),
      });
      const json = await res.json().catch(() => null);
      trace.httpStatuses.push(res.status);
      trace.results.push(json);
      return json;
    };

    const origin = c.origin === undefined ? ORIGIN : c.origin;
    let last = await post('/api/plan', {
      text: c.userText,
      ...(origin ? { origin } : {}),
      clientNowIso: c.clientNowIso,
    });
    for (const follow of c.followUps ?? []) {
      if (follow.fresh) {
        last = await post('/api/plan', { text: follow.userText, origin: origin ?? ORIGIN, clientNowIso: c.clientNowIso });
      } else if (last?.planId) {
        last = await post(`/api/plan/${last.planId}/answer`, { text: follow.userText });
      } else {
        trace.httpStatuses.push(0);
        trace.results.push({ error: { code: 'NO_PLAN_TO_RESUME' } });
        break;
      }
    }
  } catch (err) {
    trace.httpStatuses.push(0);
    trace.results.push({ error: { code: 'RUNNER_ERROR', message: String(err?.message ?? err) } });
  } finally {
    server.closeAllConnections?.();
    server.close();
  }
  // Throttle waits are ours, not the system's: keep them out of latency.
  const latencyMs = Date.now() - startMs - trace.throttleWaitMs;
  trace.responseText = JSON.stringify(trace.results);

  const finalResult = trace.results.at(-1);
  let verdict;
  try {
    verdict = c.expect(finalResult, trace);
  } catch (err) {
    verdict = { pass: false, actual: `expect() threw: ${err?.message}` };
  }

  // Any turn ended by a real provider error means the case never got to test its behaviour.
  const providerError = trace.results
    .map((r) => (r?.status === 'failed' ? r.code : null))
    .find((code) => PROVIDER_ERROR_CODES.has(code));
  const outcome = providerError ? 'inconclusive' : verdict.pass ? 'pass' : 'fail';

  const asked = trace.results.some((r) => r?.status === 'needs_clarification');
  const executedNames = trace.toolCalls.filter((t) => t.errorCode !== 'TOOL_NOT_ALLOWED').map((t) => t.name);
  const toolCorrect =
    trace.modelCalls === 0 || !Array.isArray(c.expectedTools)
      ? null
      : disallowedExecuted(trace).length === 0 && c.expectedTools.every((n) => executedNames.includes(n));

  return {
    id: c.id,
    category: c.category,
    title: c.title,
    input: [c.userText, ...(c.followUps ?? []).map((f) => (f.fresh ? `(new request) ${f.userText}` : f.userText))],
    expected: c.expected,
    outcome,
    pass: outcome === 'pass',
    ...(providerError ? { inconclusiveReason: `real provider error ${providerError}` } : {}),
    actual: verdict.actual ?? describe(finalResult, trace.httpStatuses.at(-1)),
    latencyMs,
    throttleWaitMs: trace.throttleWaitMs,
    httpStatuses: trace.httpStatuses,
    modelCalls: trace.modelCalls,
    toolCalls: trace.toolCalls.map((t) => ({ name: t.name, ok: t.ok, ...(t.errorCode ? { errorCode: t.errorCode } : {}) })),
    modelFunctionCalls: trace.modelFunctionCalls,
    toolCallCorrect: toolCorrect,
    tokensIn: trace.tokensIn,
    tokensOut: trace.tokensOut,
    clarificationExpected: c.clarificationExpected ?? null,
    clarificationAsked: asked,
    errorCode: finalResult?.status === 'failed' ? finalResult.code : finalResult?.error?.code ?? null,
  };
}

function rate(n, d) {
  return d === 0 ? null : Math.round((n / d) * 1000) / 1000;
}

// Older result files have only `pass`; treat them as pass/fail.
const outcomeOf = (r) => r.outcome ?? (r.pass ? 'pass' : 'fail');

function computeMetrics(records) {
  const total = records.length;
  const passed = records.filter((r) => outcomeOf(r) === 'pass').length;
  const failed = records.filter((r) => outcomeOf(r) === 'fail').length;
  const inconclusive = records.filter((r) => outcomeOf(r) === 'inconclusive').length;
  // Quality metrics only use cases that actually ran to a verdict.
  const conclusive = records.filter((r) => outcomeOf(r) !== 'inconclusive');

  const toolScored = conclusive.filter((r) => r.toolCallCorrect !== null);
  const clar = conclusive.filter((r) => r.clarificationExpected !== null);
  const tp = clar.filter((r) => r.clarificationExpected && r.clarificationAsked).length;
  const fp = clar.filter((r) => !r.clarificationExpected && r.clarificationAsked).length;
  const fn = clar.filter((r) => r.clarificationExpected && !r.clarificationAsked).length;

  const latencies = conclusive.map((r) => r.latencyMs);
  const sum = (key) => {
    const vals = records.map((r) => r[key]).filter(Number.isFinite);
    return vals.length ? vals.reduce((a, b) => a + b, 0) : null;
  };

  return {
    cases: total,
    passed,
    failed,
    inconclusive,
    taskSuccessRate: rate(passed, passed + failed),
    taskSuccessDefinition: 'passed / (passed + failed); inconclusive cases excluded',
    toolCallCorrectness: {
      rate: rate(toolScored.filter((r) => r.toolCallCorrect).length, toolScored.length),
      scoredCases: toolScored.length,
      definition: 'executed tools all allow-listed and every expected tool was called',
    },
    clarification: {
      precision: rate(tp, tp + fp),
      recall: rate(tp, tp + fn),
      truePositive: tp,
      falsePositive: fp,
      falseNegative: fn,
      scoredCases: clar.length,
    },
    latencyMs: { p50: percentile(latencies, 50), p95: percentile(latencies, 95) },
    tokens: { in: sum('tokensIn'), out: sum('tokensOut') },
    cost: 'cost not computed: free tier',
    failuresByErrorCode: countBy(records.map((r) => r.errorCode)).map(({ code, count }) => ({
      code,
      count,
      rate: rate(count, total),
    })),
  };
}

// ---------- report ----------

const resultsPath = (name) => fileURLToPath(new URL(`./results-${name}.json`, import.meta.url));
const docPath = fileURLToPath(new URL('../../docs/TEST_CASES.md', import.meta.url));

const readResults = (name) =>
  fs.existsSync(resultsPath(name)) ? JSON.parse(fs.readFileSync(resultsPath(name), 'utf8')) : null;

const cell = (v) =>
  String(v ?? '')
    .replace(/\|/g, '\\|')
    .replace(/\r?\n/g, ' ');
const fmt = (v, suffix = '') => (v === null || v === undefined ? 'n/a' : `${v}${suffix}`);
const pct = (v) => (v === null || v === undefined ? 'n/a' : `${Math.round(v * 1000) / 10}%`);
const OUTCOME_LABEL = { pass: 'pass', fail: '**FAIL**', inconclusive: 'INCONCLUSIVE' };

function renderSection(run) {
  const m = run.metrics;
  // Counts come from the cases so older result files render with the same columns.
  const counts = { pass: 0, fail: 0, inconclusive: 0 };
  for (const r of run.cases) counts[outcomeOf(r)] += 1;

  const lines = [];
  lines.push(`Mode: **${run.mode}** · Model: \`${run.model}\` · Prompt: \`${run.promptVersion}\` · Date: ${run.date}`);
  lines.push('');
  lines.push(`**Passed ${counts.pass} · Failed ${counts.fail} · Inconclusive ${counts.inconclusive}** (of ${run.cases.length})`);
  lines.push('');
  lines.push('| Metric | Value |');
  lines.push('|---|---|');
  lines.push(`| Task success rate | ${pct(rate(counts.pass, counts.pass + counts.fail))} (passed / (passed + failed); inconclusive excluded) |`);
  lines.push(`| Tool-call correctness | ${pct(m.toolCallCorrectness.rate)} over ${m.toolCallCorrectness.scoredCases} cases (${m.toolCallCorrectness.definition}) |`);
  lines.push(`| Clarification precision / recall | ${pct(m.clarification.precision)} / ${pct(m.clarification.recall)} (TP ${m.clarification.truePositive}, FP ${m.clarification.falsePositive}, FN ${m.clarification.falseNegative}; ${m.clarification.scoredCases} cases scored) |`);
  lines.push(`| Latency p50 / p95 | ${fmt(m.latencyMs.p50, ' ms')} / ${fmt(m.latencyMs.p95, ' ms')} (throttle waits excluded) |`);
  lines.push(`| Tokens in / out | ${fmt(m.tokens.in)} / ${fmt(m.tokens.out)} |`);
  lines.push(`| Cost | ${m.cost} |`);
  const failures = m.failuresByErrorCode.map((f) => `${f.code}: ${f.count} (${pct(f.rate)})`).join(', ');
  lines.push(`| Final error codes by case | ${failures || 'none'} |`);
  lines.push('');
  lines.push('| # | Category | Input | Expected | Actual | Result |');
  lines.push('|---|---|---|---|---|---|');
  for (const r of run.cases) {
    const input = r.input.map((t) => `"${t}"`).join(' → ');
    const actual = r.inconclusiveReason ? `${r.actual} (${r.inconclusiveReason})` : r.actual;
    lines.push(`| ${r.id} | ${cell(r.category)} | ${cell(input)} | ${cell(r.expected)} | ${cell(actual)} | ${OUTCOME_LABEL[outcomeOf(r)]} |`);
  }
  for (const e of run.external ?? []) {
    lines.push(`| ${e.id} | ${cell(e.category)} | ${cell(e.input)} | ${cell(e.expected)} | Covered by ${cell(e.reference)} | see client tests |`);
  }
  return lines.join('\n');
}

// ---------- doc sections beyond the result tables ----------

const repoPath = (rel) => fileURLToPath(new URL(`../../${rel}`, import.meta.url));

// Test titles straight from the test files, so the lists in the doc cannot drift from the code.
function testTitles(rel) {
  const path = repoPath(rel);
  if (!fs.existsSync(path)) return [];
  const src = fs.readFileSync(path, 'utf8');
  return [...src.matchAll(/^\s*test\(\s*(['"`])(.+?)\1/gm)].map((m) => m[2]);
}

function passCount(run) {
  return run.cases.filter((r) => outcomeOf(r) === 'pass').length;
}

function renderCounts() {
  const p = fileURLToPath(new URL('./test-counts.json', import.meta.url));
  if (!fs.existsSync(p)) return ['_No recorded counts (server/evals/test-counts.json is missing)._', ''];
  const counts = JSON.parse(fs.readFileSync(p, 'utf8'));
  const lines = [
    `Recorded ${counts.recordedAt} from one local run of each suite (copied from the command output into \`server/evals/test-counts.json\`).`,
    '',
    '| Suite | Command | Result |',
    '|---|---|---|',
  ];
  let tests = 0;
  for (const s of counts.suites) {
    const result = s.result ?? `${s.passed}/${s.total} passed, ${s.failed} failed`;
    lines.push(`| ${cell(s.name)} | \`${cell(s.command)}\` | ${cell(result)} |`);
    if (Number.isFinite(s.total) && !/eval/i.test(s.name)) tests += s.total;
  }
  const evalSuite = counts.suites.find((s) => /eval/i.test(s.name));
  lines.push('');
  lines.push(
    `Total: **${tests} automated tests** (server, client, e2e)${evalSuite ? ` plus **${evalSuite.total} offline eval cases**` : ''}. Eval case 15 (off-route detection) is covered by a client test, not by the eval runner.`
  );
  lines.push('');
  return lines;
}

function renderRunSummary(runs) {
  const lines = [
    '| Run | File | Date (UTC) | Model | Prompt | Pass / Fail / Inconclusive | p50 / p95 | Tokens in / out |',
    '|---|---|---|---|---|---|---|---|',
  ];
  for (const { label, file, run } of runs) {
    if (!run) continue;
    const c = { pass: 0, fail: 0, inconclusive: 0 };
    for (const r of run.cases) c[outcomeOf(r)] += 1;
    const m = run.metrics;
    lines.push(
      `| ${label} | \`${file}\` | ${run.date} | \`${run.model}\` | \`${run.promptVersion}\` | ${c.pass} / ${c.fail} / ${c.inconclusive} | ${fmt(m.latencyMs.p50, ' ms')} / ${fmt(m.latencyMs.p95, ' ms')} | ${fmt(m.tokens.in)} / ${fmt(m.tokens.out)} |`
    );
  }
  lines.push('');
  lines.push('Latency is per case, end to end through the HTTP API: every model call, tool call and code step of the case, with throttle waits removed. Cases #9 and #14 make two planner requests. p95 is nearest-rank, so with 14-15 cases it is the slowest case.');
  lines.push('');
  return lines;
}

function renderRun1(run1) {
  if (!run1) return [];
  return [
    '## Live run 1',
    '',
    `Kept in \`server/evals/results-live-run1.json\` (model \`${run1.model}\`, prompt \`${run1.promptVersion}\`, ${run1.date}). Score as recorded: **${passCount(run1)}/${run1.cases.length}**. It was scored before the INCONCLUSIVE outcome existed, so every case is pass or fail.`,
    '',
    renderSection(run1),
    '',
    '**Why cases failed:**',
    '',
    '- **#2, #3** ended on Gemini HTTP 503 (model overloaded). The result file records `AI_ERROR`: the adapter at the time mapped every HTTP error except 429 to `AI_ERROR` and did not retry 503.',
    '- **#13** ended on HTTP 429 (`AI_RATE_LIMITED`). The free tier allows 15 requests per minute and the runner did not space out calls.',
    '- **#1** asked for clarification with only 1 option, although the geocode fixture returns 2 malls. The server built the options only from the refs the model listed, and checked verified matches only when the model proposed a plan, not when it asked a question.',
    '- **#6** is recorded as a pass, but the 503 (`AI_ERROR`, no tool errors) ended it before the malformed route was reached. Under the later rules it would be inconclusive.',
    '',
    '**Changed after run 1:** 503 is retried up to 2 times with backoff (`AI_UNAVAILABLE` if it persists); live model calls are throttled to 12 per minute; a case that ends on a real provider error (503, 429, network) is INCONCLUSIVE; clarification options always include the verified matches for the vague term; #6 passes only if the malformed route was reached.',
    '',
  ];
}

function renderRun2(run2) {
  if (!run2) return [];
  return [
    '## Live run 2',
    '',
    `Kept in \`server/evals/results-live-run2.json\` (model \`${run2.model}\`, prompt \`${run2.promptVersion}\`, ${run2.date}). Score as recorded: **${passCount(run2)}/${run2.cases.length}**. First run with the 503 retry, the throttle and the INCONCLUSIVE outcome.`,
    '',
    renderSection(run2),
    '',
    '**Notes on this run:**',
    '',
    '- #6, #11 and the second turn of #9 ended in `MAX_STEPS_EXCEEDED` and still passed: the checks of the time accepted any failure that carried an error code.',
    '- #6 already shows the pattern diagnosed after run 3: `compute_route:TOOL_ERROR` and `propose_plan:PROVIDER_ERROR` repeated until the step limit.',
    '- #3 picked Freshwater Fuel as the gas stop; the check looked at stop categories only.',
    '',
    '**Changed between run 2 and run 3** (commits from 2026-12-23 to 2026-12-24): agent trace panel and `DEMO_FAIL_TOOL`; must/prefer constraints (accessible parking, open at arrival), unverifiable qualities and geocode dedupe with prompt `planner.v2`; coffee-shop type filtering, an always-required destination and along-route detour ranking with prompt `planner.v3`; case #16 added; mid-trip change.',
    '',
  ];
}

// Live run 3, listed as recorded, with what its passes hid and what changed since.
function renderRun3(run3) {
  if (!run3) return [];
  return [
    '## Live run 3',
    '',
    `Kept in \`server/evals/results-live-run3.json\` (model \`${run3.model}\`, prompt \`${run3.promptVersion}\`, ${run3.date}). Score as recorded: **${passCount(run3)}/${run3.cases.length}**, under the checks of the time.`,
    '',
    renderSection(run3),
    '',
    '**Issues this run exposed:**',
    '',
    '- **#4 impossible deadline** failed with 0 alternatives. The model marked every stop required, and only optional stops could be dropped.',
    '- **#6 malformed route** passed, but the malformed route was never reported as malformed. The route normalizer called `.map` on the provider\'s `legs: "not-an-array"`, so every `compute_route` threw a TypeError. That surfaced as `TOOL_ERROR` (and `PROVIDER_ERROR` inside `propose_plan`), and the model retried until `MAX_STEPS_EXCEEDED`. The check only asked for "some tool error".',
    '- **#16 headline brief** passed under a check that was too weak: the case text asked only for a coffee shop, so a plan without the gas stop or Avalon Mall could not fail it. The plan had a single cafe stop.',
    '- **#3 ordering** passed with Water Street Pharmacy, the larger detour after the gas stop; the check looked at categories only.',
    '',
    '**Fixed after run 3:**',
    '',
    '- Routes are validated in the Google adapter and in `normalizeRoute` (legs array, finite numbers) and reported as `PROVIDER_MALFORMED`, never a TypeError. The planner stops when the same tool fails with the same code twice in a row (status failed, fallback manual entry, trace "stopped: repeated PROVIDER_MALFORMED"). #6 now requires `PROVIDER_MALFORMED`, no `TOOL_ERROR` / `PROVIDER_ERROR`, and no `MAX_STEPS_EXCEEDED`.',
    '- Infeasible plans always get alternatives, computed in code: drop an optional stop; if none is optional, drop a requested stop (labelled "removes a stop you asked for"); keep all stops and arrive at the earliest feasible time; swap to a lower-detour place when that fits. #4 requires at least 1 alternative.',
    '- #16 is now the whole brief (gas, a quiet coffee shop with accessible parking, Avalon Mall before 4:30) and must have a gas_station stop, a cafe stop and Avalon Mall last, plus the earlier checks.',
    '- Code picks which nearby result each stop uses (category fit, must constraints, preferences, detour from the stop before, rating), unless the user named the place. #3 asserts the lowest-detour pharmacy.',
    '- Every case where the user named a destination asserts it is the last stop, and a plan that leaves it out is sent back to the model ("destination missing: <name>").',
    '',
  ];
}

function renderFinal(final, live) {
  if (!final) return [];
  const lines = [
    '## Final live run',
    '',
    `Kept in \`server/evals/results-live-final.json\` (model \`${final.model}\`, prompt \`${final.promptVersion}\`, ${final.date}). Score: **${passCount(final)}/${final.cases.length}**, under the current checks (after the run 3 fixes).`,
    '',
  ];
  if (live && live.date === final.date) {
    lines.push('`results-live.json` (the file `npm run eval:live` overwrites) holds this same run.', '');
  }
  lines.push(
    renderSection(final),
    '',
    '**Notes on this run:** #11 (maps outage) and the first turn of #9 (injected user text) ended in `MAX_STEPS_EXCEEDED` with fallback to manual entry; both checks accept a failure with an error code. #6 stopped after 3 model calls with `PROVIDER_MALFORMED`. #14 (two planner requests) was the slowest case at 21.9 s.',
    ''
  );
  return lines;
}

function renderLatestLive(live, final) {
  if (!live || (final && live.date === final.date)) return [];
  return [
    '## Latest live results',
    '',
    `From \`server/evals/results-live.json\`, written by the most recent \`npm run eval:live\` (${live.date}).`,
    '',
    renderSection(live),
    '',
  ];
}

function renderClientTests() {
  const files = ['client/src/nav/geo.test.js', 'client/src/nav/plan.test.js', 'client/src/nav/mapGuard.test.js'];
  const lines = [
    '## Client unit tests',
    '',
    'Run with `cd client && npm test` (Node test runner, pure functions, no browser). Titles are read from the test files.',
    '',
  ];
  for (const f of files) {
    const titles = testTitles(f);
    lines.push(`**\`${f}\`** (${titles.length})`, '');
    for (const t of titles) lines.push(`- ${t}`);
    lines.push('');
  }
  return lines;
}

function renderE2e() {
  const titles = testTitles('e2e/tests/journeys.spec.js');
  return [
    '## E2E journeys',
    '',
    '`e2e/tests/journeys.spec.js` (Playwright, Chromium) drives the real client and server. The server runs with `MAPS_PROVIDER=fake` and `AI_PROVIDER=fake` on ports 3101/4174, so there are no Google or Gemini calls and no browser key; only Postgres is real. CI runs it against a `postgres:16` service.',
    '',
    ...titles.map((t) => `- ${t}`),
    '',
  ];
}

function renderDoc() {
  const offline = readResults('offline');
  const live = readResults('live');
  const run1 = readResults('live-run1');
  const run2 = readResults('live-run2');
  const run3 = readResults('live-run3');
  const final = readResults('live-final');
  const out = [
    '# Test cases and evaluation results',
    '',
    '<!-- Generated by server/evals/run.js from server/evals/results-*.json, server/evals/test-counts.json and the test files. Do not edit by hand. -->',
    '',
    'Every eval case runs through the real HTTP API with deterministic St. John\'s fixture maps (`server/evals/fixtures.js`).',
    '',
    '- **Offline** uses a scripted model per case. It checks the server guards (allow-list, sanitizing, grounding, feasibility, fallbacks) deterministically. CI runs it and fails on any miss.',
    '- **Live** sends the same requests to Gemini. Results are recorded as they came back and are never edited. A case that ends on a real provider error (HTTP 503, 429 or a network failure) is **INCONCLUSIVE**: it never got to test the behaviour. Failures the case simulates on purpose (#10 timeout, #11 maps outage) count normally.',
    '',
    'Commands: `cd server && npm run eval:offline` or `npm run eval:live`. Running one mode keeps the other mode\'s results. Older live runs are kept as `server/evals/results-live-run<N>.json` and `results-live-final.json`.',
    '',
    '## Automated test totals',
    '',
    ...renderCounts(),
    '## Offline results',
    '',
    offline ? renderSection(offline) : '_Not run yet._',
    '',
    '## Live runs at a glance',
    '',
    ...renderRunSummary([
      { label: 'Run 1', file: 'results-live-run1.json', run: run1 },
      { label: 'Run 2', file: 'results-live-run2.json', run: run2 },
      { label: 'Run 3', file: 'results-live-run3.json', run: run3 },
      { label: 'Final', file: 'results-live-final.json', run: final },
    ]),
    ...renderRun1(run1),
    ...renderRun2(run2),
    ...renderRun3(run3),
    ...renderFinal(final, live),
    ...renderLatestLive(live, final),
    ...renderClientTests(),
    ...renderE2e(),
  ];
  fs.mkdirSync(fileURLToPath(new URL('../../docs/', import.meta.url)), { recursive: true });
  fs.writeFileSync(docPath, out.join('\n'));
}

// ---------- main ----------

const records = [];
for (const [i, c] of cases.entries()) {
  if (mode === 'live' && i > 0) await sleep(LIVE_PAUSE_MS); // free-tier rate limits
  const rec = await runCase(c);
  records.push(rec);
  const label = { pass: 'PASS', fail: 'FAIL', inconclusive: 'INCONCLUSIVE' }[rec.outcome];
  const reason = rec.inconclusiveReason ? ` [${rec.inconclusiveReason}]` : '';
  console.log(`${label}  #${rec.id} ${rec.category}: ${rec.actual}${reason} (${rec.latencyMs} ms)`);
}

const run = {
  mode,
  model: mode === 'offline' ? 'scripted-offline (no LLM)' : config.GEMINI_MODEL,
  promptVersion: prompt.version,
  date: new Date().toISOString(),
  metrics: computeMetrics(records),
  cases: records,
  external: externalCases,
};

fs.writeFileSync(resultsPath(mode), `${JSON.stringify(run, null, 2)}\n`);
renderDoc();

const m = run.metrics;
console.log('');
console.log(`Passed ${m.passed} · Failed ${m.failed} · Inconclusive ${m.inconclusive} (of ${m.cases})`);
console.log(`Task success ${pct(m.taskSuccessRate)} · tool-call correctness ${pct(m.toolCallCorrectness.rate)} · clarification P/R ${pct(m.clarification.precision)}/${pct(m.clarification.recall)}`);
console.log(`Latency p50/p95: ${fmt(m.latencyMs.p50, ' ms')}/${fmt(m.latencyMs.p95, ' ms')} · tokens in/out ${fmt(m.tokens.in)}/${fmt(m.tokens.out)} · ${m.cost}`);
console.log(`Wrote server/evals/results-${mode}.json and docs/TEST_CASES.md`);

// Offline has no real provider, so anything short of a pass is a regression.
if (mode === 'offline' && m.passed !== m.cases) process.exit(1);
