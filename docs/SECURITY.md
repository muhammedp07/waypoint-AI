# Security and privacy

This page covers what Waypoint AI stores, how long it keeps it, and how the planner resists prompt injection. It describes a prototype, not a production-hardened system; see "Known limitations". Each statement points to the code that implements it.

## Data collected

| Data | Where | Notes |
|---|---|---|
| Anonymous user id | `users` | Random UUID. No name, email or phone number. |
| Session token | `sessions` | Only the SHA-256 hash is stored (`server/src/auth.js`). The raw token lives in the browser. Sessions expire after 30 days. |
| Saved trips | `trips` | Saved only after the user confirms a plan or saves a manual route. Holds the original request text (`raw_request`), the confirmed plan as JSON (stops, route distance and duration, feasibility, constraint results, the stops' provider facts such as accessible parking and opening hours), distance and duration. |
| Stops | `stops` | Label, coordinates, provider and provider place id of each stop. **The first stop is the trip's start**: when the user clicked "Use my location", that is their position at planning time, labelled "My location". |
| Preferences | `preferences` | The table exists in `schema.sql`, but no code reads or writes it. |
| Eval events | `eval_events` | One row per planner run: user id, model, prompt version, latency, success, tool names with ok/error codes, final error code, token counts. No user text, prompts, tool arguments or coordinates (`server/src/db/events.js`). |

## Location data

- **Live navigation fixes stay in the browser.** The GPS watch, the off-route detector, the driven trail and the forced-detour points are kept in memory in the client (`client/src/nav/useNavigation.js`) and never stored.
- **Points sent to the server, not stored:**
  - Reroute and ETA refresh send the car's current point once to `POST /api/route`. The refresh runs every 120 s in GPS mode. The server forwards the point to Google Routes and returns the route; it does not persist it.
  - A mid-trip change sends `currentPosition` to `POST /api/trips/:id/modify`. It is kept only in the in-memory pending plan (15-minute TTL). Confirming keeps the trip's original start and visited stops; the current position is not saved as a stop.
- **Points sent and stored:** the planning origin (`/api/plan`) becomes the saved trip's first stop when the user confirms.
- **The model never receives coordinates.** Gemini sees the origin's label, place refs, labels and addresses (`server/src/ai/planner.js`, `server/src/ai/tools.js`).
- **Logs** mask decimal coordinates with 4 or more decimals (`redact()`).
- **Third parties.** User request text goes to Google Gemini, and origins and stop coordinates go to Google Places and Routes.

## Retention

- Sessions are deleted once expired (30 days after creation).
- Eval events are deleted after 30 days.
- Trips are kept until the user deletes them.

`server/src/db/retention.js` runs `purge()` at startup and every 24 hours.

## Secrets

- All keys come from environment variables (root `.env`, loaded by `server/src/config.js`). `.gitignore` excludes `.env` and `.env.*` except `.env.example`, which covers `client/.env.local`. Only `.env.example` files with placeholders are committed.
- Google keys are split and restricted:
  - The **server key** is used only by the server (`x-goog-api-key` header for Places/Routes; Gemini has its own key in the same header) and is never sent to the browser.
  - The **browser key** (`VITE_GOOGLE_MAPS_BROWSER_KEY`) is visible in the client bundle by design, so its restriction is what protects it. Requests from other origins are rejected (the app then shows "Map unavailable", see below).
  - Restrictions (Google Cloud console): Server key: API-restricted to Places API (New), Routes API and Geocoding API. Browser key: Maps JavaScript API only, HTTP referrer http://localhost:5173/*.
- **Spend controls.** Google Cloud spend during development: $0.00 (Billing > Reports, checked Dec-17 to Dec 26). Controls: daily quota of 100 requests each on Places API (New), Routes API and Geocoding API; 300 map loads/day on Maps JavaScript API; $1 budget alert. Gemini API used on the free tier.
- Logs pass through `redact()` (`server/src/security/redact.js`), which masks Google API keys (`AIza…`), `Bearer` tokens and decimal coordinates. The secret scan `git log -p | grep -E "AIza[0-9A-Za-z_-]{20,}"` prints exactly one line: the made-up key `AIzaSyA1234567890abcdefghijklmnop` used as input in the redaction test (`server/tests/security.test.js`). There is no other match.
- `server/src/db/roles.sql` and `docker-compose.yml` contain **local development** database passwords (`nav_dev_pw`, `nav_app_dev_pw`). They are not secrets for any deployed system and must be changed for anything beyond localhost.

## Prompt-injection controls

Place descriptions from Google are third-party text and may contain instructions aimed at the model. The planner has four layers, from strongest to weakest:

1. **Tool allow-list.** Gemini runs in forced function-calling mode (`mode: "ANY"`, `allowedFunctionNames`) with only the planner's tools.
   - Any other tool name (for example `send_location` or `fetch_url`) returns `TOOL_NOT_ALLOWED` and is never executed.
   - No tool makes outbound requests other than the maps provider, reads secrets or writes to the database.
   - `save_trip` is declared but never executed. Saving requires `POST /api/plan/:id/confirm` from the user.
2. **Refs, not coordinates.** The model refers to places by server-issued refs (`origin`, `p1`, …).
   - Coordinates and place ids always come from the maps provider, and unknown refs are rejected (`UNKNOWN_REF`). Injected text therefore cannot point a route at a location the model made up.
   - Code, not the model, picks which nearby result a stop uses, and checks that a named destination is in the plan.
3. **Sanitizing untrusted text.** Every `untrustedDescription` passes through `sanitizeUntrusted()` (`server/src/security/untrusted.js`) before the model sees it.
   - It strips control and zero-width characters, collapses whitespace and truncates to 300 characters.
   - Text matching an injection pattern (checked on the full text before truncation) is replaced with `[removed: text contained instructions]`.
   - The `injectionSuspected` flag goes to the model and is carried onto plan stops. The review card shows "Untrusted text removed from this place's description" on those stops.
   - Provider `primaryType` values are accepted only if they match `^[a-z_]{1,40}$`.
4. **Output filtering.** URLs are stripped from the model-written plan `notes` before they reach the user.

The prompt also tells the model that `untrusted*` fields are data and must not be followed. That is a soft control; layers 1 and 2 do not depend on it.

## Agent trace redaction

Every planner response includes a `trace` (`server/src/ai/trace.js`), shown in the Agent trace panel.

- Rows contain step kind, tool or model name, ok flag, error code, retry count, milliseconds and a short summary built from counts, distances and codes.
- They never contain user text, tool arguments, coordinates or raw third-party text.
- Model-supplied tool names must match `^[a-z][a-z0-9_]{0,39}$`, otherwise they appear as `invalid_tool_name`. Error codes must match `^[A-Z][A-Z0-9_]{0,39}$`, otherwise `ERROR`.
- **Exception:** constraint and selection rows name the provider places that code swapped or selected. Those labels have URLs removed, whitespace collapsed and a 60- or 80-character cap.
- The same no-user-text rule applies to `eval_events`.

## Demo flags and honesty labels

All demo flags are off by default and are for demonstrations only.

| Flag | Effect | Where it shows |
|---|---|---|
| `DEMO_INJECTION=true` | Plants a prompt-injection payload in the first nearby result (`server/src/providers/maps/demoInjection.js`), so the sanitizer can be seen working | Header chip "Demo mode: injection"; review card "⚠ Simulated injection (demo)"; server log `[demo] simulated injection enabled` |
| `DEMO_FAIL_TOOL=<tool>` | The first 2 executions of that tool after server start throw a simulated `PROVIDER_UNAVAILABLE` (`server/src/ai/demoFailure.js`), which outlasts the planner's single retry | Header chip "Demo mode: fail <tool>"; trace row "simulated outage (demo)"; server log `[demo] simulated failure for <tool>`. An unknown tool name is ignored with a warning |
| `MAPS_PROVIDER=fake`, `AI_PROVIDER=fake` | Test-only fixture maps and rule-based model (used by e2e) | Header chips "fake maps" / "fake AI"; server log `[fake] … provider in use` |

`GET /api/health/flags` is public and returns exactly four fields: `{ demoInjection, demoFailTool, mapsProvider, aiProvider }`. `demoFailTool` is reported only when it is actually applied (a known tool and the default planner). No keys, URLs or other configuration are returned. The client uses it only to draw the chips above.

## Map failure handling

If Google rejects the browser key (for example a referrer mismatch) or the Maps script fails to load, the app keeps working without a map.

- Google signals a rejected key only through the global `gm_authFailure` callback; the script still counts as loaded. `createAuthFailureWatch` (`client/src/nav/mapGuard.js`) wraps that callback and keeps any earlier handler.
- Map overlays render only when `canDrawOnMap` is true: a map instance, loader status `LOADED`, `google.maps.Polyline` present, and no auth failure.
- `MapErrorBoundary` contains any map render error to the map area. The map area then shows "Map unavailable — navigation still works in the side panel", while planning, navigation and history keep working.
- Covered by `client/src/nav/mapGuard.test.js`. The e2e suite runs with an empty browser key.

## Request hardening

- `helmet()` sets security headers, and CORS allows only `CLIENT_ORIGIN` (default `http://localhost:5173`).
- JSON bodies are capped at 10 kb.
- Every body, parameter and `Idempotency-Key` header is validated with zod. Validation errors return `400 VALIDATION` with field paths; malformed JSON returns `400 BAD_JSON`.
- Unexpected errors return `500 INTERNAL` with a generic message. The stack goes to the log through `redact()`.
- All SQL uses parameterized queries (`server/src/db/*.js`).

## Authorization

- Every trip query is scoped by `user_id`. Another user's trip returns 404, also for `/modify`.
- Pending plans (`/answer`, `/swap`, `/confirm`) are bound to the user who created them, and return 404 for anyone else.
- Session tokens are 32 random bytes, stored only as SHA-256 hashes, so a database leak does not expose usable tokens.

## Least privilege

The app connects as `nav_app` (`server/src/db/roles.sql`). That role has `SELECT, INSERT, UPDATE, DELETE` on tables and `USAGE, SELECT` on sequences, and no DDL rights. The `nav` owner role is used only to create the schema: by Docker on first start, and by the CI e2e job.

## Rate limits

- All `/api` routes: 60 requests per minute per IP.
- Planner routes (`/api/plan`, `/answer`, `/swap`, `/confirm`, `/api/trips/:id/modify`): 10 requests per minute per user, or per IP when there is no session. This protects the LLM quota.

## User deletion controls

- Delete one trip: `DELETE /api/trips/:id`.
- Delete all history: `DELETE /api/trips`. Stops cascade.
- There is no endpoint to delete the anonymous user or its eval events. Eval events age out after 30 days.

## Known limitations

- **Anonymous authentication.** Losing the token means losing access to saved trips; there is no account recovery.
- **In-memory state.** Pending plans, confirmed-plan records and rate-limit counters are kept in memory. They reset when the server restarts and are not shared across instances.
- **Bypassable detector.** The regex injection detector can be bypassed with paraphrasing, other languages or encodings. Layers 1 and 2 are what stop real harm; layer 3 reduces noise and makes attempts visible.
- **Start location stored.** The start of a saved trip may be the user's real location ("My location"). Deleting the trip removes it.
- **Gemini free tier.** On the free tier, Google may use prompts (which include the user's request text) to improve its products. Do not use the free tier with real user data.
- **Development credentials.** The DB passwords in `roles.sql` / `docker-compose.yml` are development defaults.
