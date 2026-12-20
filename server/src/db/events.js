import { pool } from './pool.js';

export async function insertEvalEvent(evt) {
  const {
    userId = null,
    tripId = null,
    kind,
    model = null,
    latencyMs = null,
    success,
    toolCalls = null,
    errorCode = null,
  } = evt;

  const { rows } = await pool.query(
    `INSERT INTO eval_events (user_id, trip_id, kind, model, latency_ms, success, tool_calls, error_code)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     RETURNING id, user_id, trip_id, kind, model, latency_ms, success, tool_calls, error_code, created_at`,
    [
      userId,
      tripId,
      kind,
      model,
      Number.isFinite(latencyMs) ? Math.round(latencyMs) : null,
      Boolean(success),
      toolCalls == null ? null : JSON.stringify(toolCalls),
      errorCode,
    ]
  );

  return rows[0] ?? null;
}
