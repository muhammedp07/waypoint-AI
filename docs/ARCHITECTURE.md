# Architecture

Waypoint AI turns a plain-English trip request into a validated multi-stop driving plan. The model chooses tools and extracts intent. Server code validates every call, executes the tools, chooses the concrete places, computes routes, times and constraints, and saves a trip only after the user confirms it.

Numbers on this page come from the code or from `server/evals/results-*.json`. Anything that could not be checked in the repo is marked TODO.

## Components and trust boundaries

```mermaid
flowchart LR
  subgraph Browser["Browser (React + Vite)"]
    UI["Planner UI, review card,<br/>agent trace panel, history"]
    NAV["Live navigation<br/>GPS watch or simulated drive,<br/>off-route detector, progress ETA"]
    GMAPS["Google Maps JS map<br/>(browser key, referrer-restricted)"]
  end

  subgraph Server["Node / Express API (trusted zone)"]
    MW["helmet, CORS, 10 kb JSON limit,<br/>rate limits, bearer session, zod"]
    PL["Planner loop<br/>forced tool mode, allow-list,<br/>max 8 steps, repeat guard"]
    TOOLS["Tool registry<br/>geocode, nearby, route,<br/>stop duration, clarify, propose"]
    DET["Deterministic code<br/>selection, grounding, ambiguity,<br/>feasibility, constraints, alternatives"]
    SAN["sanitizeUntrusted()<br/>redact() for logs"]
    PEND["Pending plans + rate-limit counters<br/>(in memory)"]
  end

  GEM["Gemini REST API<br/>generateContent"]
  GPLACES["Google Places API (New)<br/>Routes API"]
  PG[("Postgres 16<br/>app connects as nav_app")]

  UI -- "UNTRUSTED: user text, origin,<br/>clientNowIso" --> MW
  NAV -- "reroute / ETA refresh:<br/>current point, not stored" --> MW
  MW --> PL
  PL -- "system prompt, user text,<br/>refs, labels (no coordinates)" --> GEM
  GEM -- "UNTRUSTED: function calls" --> PL
  PL --> TOOLS
  TOOLS -- "server key" --> GPLACES
  GPLACES -- "UNTRUSTED: place names,<br/>descriptions" --> SAN
  SAN --> TOOLS
  TOOLS --> DET
  DET --> PL
  PL --> PEND
  MW -- "least privilege: DML only,<br/>every query scoped by user_id" --> PG
  GJS["Google Maps JavaScript API"]
  GMAPS -. "map display, browser key" .-> GJS
```

