-- Anonymous-first auth: a user row + session token. Documented assumption in README.
CREATE TABLE users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL
);

CREATE TABLE trips (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  idempotency_key text,
  raw_request text,
  status text NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft','confirmed','active','completed','cancelled')),
  plan jsonb,
  deadline_at timestamptz,
  distance_m integer,
  duration_s integer,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, idempotency_key)
);

-- Every stop must come from the maps provider or be typed by the user. Never from the LLM.
CREATE TABLE stops (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  trip_id uuid NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
  position integer NOT NULL,
  label text NOT NULL,
  lat double precision NOT NULL CHECK (lat BETWEEN -90 AND 90),
  lon double precision NOT NULL CHECK (lon BETWEEN -180 AND 180),
  provider text NOT NULL,
  provider_place_id text,
  source text NOT NULL CHECK (source IN ('provider','user_entered')),
  UNIQUE (trip_id, position)
);

CREATE TABLE preferences (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  key text NOT NULL,
  value jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, key)
);

-- Redacted traces only: no raw prompts, no live GPS breadcrumbs.
CREATE TABLE eval_events (
  id bigserial PRIMARY KEY,
  user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  trip_id uuid REFERENCES trips(id) ON DELETE SET NULL,
  kind text NOT NULL,
  model text,
  prompt_version text,
  latency_ms integer,
  success boolean NOT NULL,
  tool_calls jsonb,
  error_code text,
  tokens_in integer,
  tokens_out integer,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX idx_trips_user ON trips(user_id, created_at DESC);
CREATE INDEX idx_stops_trip ON stops(trip_id, position);
CREATE INDEX idx_eval_kind ON eval_events(kind, created_at DESC);
CREATE INDEX idx_eval_user ON eval_events(user_id, created_at DESC);
