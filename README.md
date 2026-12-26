# Waypoint AI: agentic navigation prototype

Take-home for the Hariat Associate AI Engineer assessment. You type a trip request in plain English ("Take me to Avalon Mall, stop for gas and a quiet coffee shop with accessible parking, and make sure I arrive before 4:30"). Waypoint AI turns it into a validated multi-stop driving plan on Google Places and Routes, shows the plan for review, saves it only after you confirm, and then navigates it.

The model (Gemini, function calling) only chooses tools and extracts intent. Server code validates every call, picks the concrete places, computes routes, arrival times, feasibility and constraints, and decides what the user sees. Nothing here claims live-traffic prediction, safety certification or production readiness.

- Architecture, prompts, tools, reliability, latency, known weaknesses and designs not built: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)
- Security and privacy: [docs/SECURITY.md](docs/SECURITY.md)
- Test cases and every recorded eval run: [docs/TEST_CASES.md](docs/TEST_CASES.md)

## Screenshots

TODO(Mo): capture these into `docs/img/`. The folder does not exist yet, so the images below are broken links until then.

| | |
|---|---|
| ![Plan review card](docs/img/plan.png) `plan.png`: review card for a feasible AI plan | ![Agent trace with recovery](docs/img/trace-recovery.png) `trace-recovery.png`: Agent trace after a simulated tool outage (`DEMO_FAIL_TOOL`) and recovery |
| ![Deadline conflict](docs/img/conflict.png) `conflict.png`: infeasible plan with alternatives (drop a stop, arrive later) | ![Constraints](docs/img/constraints.png) `constraints.png`: accessible parking verified, open at arrival, "quiet" not verifiable |
| ![Navigation reroute](docs/img/navigation-reroute.png) `navigation-reroute.png`: simulated drive after Force detour and reroute | ![Mid-trip change](docs/img/midtrip-change.png) `midtrip-change.png`: "add a pharmacy after the gas station" diff card |
| ![Injection demo](docs/img/injection.png) `injection.png`: `DEMO_INJECTION=true`, "Untrusted text removed" | ![History](docs/img/history.png) `history.png`: trip history with view and delete |

## Features → acceptance scenarios

TODO(Mo): verify the scenario names and the count against the assessment brief. The brief is not in the repo, so the rows below are mapped from what the code and tests cover.