| Boundary | What crosses it | Control |
|---|---|---|
| Browser to API | User text, origin, `clientNowIso`, answers, swaps, confirmations | zod schemas on every body, 10 kb JSON limit, 60 req/min per IP on `/api`, 10 req/min per user on planner routes, bearer session (SHA-256 hash stored) |
| Gemini output to planner | Function calls with arguments | Allow-list (`TOOL_NOT_ALLOWED`), zod argument schemas (`INVALID_ARGS`), refs instead of coordinates (`UNKNOWN_REF`), destination check, grounding and ambiguity guards, `save_trip` refused without user confirmation |
| Google place data to planner | Names, addresses, descriptions, types, hours, parking flags | `sanitizeUntrusted()` on descriptions (control characters stripped, 300-character cap, instruction patterns replaced), `safePrimaryType()`, trace labels URL-stripped and length-capped |
| API to Postgres | Trips, stops, sessions, redacted eval events | `nav_app` role with SELECT/INSERT/UPDATE/DELETE only (`server/src/db/roles.sql`); parameterized queries; every trip query filtered by `user_id` |
| Positions | GPS fixes | Fixes stay in the browser. The planner origin, reroute and ETA-refresh points, and the mid-trip `currentPosition` are sent to the server to compute a route. The model never receives coordinates. See [SECURITY.md](SECURITY.md#location-data) for what is stored. |

## One plan, end to end

```mermaid
sequenceDiagram
  autonumber
  actor U as User
  participant C as Client
  participant A as Express API
  participant P as Planner
  participant G as Gemini
  participant T as Tools
  participant M as Google Places / Routes
  participant D as Deterministic code
  participant DB as Postgres

  U->>C: "Take me to Avalon Mall, gas first, before 4:30"
  C->>A: POST /api/plan {text, origin, clientNowIso}
  A->>A: session, rate limit, zod
  A->>P: run()
  loop up to AI_MAX_STEPS (8)
    P->>G: generateContent (mode ANY, allowedFunctionNames)
    G-->>P: functionCall(s)
    P->>P: allow-list, zod args, repeat guard
    alt geocode / nearby / route / duration
      P->>T: tool.run(args, ctx) (1 retry on provider error)
      T->>M: HTTPS, server key, 8 s timeout (places cached 10 min)
      M-->>T: places / route
      T->>T: dedupe, type filter, sanitize, refs p1..pN
      T-->>P: refs, labels, detourKm (no coordinates)
      P->>G: functionResponse
    else ask_clarification
      P->>D: options = verified matches for the vague term
      P-->>A: needs_clarification
    else propose_plan
      P->>D: refs known? named destination present?
      D-->>P: else UNKNOWN_REF / DESTINATION_MISSING back to the model
      P->>D: grounding + ambiguity guard
      D-->>P: may force needs_clarification
      P->>T: compute_route(origin + stops)
      P->>D: arrival per stop, code selects nearby place, must-constraint swaps
      P->>T: re-route once if a stop changed
      P->>D: annotate constraints, feasibility vs deadline, alternatives if infeasible
      P-->>A: awaiting_confirmation + plan + redacted trace
    end
  end
  A->>A: pending store (15 min TTL, bound to user)
  A-->>C: plan, trace, model, promptVersion, totalMs
  C-->>U: review card (stops, badges, conflicts, alternatives)
  U->>C: Confirm (or pick an alternative)
  C->>A: POST /api/plan/:id/confirm (Idempotency-Key)
  A->>DB: insert trip + stops in one transaction
  A-->>C: 201 trip
```

### Mid-trip change

```mermaid
sequenceDiagram
  autonumber
  actor U as User
  participant C as Client (navigating)
  participant A as Express API
  participant P as Planner
  participant DB as Postgres

  U->>C: "add a pharmacy after the gas station, keep my deadline"
  C->>A: POST /api/trips/:id/modify {text, currentPosition, clientNowIso, visitedStops}
  A->>DB: getTrip(user_id, id) (404 if not the owner, 409 NO_PLAN without an AI plan)
  A->>A: buildModifyInput: remaining stops become refs, saved facts kept
  par
    A->>A: ETA before = route from current position over remaining stops
  and
    A->>P: run(origin = current position, currentPlan, MODIFY_NOTE)
  end
  P->>P: same loop and checks as a new plan, kept stops keep their constraints,<br/>deadline kept unless the text changes it (trace row says so)
  P-->>A: awaiting_confirmation
  A-->>C: plan + diff {added, removed, etaBefore, etaAfter, deadline, feasible, slackMin}
  U->>C: Confirm change
  C->>A: POST /api/plan/:id/confirm
  A->>DB: updateTrip: same trip id, start and visited stops kept, new stops replace the rest
  C->>C: navigation continues from the car on the new route
```

## Model and provider

- **Provider:** Google Gemini through the REST endpoint `POST https://generativelanguage.googleapis.com/v1beta/models/{GEMINI_MODEL}:generateContent` (`server/src/ai/gemini.js`). The API key goes in the `x-goog-api-key` header, never in the URL. No SDK.
- **Keys:** Server key: API-restricted to Places API (New), Routes API and Geocoding API. Browser key: Maps JavaScript API only, HTTP referrer http://localhost:5173/*. The server key never reaches the browser; the Gemini key is separate.
- **Model id:** set by `GEMINI_MODEL`. Every recorded live run used `gemini-3.5-flash-lite` (the `model` field in each results file), which is also the value in `.env.example`.
- **Forced tool mode:** `toolConfig.functionCallingConfig.mode = "ANY"` with `allowedFunctionNames` set to the registry's tool names, so every model turn must be a function call. A free-text answer is never shown to the user.
- **Test doubles:** `AI_PROVIDER=fake` uses `server/src/ai/fakeModel.js`, a rule-based model for the e2e suite. The offline eval uses a scripted model per case. Neither calls an LLM.

## Prompt strategy and versions

The system prompt is short and lists rules, not examples. The model plans by calling tools. It refers to places only by ref, asks instead of guessing, and treats any `untrusted*` field as data. It never computes times. A request changing a saved trip appends one extra line (`MODIFY_NOTE`). The user message carries the client's local time, the origin label (not coordinates), the current plan as refs when modifying, and the request.

| Version | File | What changed and why |
|---|---|---|
| `planner.v1` | `server/src/ai/prompts/planner.v1.js` | First planner: tools only, refs, clarify when ambiguous, required stops, deadline as `deadlineLocalTime`. Used for live runs 1 and 2. |
| `planner.v2` | `server/src/ai/prompts/planner.v2.js` | Added must/prefer constraint extraction (accessible parking, open at arrival, qualities such as "quiet") so code can verify them; the model is told never to claim a constraint is met. The headline brief's "make sure" and "accessible parking" have to become fields code can check. No live run used v2. |
| `planner.v3` | `server/src/ai/prompts/planner.v3.js` | Added detour limits (`maxDetourKm`, "on the way"), told the model that results are ranked and carry `primaryType` and `detourKm` (pick a coffee shop, not fast food), and stated that the destination is always required. Shipped with the coffee-shop type filtering, required-destination and along-route ranking changes (commit 6ae95f5), so the prompt describes what the tools now return. In use now (`server/src/app.js`), and in live run 3 and the final run. |

Each planner event records `promptVersion`, and every API response carries it.

## Structured schemas

- **Function declarations** (`server/src/ai/tools.js`) are JSON-schema objects sent to Gemini: enums for categories and constraint levels, `minItems`/`maxItems` for refs and stops.
- **zod schemas** re-validate every argument on the server, whatever the declaration said: lengths, enums, integer ranges, `HH:MM` for the deadline, and URLs stripped from `notes`.
- **Place refs.** Every place a tool returns gets a server-issued ref (`p1`, `p2`, …; the start is `origin`). The model sees ref, label, address and, for nearby results, type, rating, open-now, wheelchair parking, `detourKm` and sanitized description. Coordinates and provider place ids stay on the server. A plan built from an unknown ref is rejected with `UNKNOWN_REF`.
- **HTTP bodies** are zod-validated in `server/src/app.js` (for example `planBody`: text 3-500 characters, lat/lon ranges, `clientNowIso`).
- **The plan returned to the client** is built by code: stops from verified places, route, feasibility, per-stop constraint status, alternatives, conflicts, warnings and unverifiable qualities.

## Tools

| Tool | Arguments (validated) | What it does | Side effects | Called by |
|---|---|---|---|---|
| `geocode_place` | `query` string 2-200 | Places text search near the origin; duplicates merged (150 m and a contained name); refs assigned | Google Places request (cached 10 min); records the call for the ambiguity and destination checks | Model; also the grounding guard, to look up a vague term itself |
| `search_nearby_places` | `category` enum (gas_station, cafe, pharmacy, electric_vehicle_charging_station, restaurant, parking), `nearRef` ref, `radiusM` 500-20000 | Searches around `nearRef`. Once a destination is known, it searches the route midpoint and the destination instead. Filters by primary type and ranks by category fit, detour and rating. Returns at most 10 | Google Places request(s) (cached 10 min); untrusted descriptions sanitized; refs assigned | Model |
| `estimate_stop_duration` | `category` enum + `other` | Fixed minutes per category | None | Model (code also applies the same table to every stop) |
| `compute_route` | `refs` 2-10 known refs | Route over the refs' coordinates; result validated (`PROVIDER_MALFORMED` on a bad shape) | Google Routes request, traffic-aware | Model; code after `propose_plan`, after a selection or constraint swap, for alternatives |
| `ask_clarification` | `question` 1-200, `candidateRefs` 0-4 | Ends the turn with a question; options are rebuilt from verified matches | Plan stored as pending | Model |
| `propose_plan` | `stops` 1-8 `{ref, category?, required, constraints?}`, `deadlineLocalTime` `HH:MM`, `notes` ≤300 (URLs removed) | Hands the stops to code, which checks, routes, selects, verifies and evaluates them | Plan stored as pending; nothing saved | Model |
| `save_trip` | none | Declared but never executed by the planner: it returns the last proposal for confirmation, or `NO_PROPOSAL` | None. Saving happens only through `POST /api/plan/:id/confirm` | Model (refused) |

Any other name returns `TOOL_NOT_ALLOWED` and runs nothing.

## Model parameters

| Parameter | Value | Where |
|---|---|---|
| Temperature | 0.1 | `gemini.js` `generationConfig` |
| Per model call timeout | `AI_TIMEOUT_MS`, default 10000 ms (`AbortSignal.timeout`) → `AI_TIMEOUT` | `config.js`, `gemini.js` |
| Max model steps per planner run | `AI_MAX_STEPS`, default 8 → `MAX_STEPS_EXCEEDED` | `config.js`, `planner.js` |
| 503 retry | Up to 2 retries, backoff 300 ms × 2^attempt + 0-200 ms jitter; then `AI_UNAVAILABLE`. 429 → `AI_RATE_LIMITED`, never retried | `gemini.js` |
| Tool retry | 1 retry after 300 ms on a `ProviderError` | `planner.js` `runWithRetry` |
| Repeated failure stop | Same tool + same error code twice in a row → `failed`, `manual_entry`, that code; trace "stopped: repeated <CODE>" | `planner.js` |
| Maps request timeout | 8000 ms per Google request | `providers/maps/google.js` |
| Eval throttle (live only) | At most 12 model HTTP attempts per minute (retries included) and a 4 s pause between cases; waits are excluded from latency | `server/evals/run.js` |

There is no end-to-end deadline for a whole planner run: each model call has its own 10 s timeout, and a run may make up to 8 model calls plus tool calls.

## Deterministic components

The model never decides arrival times, feasibility, constraint satisfaction or which of several nearby results to use. Code does, in `server/src/planning/`:

- **Feasibility** (`feasibility.js`): drive minutes from the route plus stop minutes give the total, compared with the deadline (local `HH:MM` resolved against the client's ISO offset). Returns arrival, slack and reasons.
- **Alternatives for infeasible plans** (`feasibility.js`, computed in code with real routes):
  - drop each optional stop;
  - if no stop is optional, drop each required non-destination stop, labelled "removes a stop you asked for";
  - "Keep all stops, arrive at HH:MM": the earliest arrival, rounded up, which becomes the new deadline if the user picks it;
  - swap a stop for a lower-detour candidate from the same search, kept only if it makes the plan feasible.

  Feasible options are listed first. A plan with every stop required therefore still gets at least the later-arrival option.
- **Code selects which nearby place** (`selection.js`, `planner.js` `selectNearbyStops`). For a stop that came from `search_nearby_places`, the model's pick only says which category and search it used. Code re-ranks that search's results by category fit, then must constraints met, then preferences met, then detour from the previous stop to the destination, then rating, and uses the top one. Exceptions: the user named that place in their own words, or chose it in a clarification. When the pick changes, the trace says so, e.g. "code selected Elizabeth Ave Pharmacy (+x km) over model choice Water Street Pharmacy (+y km)".
- **Constraints and open at arrival** (`constraints.js`). Each stop's arrival time comes from the route legs. Accessible parking is checked against Google's `wheelchairAccessibleParking`, opening hours against the place's weekly periods at that arrival minute, and detour against `maxDetourKm`. Unknown data is "not verified", never satisfied. A failed must is swapped for a verified place of the same kind from the same search (re-routed once), or reported as a conflict ("Confirm anyway"). Qualities such as "quiet" are always reported as unverifiable.
- **Destination check** (`destination.js`). If the user named a destination (the latest named or chosen geocode, not a "near X" search), a `propose_plan` that leaves it out is rejected with `destination missing: <name>` and the model can retry. The last stop is always marked required.
- **Detour ranking** (`placeTypes.js`, `geo.js`). Detour is straight-line (haversine) extra distance via the place, not road distance. Nearby results are ranked by category fit, then detour, then rating. A cafe search drops fast food, gas stations and convenience stores unless nothing else is found (then kept with a warning).
- **Ambiguity and grounding** (`ambiguity.js`, `planner.js`):
  - A generic query ("the mall") with 2+ matches always becomes a clarification, even if the model proposed a plan.
  - A geocode query containing words the user never said is treated as ungrounded and the server asks instead.
  - Clarification options always include the verified matches.
- **Dedupe** (`dedupe.js`): geocode results within 150 m whose names contain one another are merged before refs are assigned.
- **Off-route** (client, `nav/geo.js`, `nav/useNavigation.js`): more than 50 m from the route line on 3 consecutive fixes is off route; reroute at most once per 20 s; in GPS mode the route is refreshed from the car every 120 s.
- **Stop durations** (`tools.js` `STOP_DURATION_MIN`): gas 7, EV charging 30, cafe 15, pharmacy 10, restaurant 35, parking 5, other 10 minutes; the destination 0.

## Reliability

- **Idempotency:** `POST /api/trips` and `/api/plan/:id/confirm` require an `Idempotency-Key`. Trips have `UNIQUE (user_id, idempotency_key)` with `ON CONFLICT DO NOTHING`. Confirm also keeps an in-memory record of confirmed plan + key, so a repeated confirm returns the same trip.
- **Fallbacks:** every planner failure returns HTTP 200 with `status: failed`, `fallback: manual_entry` and a code. The client keeps the typed text and shows manual entry (e2e journey "AI outage"). Without `GEMINI_API_KEY` the planner returns `AI_NOT_CONFIGURED`.
- **Error codes:**

  | Area | Codes |
  |---|---|
  | Model | `AI_TIMEOUT`, `AI_UNAVAILABLE` (503 after retries), `AI_RATE_LIMITED`, `AI_UNREACHABLE`, `AI_ERROR`, `AI_MALFORMED`, `MAX_STEPS_EXCEEDED` |
  | Tools | `TOOL_NOT_ALLOWED`, `INVALID_ARGS`, `UNKNOWN_REF`, `DESTINATION_MISSING`, `NO_PROPOSAL`, `TOOL_ERROR` |
  | Providers | `PROVIDER_UNAVAILABLE`, `PROVIDER_MALFORMED`, … (`ProviderError`) |
  | HTTP | `VALIDATION`, `BAD_JSON`, `ORIGIN_REQUIRED`, `NOT_FOUND`, `INVALID_STATE`, `NO_PLAN`, `RATE_LIMITED`, `INTERNAL` |
- **Malformed provider data:** the Google adapter and `normalizeRoute` reject a route without a legs array of the right length or with non-finite numbers, as `PROVIDER_MALFORMED`. Repeated identical failures stop the run early (eval #6).
- **Map-failure resilience** (client): overlays draw only when `canDrawOnMap` (a map instance, loader status `LOADED`, `google.maps.Polyline` present, and no auth failure). Google reports a rejected key only through the global `gm_authFailure` callback while the script still counts as loaded. `createAuthFailureWatch` wraps that callback (keeping any earlier handler), so a rejected key stops drawing and shows "Map unavailable — navigation still works in the side panel". `MapErrorBoundary` contains any map render crash to the map area. Covered by `client/src/nav/mapGuard.test.js`; the e2e suite runs with no browser key.
- **Reroute failures** keep the current route; the 20 s cooldown limits retries.

## Observability

- **Agent trace:** every `/api/plan`, `/answer`, `/swap` and `/modify` response carries `trace` rows (`step`, `kind` model/tool/guard/deterministic, `name`, `ok`, `errorCode`, `retries`, `ms`, `summary`), plus `model`, `promptVersion` and `totalMs`. Rows hold names, codes, counts, distances and timings only, never user text, tool arguments, coordinates or raw place text. The exceptions are selection and constraint rows, which name the provider places involved (URLs removed, length capped). Model-supplied tool names are validated against `^[a-z][a-z0-9_]{0,39}$`. The client shows the rows in the Agent trace panel.
- **`eval_events` table:** one row per planner run: model, prompt version, latency, success, tool calls (name, ok, error code), error code, tokens in and out, user id. No prompts, user text, arguments or coordinates. Purged after 30 days.
- **`GET /api/eval/summary`:** the calling user's event count, success rate, p50/p95 latency (nearest rank) and top 5 error codes.
- **Logs:** go through `redact()`: Google keys, bearer tokens and decimal coordinates with 4+ decimals are masked.

## Latency and cost

From the recorded live runs (per case, end to end through the API, throttle waits excluded; nearest-rank percentiles):

| Run | Prompt | p50 | p95 | Tokens in / out (all cases) |
|---|---|---|---|---|
| Run 1 (`results-live-run1.json`) | planner.v1 | 12073 ms | 52027 ms | 62692 / 1692 |
| Run 2 (`results-live-run2.json`) | planner.v1 | 8012 ms | 20961 ms | 75207 / 2107 |
| Run 3 (`results-live-run3.json`) | planner.v3 | 4598 ms | 7941 ms | 119278 / 2253 |
| Final (`results-live-final.json`) | planner.v3 | 4954 ms | 21867 ms | 116863 / 2505 |

- The 10 s timeout applies to each model call. A case is several model calls plus tool calls, and #9 and #14 make two planner requests. That is how a case can take 21.9 s (final run, #14) without any call timing out.
- p95 over 14-15 cases is the slowest case, so it moves a lot between runs.
- **Cost per plan is not computed.** All live eval runs used the Gemini free tier, and the runner records "cost not computed: free tier".
- Google Cloud spend during development: $0.00 (Billing > Reports, checked Dec-17 to Dec 26). Controls: daily quota of 100 requests each on Places API (New), Routes API and Geocoding API; 300 map loads/day on Maps JavaScript API; $1 budget alert. Gemini API used on the free tier.

## Known weaknesses

- **Slow plans.** p95 is above 10 s in three of the four live runs (52.0 s, 21.0 s, 21.9 s). There is no whole-run deadline and no streaming of progress.
- **In-memory state.** Pending plans, confirmed-plan records and rate-limit counters are in memory. They are lost on restart and not shared across instances.
- **Anonymous auth.** A bearer token per browser, with no accounts and no recovery. Losing the token loses the history.
- **Bypassable injection detector.** The regex detector can be beaten by paraphrase, other languages or encodings. The allow-list and refs are what prevent harm.
- **ETA is not predictive.** It scales the provider's duration by remaining distance (refreshed every 120 s in GPS mode). There is no learned or historical prediction.
- **Free-tier limits.** 503 overloads and 429 rate limits happen (live run 1). Retries help with 503 only. The Google Maps daily quotas (100 requests per API, 300 map loads) also cap how much the app can be used in a day.
- **Model-ID retirement.** The model id is pinned in `GEMINI_MODEL`. If Google retires that id, every call returns an HTTP error that the adapter maps to `AI_ERROR`, and planning falls back to manual entry until the env value is changed.
- **"Quiet" and similar qualities cannot be verified** from map data. They are flagged, never claimed.
- **Simulated detour is not road-snapped.** "Force detour" pushes the simulated car 150 m sideways in a straight line. Detour ranking also uses straight-line distance, not road distance.
- **The ORS adapter** (`MAPS_PROVIDER=ors`) has geocode and route only and no nearby search, so the AI planner needs Google. It is a manual switch, not automatic failover.
- **Stale alternatives after a swap.** After a swap through the Change dropdown, the plan keeps the alternatives computed before the swap.
- **No end-to-end tests against real Google or Gemini in CI.** Live evals are run by hand.

## Designed, not implemented

The following are **designs only**. None of this code exists in the repo.

**C. Voice.** *Design.* Browser Web Speech API (`SpeechRecognition`) for push-to-talk input into the same `/api/plan` text field, so all server validation is unchanged. Spoken output via `speechSynthesis` for the next instruction and reroute toasts. A transcript confirmation step before planning, since speech errors look like typos (eval #13 already covers typo input). Nothing would be sent to the server beyond the transcript text.

**D. Preferences / personalization.** *Design.* The `preferences` table (`user_id`, `key`, `value jsonb`) already exists in `schema.sql` but no code reads or writes it. Plan: store explicit choices only (preferred gas brand, default "prefer accessible parking", usual stop durations) after the user opts in. Inject them as a short "user preferences" line in the user message, with prefer-level constraints only, so they never override what the user says. Add a settings page to view and delete them, and include them in "delete all".

**E. Predictive ETA.** *Design.* Today the ETA is progress-based. Plan: request Routes API `departureTime` for future departures, and log anonymized segment speed vs. predicted per route to calibrate a per-hour correction. Show a range ("17-21 min") instead of a point. Re-evaluate feasibility against the deadline on each refresh and warn early.

**F. Disruptions.** *Design.* Poll the route every N minutes during navigation (already every 120 s in GPS mode) and compare the duration with the last value. Over a threshold, offer a re-plan through the existing modify path ("traffic ahead adds 9 min; drop the cafe to stay on time?"), reusing the alternatives code. Closures and incidents would need a traffic-incident data source; none is integrated.

**G. Vision.** *Design.* Photo input (a sign, a handwritten address, a screenshot of a place) sent to a multimodal model that only extracts text. The text then goes through the normal planner with the same grounding guard: the image never produces coordinates. The image is not stored, and the extracted text is shown for confirmation.

**H. Retrieval.** *Design.* Retrieval over the user's own saved trips ("same as last Tuesday"), as a new allow-listed tool `find_past_trip(query)`. It returns refs to stored stops, scoped by `user_id` in SQL, so the model can't read other users' data. Third-party reviews could be retrieved for qualities like "quiet", but would be treated as untrusted text and labelled as reviews, not verification.

**B remainder: budget, energy, scenic.** *Design.*
- **Budget:** fuel price fields from Places (`fuelOptions`) as a prefer/must constraint, verified in code like parking.
- **Energy:** an EV range model. Battery % plus consumption gives a reachable distance. Insert `electric_vehicle_charging_station` stops (the category already exists) when the route exceeds range, with 30 min stop time (already in the table).
- **Scenic:** a route-alternatives request (`computeAlternativeRoutes`) with a scenic score from parks/coast along the polyline. Labelled as a heuristic, never claimed as verified.
