# Waypoint AI – agentic navigation prototype

Take-home for the Hariat Associate AI Engineer assessment. Plain-English trip requests become validated, multi-stop driving plans using Google Places/Routes, with an LLM that proposes tool calls and a backend that validates and executes them.

> Status: work in progress. See "Implemented so far". Nothing here claims live-traffic prediction, safety certification or production readiness.

## Stack
- Backend: Node.js 20+, Express, PostgreSQL 16 (Docker)
- Frontend: React + Vite, Google Maps JavaScript API (@vis.gl/react-google-maps)
- Maps provider: Google Places API (New), Routes API (traffic-aware), behind an adapter (OpenRouteService kept as fallback)
- LLM: Gemini (model set by `GEMINI_MODEL`) via REST function calling

## Setup
1. Install Node 20+, Docker Desktop, Git.
2. `cp .env.example .env` and `cp client/.env.example client/.env.local`, then fill in your own keys.
   - Server key: restrict to Places API (New), Routes API, Geocoding API.
   - Browser key: restrict to Maps JavaScript API and `http://localhost:5173/*`.
3. `docker compose up -d` (creates the schema on first start; after schema changes run `docker compose down -v` first. This wipes local data).
   - The `nav` owner role is used only for schema init. The app connects as `nav_app` (created by `server/src/db/roles.sql`), which has SELECT/INSERT/UPDATE/DELETE only and no DDL.

## Run
```
cd server && npm install && npm run dev     # terminal 1, http://localhost:3001
cd client && npm install && npm run dev     # terminal 2, http://localhost:5173
```

