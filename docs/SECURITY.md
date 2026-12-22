# Security and privacy

This page covers what Waypoint AI stores, how long it keeps it, and how the planner resists prompt injection. It describes a prototype, not a production-hardened system. See "Known limitations".

## Data collected

| Data | Where | Notes |
|---|---|---|
| Anonymous user id | `users` | Random UUID. No name, email or phone number. |
| Session token | `sessions` | Only the SHA-256 hash is stored. The raw token lives in the browser. |
| Saved trips and stops | `trips`, `stops` | Saved only after the user confirms a plan. |
| Preferences | `preferences` | Per-user key/value settings. |
| Eval events | `eval_events` | Redacted planner traces: model, prompt version, latency, tool names, ok/error codes. No user text, tool arguments or coordinates. |

GPS positions are **not** sent to the server or stored. Live navigation runs in the browser. The only exception is rerouting: the current point is sent once to compute a new route and is not persisted.

## Retention

- Sessions: 30 days, then purged.
- Eval events: 30 days, then purged.
- Trips: kept until the user deletes them.

`server/src/db/retention.js` runs `purge()` at startup and every 24 hours.

## Secrets

- All keys come from environment variables (`.env`, loaded by `server/src/config.js`). `.env` and `client/.env.local` are in `.gitignore`. Only `.env.example` files with placeholders are committed.
- Google keys are split and restricted:
  - Server key: API-restricted to Places API (New), Routes API and Geocoding API. Never sent to the browser.
  - Browser key: referrer-restricted to `http://localhost:5173/*` and limited to the Maps JavaScript API.
- Logs pass through `redact()` (`server/src/security/redact.js`), which masks Google API keys (`AIza…`), `Bearer` tokens and decimal coordinates.

## Prompt-injection controls

Place descriptions from Google are third-party text and may contain instructions aimed at the model. The planner uses four layers, ordered from strongest to weakest:

1. **Tool allow-list.** Gemini runs in forced function-calling mode with only the planner's tools. Any other tool name (for example `send_location` or `fetch_url`) returns `TOOL_NOT_ALLOWED` and is never executed. No tool can make outbound requests, read secrets or write to the database. Saving a trip needs explicit user confirmation through the API.
2. **Refs, not coordinates.** The model refers to places by server-issued refs (`origin`, `p1`, …). Coordinates and place ids always come from the maps provider, so injected text cannot redirect a route to a location the model makes up.
3. **Sanitizing untrusted text.** Every `untrustedDescription` passes through `sanitizeUntrusted()` (`server/src/security/untrusted.js`) before the model sees it. The function strips control characters, collapses whitespace and truncates to 300 characters. Text that matches an injection pattern is replaced with `[removed: text contained instructions]`. The `injectionSuspected` flag goes to the model, is stored on the place, and is carried onto plan stops. The UI shows an amber badge on those stops.
4. **Output filtering.** URLs are stripped from model-written plan `notes` before they reach the user.

To demo this, set `DEMO_INJECTION=true`. The first nearby result then carries a planted payload, and the review card shows a "Simulated injection (demo)" label. Keep it `false` otherwise.

## Authorization

- Every trip query is scoped by `user_id`. Another user's trip returns 404.
- Pending plans are bound to the user who created them.
- Session tokens are stored as SHA-256 hashes, so a database leak does not expose usable tokens.

## Least privilege

The app connects as `nav_app` (`server/src/db/roles.sql`). That role has `SELECT, INSERT, UPDATE, DELETE` on tables and `USAGE, SELECT` on sequences. It has no DDL rights. The `nav` owner role is used only to create the schema when the container first starts.

## Rate limits

- All `/api` routes: 60 requests per minute per IP.
- `/api/plan*` routes: 10 requests per minute per user, or per IP when there is no session. This protects the LLM quota.

## User deletion controls

- Delete one trip: `DELETE /api/trips/:id`.
- Delete all history: `DELETE /api/trips`.

## Known limitations

- Authentication is anonymous. Losing the token means losing access to saved trips, and there is no account recovery.
- Pending plans and rate-limit counters are kept in memory, so they reset when the server restarts and are not shared across instances.
- The regex injection detector can be bypassed with paraphrasing, other languages or encodings. Layers 1 and 2 are what stop real harm. Layer 3 reduces noise and makes attempts visible.
- On the free tier, Google may use Gemini prompts to improve its products. Do not use the free tier with real user data.
