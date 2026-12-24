import { config as loadEnv } from 'dotenv';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

loadEnv({ path: fileURLToPath(new URL('../../.env', import.meta.url)) });

const schema = z.object({
  PORT: z.coerce.number().default(3001),
  DATABASE_URL: z.string().min(1),
  GOOGLE_MAPS_API_KEY: z.string().min(1),
  // 'fake' (evals/fixtures.js maps) is for tests only.
  MAPS_PROVIDER: z.enum(['google', 'ors', 'fake']).default('google'),
  // 'fake' (deterministic rule-based model in ai/fakeModel.js) is for tests only.
  AI_PROVIDER: z.enum(['gemini', 'fake']).default('gemini'),
  ORS_API_KEY: z.string().optional(),
  GEMINI_API_KEY: z.string().optional(),
  GEMINI_MODEL: z.string().optional(),
  AI_MAX_STEPS: z.coerce.number().default(8),
  AI_TIMEOUT_MS: z.coerce.number().default(10000),
  CLIENT_ORIGIN: z.string().default('http://localhost:5173'),
  // Demo only: name of a tool whose first 2 executions fail (e.g. search_nearby_places). Empty = off.
  DEMO_FAIL_TOOL: z.string().trim().default(''),
});

// Fail fast at startup if config is wrong, instead of failing mid-request.
export const config = schema.parse(process.env);
