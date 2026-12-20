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

## Run
```
cd server && npm install && npm run dev     # terminal 1, http://localhost:3001
cd client && npm install && npm run dev     # terminal 2, http://localhost:5173
```

## Tests
`cd server && npm test`. All tests use stubbed maps/model providers and never call paid APIs.

## Implemented so far
- Location permission with graceful denial and typed-address fallback
- Place search and multi-stop routing via Google, with a traffic-aware ETA label
- Anonymous sessions (hashed bearer tokens), trip history with view/delete/delete-all
- Idempotent trip saves (`Idempotency-Key` header), per-user authorization on every query
- Input validation (zod), rate limiting, provider errors mapped to clear 4xx/5xx codes, in-memory places cache

## Assumptions
- Auth is anonymous-first: a random token is issued per browser. Only its SHA-256 hash is stored. No accounts or passwords.
- Maps data is shown only on a Google map, to follow Google Maps Platform terms.

## AI tools used
- Google Antigravity IDE with Gemini Helium (code generation from my prompts)
- Claude (planning, design review, prompt writing, debugging help)
I reviewed, ran and tested all code. Each feature was verified manually and by the automated tests.