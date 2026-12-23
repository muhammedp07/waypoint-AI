import { pool } from './pool.js';

export async function insertEvalEvent(evt) {
  const {
    userId = null,
    tripId = null,
    kind,
    model = null,
    promptVersion = null,
    latencyMs = null,
    success,
    toolCalls = null,
    errorCode = null,
    tokensIn = null,
    tokensOut = null,
  } = evt;

  const { rows } = await pool.query(
    `INSERT INTO eval_events
       (user_id, trip_id, kind, model, prompt_version, latency_ms, success, tool_calls, error_code, tokens_in, tokens_out)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
     RETURNING id, user_id, trip_id, kind, model, prompt_version, latency_ms, success, tool_calls, error_code,
               tokens_in, tokens_out, created_at`,
    [
      userId,
      tripId,
      kind,
      model,
      promptVersion,
      Number.isFinite(latencyMs) ? Math.round(latencyMs) : null,
      Boolean(success),
      toolCalls == null ? null : JSON.stringify(toolCalls),
      errorCode,
      Number.isFinite(tokensIn) ? Math.round(tokensIn) : null,
      Number.isFinite(tokensOut) ? Math.round(tokensOut) : null,
    ]
  );

  return rows[0] ?? null;
}

// Only this user's events; capped so the summary stays cheap.
export async function listEvalEventsForUser(userId, { limit = 1000 } = {}) {
  const { rows } = await pool.query(
    `SELECT success, latency_ms, error_code
       FROM eval_events
      WHERE user_id = $1
      ORDER BY created_at DESC
      LIMIT $2`,
    [userId, limit]
  );
  return rows.map((r) => ({ success: r.success, latencyMs: r.latency_ms, errorCode: r.error_code }));
}
