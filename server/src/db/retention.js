import { pool } from './pool.js';
import { redact } from '../security/redact.js';

const DAY_MS = 24 * 60 * 60 * 1000;

export async function purge(db = pool) {
  const sessions = await db.query('DELETE FROM sessions WHERE expires_at <= now()');
  const events = await db.query(
    "DELETE FROM eval_events WHERE created_at < now() - interval '30 days'"
  );
  return { sessions: sessions.rowCount ?? 0, evalEvents: events.rowCount ?? 0 };
}

export function startRetention() {
  const run = () =>
    purge()
      .then((r) => console.log(`[retention] purged ${r.sessions} sessions, ${r.evalEvents} eval events`))
      .catch((err) => console.error('[retention]', redact(err?.message)));
  run();
  setInterval(run, DAY_MS).unref();
}