| # | Scenario | Status | How to demo | Covered by |
|---|---|---|---|---|
| 1 | Multi-stop plan from one sentence, with a deadline and stop constraints (headline example) | Implemented | Ask the headline sentence above. The review card shows gas → coffee shop → Avalon Mall, accessible parking "verified", "quiet" "can't be verified from map data", and the arrival vs. 4:30 | Eval #2, #3, #5, #16; `server/tests/constraints.test.js`, `selection.test.js`, `placeTypes.test.js`, `planner.test.js` |
| 2 | Ambiguous destination → clarification | Implemented | "take me to the mall" → pick Avalon Mall or Village Shopping Centre → Confirm | Eval #1, #7, #13; `ambiguity.test.js`; e2e "AI ambiguity: pick a mall, confirm, then delete from history" |
| 3 | Impossible deadline → conflict and alternatives | Implemented | "gas, pharmacy and coffee, arrive at Avalon Mall in 20 minutes" → red conflict, alternatives such as "Keep all stops, arrive at HH:MM" and "Drop …" | Eval #4; `feasibility.test.js`; e2e "constraint conflict: three stops in 20 minutes shows alternatives" |
| 4 | Going off route → automatic reroute | Implemented (simulated drive available) | Confirm a plan, click Simulate, then Force detour. After 3 fixes off the line: "Rerouted: ETA x → y min (off route)" | Eval #15 → `client/src/nav/geo.test.js` "createOffRouteDetector" |
| 5 | Mid-trip change, keeping the deadline | Implemented | While navigating: "add a pharmacy after the gas station, keep my deadline" → diff card → Confirm change. History still shows one trip | Eval #14; `modify.test.js`; e2e "mid-trip change: add a pharmacy after the gas station, same trip in history" |
| 6 | Failures, bad data and hostile input handled safely (tool outage, malformed route, model timeout, prompt injection, location denied) | Implemented | `DEMO_FAIL_TOOL=search_nearby_places` (trace shows recovery); `DEMO_INJECTION=true`; deny location and type a start | Eval #6, #8, #9, #10, #11, #12; `malformed.test.js`, `security.test.js`, `gemini.test.js`, `trace.test.js`; e2e "AI outage …" and "location denied …" |
| 7 | Personalization (remembered preferences) | **Not implemented** | No demo. The `preferences` table exists, unused. The design is in [ARCHITECTURE.md](docs/ARCHITECTURE.md#designed-not-implemented) | None |

## Capabilities

- **A. Agentic trip planning: full.**
  - Gemini forced function calling with an allow-list, zod-validated arguments and place refs in place of coordinates.
  - Bounded loop: max 8 steps, 1 retry per tool, and an early stop when the same tool fails the same way twice.
  - Grounding and ambiguity guards, deterministic feasibility, and confirmation before save.
  - Fallback to manual entry on any failure.
- **B. Constraints: partial.** Implemented:
  - arrival deadline;
  - must vs. prefer;
  - accessible parking;
  - open at arrival;
  - max detour ("no more than 2 km out of my way", "on the way");
  - alternatives for infeasible plans (drop an optional stop, drop a requested stop, arrive later, swap to a lower-detour place).

  Unverifiable qualities ("quiet") are flagged, never claimed. Budget, energy and scenic routing are designs only.
- **I. Evaluation and observability: full.**
  - 15 offline eval cases in CI and 4 recorded live runs (all in TEST_CASES.md).
  - Agent trace panel and redacted `eval_events`.
  - `GET /api/eval/summary`.
- **J. Security and prompt-injection resistance: full.**
  - Allow-list, refs, sanitized third-party text, URL-stripped notes and redacted logs and traces.
  - Least-privilege DB role, rate limits, retention, and per-user authorization.

  See [docs/SECURITY.md](docs/SECURITY.md).
- **C, D, E, F, G, H: not implemented.** The designs are in [ARCHITECTURE.md](docs/ARCHITECTURE.md#designed-not-implemented).

How the plan is decided (details in ARCHITECTURE.md):

- **Code picks which nearby place.** The model only picks the category and search. Code re-ranks that search by category fit, must constraints, preferences, detour from the previous stop, then rating. The model's pick is kept only if the user named that place or chose it in a clarification.
- **Destination-missing check.** If the user named a destination and `propose_plan` leaves it out, the model gets `destination missing: <name>` and must retry. The last stop is always required.
- **Alternatives even when every stop is required.** The user can "keep all stops, arrive at HH:MM", or drop a stop (labelled "removes a stop you asked for").
- **Repeated-failure stop.** The same tool failing with the same error code twice in a row ends the run (`failed`, manual entry) instead of using up the step budget.

## Simulated and demo items

These are labelled in the UI (header chips, review card, Navigate card) and are all off by default.

| Item | What is simulated | How to turn it on |
|---|---|---|
| Simulated drive | The car moves along the route at 10× speed, with no GPS. "Simulated drive" chip | Simulate button in the Navigate card |
| Force detour | Pushes the simulated car 150 m sideways (straight line, not road-snapped) to trigger off-route and reroute | Force detour button while simulating |
| `DEMO_INJECTION=true` | Plants a prompt-injection payload in the first nearby result | Root `.env` |
| `DEMO_FAIL_TOOL=<tool>` | The first 2 executions of that tool after server start fail with a simulated outage. The trace shows "simulated outage (demo)" | Root `.env`, e.g. `DEMO_FAIL_TOOL=search_nearby_places` |
| `MAPS_PROVIDER=fake`, `AI_PROVIDER=fake` | Fixture maps (`server/evals/fixtures.js`) and a rule-based model (`server/src/ai/fakeModel.js`), for tests and e2e only | Env vars (the e2e config sets them) |
| Eval fixtures | St. John's places and straight-line routes at 30 km/h, used by both offline and live evals. Live evals call real Gemini but never real Google Maps | Built in to `npm run eval:*` |
| Progress-based ETA | Remaining distance ÷ route length × the provider's duration, refreshed from the provider every 120 s in GPS mode. Not a prediction | Always on during navigation |

## Setup (fresh clone to running app)

Requirements: Node.js 20+, Docker Desktop, Git, a Google Cloud project with Places API (New), Routes API and Maps JavaScript API enabled, and a Gemini API key.

```bash
git clone https://github.com/muhammedp07/waypoint-AI.git
cd waypoint-AI
cp .env.example .env                       # server settings
cp client/.env.example client/.env.local   # browser map key
```

1. Fill in the root `.env`:
   - `GOOGLE_MAPS_API_KEY`: the server key. Restrict it to Places API (New), Routes API and Geocoding API.
   - `GEMINI_API_KEY`.
   - `GEMINI_MODEL` (the example value is `gemini-3.5-flash-lite`).
   - Keep `DATABASE_URL` as in the example (the `nav_app` role).
2. Fill in `client/.env.local`: `VITE_GOOGLE_MAPS_BROWSER_KEY`, a browser key restricted to the Maps JavaScript API and `http://localhost:5173/*`. Without it the app still works, and the map area shows "Map unavailable".
3. Start Postgres:
   ```bash
   docker compose up -d
   ```
   - On first start, this creates the schema (`server/src/db/schema.sql`) and the least-privilege `nav_app` role (`server/src/db/roles.sql`).
   - After a schema change, run `docker compose down -v` first. **This wipes local data.**
4. Install dependencies:
   ```bash
   cd server && npm install && cd ../client && npm install && cd ..
   ```

## Run

```bash
cd server && npm run dev     # terminal 1: API on http://localhost:3001
cd client && npm run dev     # terminal 2: app on http://localhost:5173 (proxies /api to 3001)
```

Open http://localhost:5173. Click "Use my location" or type a start, then type a request in the AI planner.

To try it without any API keys, start the server with `MAPS_PROVIDER=fake AI_PROVIDER=fake npm run dev`. The fixture places are around St. John's, NL.

## Tests and evals

```bash
cd server && npm test               # unit + API tests (stubbed maps, model and DB)
cd server && npm run eval:offline   # 15 scripted eval cases through the real HTTP API; exits 1 on any failure
cd server && npm run eval:live      # same cases against Gemini (needs GEMINI_API_KEY; throttled to 12 calls/min)
cd client && npm test && npm run build
cd e2e && npm install && npx playwright install chromium && npm test   # needs `docker compose up -d`
```

Last local run (2026-12-26, recorded in [docs/TEST_CASES.md](docs/TEST_CASES.md#automated-test-totals)):

| Suite | Result |
|---|---|
| Server tests | 160/160 passed |
| Offline eval | 15/15 passed |
| Client tests | 20/20 passed |
| Client build | OK |
| E2E | 5/5 passed |

That is 185 automated tests plus 15 eval cases. The final live run (`server/evals/results-live-final.json`, `gemini-3.5-flash-lite`, prompt `planner.v3`) scored 15/15, with p50 4954 ms and p95 21867 ms per case. Earlier runs, including their failures, are listed in TEST_CASES.md.

Nothing in `npm test`, `eval:offline` or e2e calls a paid API.

## CI

[![CI](https://github.com/muhammedp07/waypoint-AI/actions/workflows/ci.yml/badge.svg)](https://github.com/muhammedp07/waypoint-AI/actions/workflows/ci.yml)

`.github/workflows/ci.yml` runs on every push and pull request and needs no secrets. It has three jobs:

- **server:** `npm test`, then `npm run eval:offline`.
- **client:** `npm test`, then `npm run build`.
- **e2e:** a `postgres:16` service; the schema and roles are created with `psql`, then Playwright runs with fake providers. The HTML report is uploaded as an artifact on failure.

## REST API

All endpoints except `/api/health`, `/api/health/db`, `/api/health/flags` and `POST /api/session` require `Authorization: Bearer <token>`. Bodies are zod-validated. Errors are `{ "error": { "code", "message" } }`.

| Method and path | Purpose |
|---|---|
| `GET /api/health` | Liveness |
| `GET /api/health/db` | Database connectivity (`503 DB_UNAVAILABLE` if down) |
| `GET /api/health/flags` | Public. Exactly `{ demoInjection, demoFailTool, mapsProvider, aiProvider }`, for the honesty chips |
| `POST /api/session` | Creates an anonymous user and returns `{ token }` (only its SHA-256 hash is stored) |
| `POST /api/geocode` | `{ text, focus? }` → candidate places |
| `POST /api/route` | `{ waypoints: [{lat, lon}] }` (2-10) → geometry, distance, duration, legs, `trafficAware` |
| `POST /api/places/nearby` | `{ lat, lon, includedTypes, radiusM? }` → places |
| `POST /api/plan` | `{ text, origin, clientNowIso }` → `needs_clarification`, `awaiting_confirmation` or `failed` + `fallback: "manual_entry"`. `400 ORIGIN_REQUIRED` without an origin. Every planner response carries `trace`, `model`, `promptVersion`, `totalMs` |
| `POST /api/plan/:planId/answer` | `{ ref }` or `{ text }`: resumes a clarification |
| `POST /api/plan/:planId/swap` | `{ stopIndex, ref }`: swaps a stop for one of its listed alternatives. Re-routed and re-checked in code, with no model call |
| `POST /api/plan/:planId/confirm` | `Idempotency-Key` header required, optional `{ alternativeIndex }`. Saves the trip (or updates it, for a plan from `/modify`) → `201 { trip }` |
| `POST /api/trips/:id/modify` | `{ text, currentPosition, clientNowIso, visitedStops? }`. Mid-trip change: the planner response plus `tripId` and `diff`. `404` for another user's trip, `409 NO_PLAN` for a trip without an AI plan |
| `POST /api/trips` | Saves a manual trip (2-10 stops, `Idempotency-Key` required) |
| `GET /api/trips` · `GET /api/trips/:id` | List / get the caller's trips |
| `DELETE /api/trips/:id` · `DELETE /api/trips` | Delete one / all of the caller's trips |
| `GET /api/eval/summary` | Caller's planner stats: count, success rate, p50/p95 latency, top error codes |

Example: create a session and plan a trip.

```bash
TOKEN=$(curl -s -X POST http://localhost:3001/api/session | node -pe "JSON.parse(require('fs').readFileSync(0)).token")

curl -s -X POST http://localhost:3001/api/plan \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"text":"Drive to Avalon Mall, grab gas first, arrive by 4:30 PM",
       "origin":{"lat":47.5615,"lon":-52.7126,"label":"Downtown"},
       "clientNowIso":"2026-12-19T16:00:00-03:30"}'
```

Response shape (`200 OK`, values shortened; real responses also carry per-stop constraint status, alternatives and the trace):

```json
{
  "status": "awaiting_confirmation",
  "planId": "8f14e45f-ceea-467a-8e34-6c5f9b4d7c12",
  "plan": {
    "stops": [
      { "ref": "p2", "label": "Esso Station", "category": "gas_station", "required": true, "durationMin": 7 },
      { "ref": "p1", "label": "Avalon Mall", "required": true, "durationMin": 0 }
    ],
    "route": { "distanceKm": 6.5, "durationMin": 12, "legs": [{ "distanceKm": 3.0, "durationMin": 6 }, { "distanceKm": 3.5, "durationMin": 6 }] },
    "feasibility": { "totalMin": 19, "driveMin": 12, "stopMin": 7, "feasible": true, "slackMin": 11, "reasons": [] },
    "alternatives": [],
    "deadlineLocalTime": "16:30"
  },
  "trace": [{ "step": 1, "kind": "model", "name": "gemini-3.5-flash-lite", "ok": true, "ms": 900, "summary": "requested: geocode_place" }],
  "model": "gemini-3.5-flash-lite",
  "promptVersion": "planner.v3",
  "totalMs": 4200
}
```

The values in this example are illustrative, not from a recorded run.

Confirm it:

```bash
curl -s -X POST http://localhost:3001/api/plan/<planId>/confirm \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -H "Idempotency-Key: $(node -e "console.log(crypto.randomUUID())")" -d '{}'
```

## Assumptions

- **Anonymous-first auth.** Each browser gets a random token; only its SHA-256 hash is stored. There are no accounts or passwords, and losing the token loses the history.
- **Maps display.** Places data is shown on a Google map, to follow Google Maps Platform terms.
- **Time zone.** Deadlines are local `HH:MM`, resolved against the browser's `clientNowIso` offset.
- **Region.** Demos and fixtures are set in St. John's, NL. The live app works wherever Google has data.

## Known limitations

The full list is in [ARCHITECTURE.md](docs/ARCHITECTURE.md#known-weaknesses). The main ones:

- **Latency.** p95 per case is above 10 s in 3 of 4 live runs. Each model call has a 10 s timeout, but a plan is several calls, and there is no whole-run deadline.
- **In-memory state.** Pending plans and rate-limit counters are lost on restart and not shared across instances.
- **Bypassable detector.** The regex injection detector can be bypassed; the allow-list and refs are the real protection.
- **ETA is not predictive.** It is progress-based. Detours are straight-line distances, and the simulated detour is not road-snapped.
- **Free-tier errors.** The Gemini free tier returns 503/429 at times. Only 503 is retried.
- **Pinned model id.** `GEMINI_MODEL` must be updated when Google retires the id.
- **"Quiet" and similar qualities** can't be verified from map data.
- **Personalization (D)** and capabilities C, E, F, G and H are not implemented.

## What I designed, implemented and verified

- TODO(Mo)
- TODO(Mo)
- TODO(Mo)

## AI tools used

- **Google Antigravity with Gemini:** generated the Day 1-4 code from my prompts.
- **Claude Code in VS Code:** used from the security work onward.
- **Claude chat:** planning, prompt writing, debugging and review.

I reviewed, ran and tested all code.