## Testing & evaluation
<!-- CI badge: placeholder until the workflow has run on GitHub. -->
[![CI](https://github.com/muhammedp07/waypoint-AI/actions/workflows/ci.yml/badge.svg)](https://github.com/muhammedp07/waypoint-AI/actions/workflows/ci.yml)

```
cd server && npm test               # unit + API tests (stubbed maps, model and DB)
cd server && npm run eval:offline   # 15 scripted eval cases through the real API; exits 1 on any failure
cd server && npm run eval:live      # same cases against Gemini (needs GEMINI_API_KEY; 4 s pause between cases)
cd client && npm test && npm run build
cd e2e && npm install && npx playwright install chromium && npm test   # browser journeys; needs `docker compose up -d` (db)
```

- Eval cases cover ambiguity, ordering, deadlines, malformed tool output, hallucination, prompt injection (place data and user text), timeouts, provider outages, location denial, typos and mid-trip changes. Results, metrics (task success, tool-call correctness, clarification precision/recall, p50/p95 latency, tokens) and the model id are in [docs/TEST_CASES.md](docs/TEST_CASES.md). Live results are recorded as they came back, failures included.
- E2E (`e2e/`, Playwright, Chromium) drives the real client and server through five journeys: location denied with typed addresses, AI clarification then confirm and delete, a deadline conflict with alternatives, an AI outage, and a mid-trip change (add a pharmacy after the gas station; history still holds one trip). The server runs with test-only fakes (`MAPS_PROVIDER=fake`, `AI_PROVIDER=fake`) on ports 3101/4174, so no Google or Gemini calls and no browser key are needed; only Postgres is real.
- CI (`.github/workflows/ci.yml`) runs server tests, the offline eval, client tests, the client build and the e2e suite (against a `postgres:16` service) on every push and pull request. It needs no secrets. On e2e failure the HTML report is uploaded as an artifact.
- Nothing in `npm test` or `eval:offline` calls a paid API.

## Implemented so far
- Location permission with graceful denial and typed-address fallback
- Place search and multi-stop routing via Google, with a traffic-aware ETA label
- Anonymous sessions (hashed bearer tokens), trip history with view/delete/delete-all
- Idempotent trip saves (`Idempotency-Key` header), per-user authorization on every query
- Input validation (zod), rate limiting, provider errors mapped to clear 4xx/5xx codes, in-memory places cache
- AI trip planner (Capability A): Gemini function calling in forced-tool mode with an allow-list; zod-validated arguments; place refs instead of model-supplied coordinates; 1 retry per tool and max 8 steps; deterministic deadline feasibility with alternatives; user confirmation before save; fallback to manual entry on AI failure or timeout.
- Capability B (partial): must vs prefer constraints for deadline, accessible parking and opening hours at arrival, verified in code; unverifiable qualities (e.g. 'quiet') are flagged, not claimed. The model only extracts intent (prompt `planner.v3`); per-stop arrival times come from the route, a stop that fails a 'must' is swapped for a verified alternative from the same search (route recomputed once) or reported as a conflict, unmet preferences are warnings, and unknown provider data is shown as "not verified".
- Place type quality: a cafe search asks for `coffee_shop` and `cafe` and drops results whose primary type is fast food, a gas station or a convenience store (kept with a warning only if nothing else is found). Constraint swaps only move to a place of the same kind; if none meets a 'must', the stop is kept and the plan shows a conflict ("No coffee shop nearby has verified accessible parking"). The last stop is always marked required.
- Along-route ranking (no extra API calls beyond the cached searches): once a destination is known, nearby searches cover the route midpoint and the destination, are merged by place id and ranked by category fit, then straight-line detour, then rating. The Change dropdown lists the top 5 with detour, accessible parking and hours at arrival. `maxDetourKm` ("no more than 2 km out of my way") is a 'must' limit; a plain "on the way" is a 3 km preference.
- Duplicate geocode results (within 150 m, one name contains the other) are merged before refs are assigned, so one place never triggers a clarification.
- Server-enforced clarification: generic destinations with multiple matches always ask the user, even if the model tries to guess.
- Plans are saved only after explicit user confirmation.
- Live navigation: GPS watch or labeled simulated drive, off-route detection (50 m, 3 consecutive fixes), automatic reroute (max 1 per 20 s), progress-based ETA with periodic provider refresh. Positions stay in the browser and are not stored.
- Reroute on the map (legend in the corner): blue is the current route (after a reroute it starts at the car), dashed grey is the route before the last reroute (until the next one or Stop), solid grey is where the car has driven this session (memory only), red dots are the fixes of a forced detour. "Force detour" pushes the simulated car 150 m to the side of its direction of travel and shows "Simulated detour: car pushed 150 m off route"; the reroute toast reads "Rerouted: ETA 7 → 8 min (off route)".
- Mid-trip change: see [Acceptance scenarios](#acceptance-scenarios).
- Grounding rule: the model may not introduce place names the user never mentioned; the server asks instead.
- Nearby stops can be swapped among verified alternatives; swaps are recomputed deterministically.
- Prompt-injection resistance (Capability J): tool allow-list and place refs, sanitized third-party place text, URL-stripped plan notes, redacted logs, a per-user planner rate limit, a least-privilege DB role and data retention. See [docs/SECURITY.md](docs/SECURITY.md).
- Evaluation and CI: 15 offline/live eval cases with success, tool-call, clarification, latency and token metrics ([docs/TEST_CASES.md](docs/TEST_CASES.md)); planner events record tokens and prompt version; `GET /api/eval/summary` reports per-user success rate, p50/p95 latency and top error codes; GitHub Actions runs tests and the offline eval on every push.
- Agent trace panel: shows each model call, tool call, guard and deterministic step with timings (redacted). The server builds the trace from names, error codes, counts, distances and timings only; it never contains user text, tool arguments, coordinates or third-party place text.

### Simulated and demo switches (all off by default)
- `DEMO_INJECTION=true`: plants a prompt-injection payload in the first nearby result (see [docs/SECURITY.md](docs/SECURITY.md)).
- `DEMO_FAIL_TOOL=<tool name>` (e.g. `search_nearby_places`): the first 2 executions of that tool fail with a simulated outage (`PROVIDER_UNAVAILABLE`, "Simulated outage (demo)"). That outlasts the planner's single internal retry, so the model must recover; the Agent trace shows the failed row as "simulated outage (demo)". The server logs `[demo] simulated failure for <tool>` at startup.
- Simulated drive: a labeled "Simulated" navigation mode with a "Force detour" button.
- `MAPS_PROVIDER=fake`, `AI_PROVIDER=fake`: test-only fixture maps and rule-based model used by the e2e suite.

## Acceptance scenarios
- **Mid-trip change: implemented.** "Add a pharmacy after the gas station, but keep my arrival deadline."
  - How it works: `POST /api/trips/:id/modify` re-plans the saved trip from the car's position. The remaining stops are given to the planner as refs, with the same resume path as an answered clarification (eval case 14). The saved deadline is kept unless the request names a new time or drops it, and a trace row says so. The server returns the proposed plan plus a diff: added stops and what they follow, removed stops, ETA before and after, deadline, feasible, slack. Confirming updates the same trip (stops replaced in one transaction, start and stops already driven past kept); it does not create a new one. The first plan's stop facts (accessible parking, opening hours) are saved with it, so constraints are re-checked honestly.
  - Demo (fake providers, no API keys): start the server with `MAPS_PROVIDER=fake AI_PROVIDER=fake`. Click Use my location, ask "take me to the mall and stop for gas before 11:30 pm", pick Avalon Mall and Confirm. Click Simulate. In the Navigate card, type "add a pharmacy after the gas station, keep my deadline" into Change plan. The card shows "Added: <pharmacy> after Kenmount Gas · ETA … → … · still N min before 11:30 PM" (the pharmacy is the one with the smallest detour from where the car is) (red if the deadline would be missed). Click Confirm change: the drive continues from the car on the new route, and History still shows one trip, now with the pharmacy. With Gemini, "Take me to Avalon Mall and stop for gas, I need to be there by 5:30 pm" works the same way.
  - Covered by `server/tests/modify.test.js` and the e2e journey "mid-trip change".

## Screenshots to capture
Not committed yet. Capture these into `docs/img/`:
- `docs/img/plan.png`: review card for a feasible AI plan (stops with name · street, one badge row each, legs, one arrival line).
- `docs/img/trace.png`: the Agent trace panel expanded after a plan (model, tool, guard and code rows).
- `docs/img/conflict.png`: an infeasible plan ("gas, pharmacy and coffee, arrive at Avalon Mall in 20 minutes") with the red conflict box and "Drop ..." alternatives.
- `docs/img/navigation.png`: Navigate card during a simulated drive (ETA panel, "Simulated drive" chip, ideally after Force detour).
- `docs/img/injection.png`: a plan with `DEMO_INJECTION=true` showing the yellow "Demo mode" chip and the "Untrusted text removed" note.

## REST API
All endpoints except `/api/health`, `/api/health/db`, `/api/health/flags` and `POST /api/session` require `Authorization: Bearer <token>`.

- `GET /api/health` — Basic server liveness check.
- `GET /api/health/db` — Database connectivity check.
- `GET /api/health/flags` — Public. Returns only `{ demoInjection, demoFailTool, mapsProvider, aiProvider }`, so the UI can label demo modes and providers honestly (header chips).
- `POST /api/session` — Creates an anonymous user session and returns a bearer token (stores only its SHA-256 hash).
- `POST /api/geocode` — Searches candidate places matching a text query with optional focus coordinates.
- `POST /api/route` — Computes driving route geometry, distance, duration, and legs for 2–10 waypoints.
- `POST /api/places/nearby` — Searches nearby places by category around a coordinate within a radius.
- `POST /api/plan` — Runs the AI trip planner and returns `needs_clarification`, `awaiting_confirmation`, or `failed` with `fallback: "manual_entry"`. Every response (also `/answer` and `/swap`) includes `trace` (redacted step rows), `model`, `promptVersion` and `totalMs`.
- `POST /api/plan/:planId/answer` — Resumes a pending clarification plan with `{ ref }` or `{ text }`.
- `POST /api/plan/:planId/confirm` — Saves an `awaiting_confirmation` plan as a trip (`Idempotency-Key` required; stops sourced as `provider`) and deletes the pending plan. For a plan from `/modify`, it updates that trip instead of creating one.
- `POST /api/trips/:id/modify` — Mid-trip change for a saved AI trip: `{ text (3-300), currentPosition: { lat, lon }, clientNowIso, visitedStops? }`. Same response as `/api/plan` plus `tripId` and `diff: { added: [{ label, afterLabel }], removed: [{ label }], etaBefore, etaAfter, deadline, feasible, slackMin }`. 404 for another user's trip, 409 `NO_PLAN` if the trip has no AI plan.
- `POST /api/trips` — Saves a trip with 2–10 stops (`Idempotency-Key` required).
- `GET /api/trips` — Lists saved trips for the current session user.
- `GET /api/trips/:id` — Returns a single saved trip and its stops if owned by the current user.
- `DELETE /api/trips/:id` — Deletes a single saved trip if owned by the current user.
- `DELETE /api/trips` — Deletes all saved trips for the current user.
- `GET /api/eval/summary` — The current user's planner stats: event count, success rate, p50/p95 latency and top error codes.

Example `POST /api/plan` request:
```json
{
  "text": "Drive to Avalon Mall, grab gas first, arrive by 4:30 PM",
  "origin": { "lat": 47.5615, "lon": -52.7126, "label": "Downtown" },
  "clientNowIso": "2026-12-19T16:00:00-03:30"
}
```

Example `POST /api/plan` response (`200 OK`):
```json
{
  "status": "awaiting_confirmation",
  "planId": "8f14e45f-ceea-467a-8e34-6c5f9b4d7c12",
  "plan": {
    "stops": [
      { "ref": "p2", "label": "Esso Station", "address": "100 Elizabeth Ave", "lat": 47.57, "lon": -52.73, "category": "gas_station", "required": true, "durationMin": 7 },
      { "ref": "p1", "label": "Avalon Mall", "address": "48 Kenmount Rd", "lat": 47.558, "lon": -52.752, "category": null, "required": true, "durationMin": 0 }
    ],
    "route": { "distanceKm": 6.5, "durationMin": 12, "legs": [{ "distanceKm": 3.0, "durationMin": 6 }, { "distanceKm": 3.5, "durationMin": 6 }] },
    "feasibility": { "arrivalAt": "2026-12-19T19:49:00.000Z", "totalMin": 19, "driveMin": 12, "stopMin": 7, "feasible": true, "slackMin": 11, "reasons": [] },
    "alternatives": []
  }
}
```

## Assumptions
- Auth is anonymous-first: a random token is issued per browser. Only its SHA-256 hash is stored. No accounts or passwords.
- Maps data is shown only on a Google map, to follow Google Maps Platform terms.

## AI tools used
- Google Antigravity IDE with Gemini Helium (code generation from my prompts)
- Claude (planning, design review, prompt writing, debugging help)
I reviewed, ran and tested all code. Each feature was verified manually and by the automated tests.