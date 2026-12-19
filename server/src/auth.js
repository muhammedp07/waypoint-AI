import crypto from 'node:crypto';
import { pool } from './db/pool.js';

const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export function hashToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

export function generateToken() {
  return crypto.randomBytes(32).toString('base64url');
}

export const defaultSessionStore = {
  async createSession({ tokenHash, expiresAt }) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { rows } = await client.query('INSERT INTO users DEFAULT VALUES RETURNING id');
      const userId = rows[0].id;
      await client.query(
        'INSERT INTO sessions (user_id, token_hash, expires_at) VALUES ($1, $2, $3)',
        [userId, tokenHash, expiresAt]
      );
      await client.query('COMMIT');
      return { userId };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  },

  async findActiveSession(tokenHash) {
    const { rows } = await pool.query(
      'SELECT user_id FROM sessions WHERE token_hash = $1 AND expires_at > now()',
      [tokenHash]
    );
    return rows[0] ? { userId: rows[0].user_id } : null;
  },
};

export function createSessionHandler(sessionStore = defaultSessionStore) {
  return async (_req, res, next) => {
    try {
      const token = generateToken();
      const tokenHash = hashToken(token);
      const expiresAt = new Date(Date.now() + SESSION_TTL_MS);
      await sessionStore.createSession({ tokenHash, expiresAt });
      res.status(201).json({ token });
    } catch (err) {
      next(err);
    }
  };
}

export function createRequireSession(findSession = (tokenHash) => defaultSessionStore.findActiveSession(tokenHash)) {
  return async (req, res, next) => {
    const header = req.headers.authorization;
    const match = typeof header === 'string' ? /^Bearer (\S+)$/.exec(header) : null;
    if (!match) {
      return res.status(401).json({ error: { code: 'UNAUTHORIZED', message: 'Missing or invalid session token.' } });
    }
    try {
      const tokenHash = hashToken(match[1]);
      const session = await findSession(tokenHash);
      if (!session || !session.userId) {
        return res.status(401).json({ error: { code: 'UNAUTHORIZED', message: 'Invalid or expired session token.' } });
      }
      req.userId = session.userId;
      return next();
    } catch (err) {
      return next(err);
    }
  };
}

export const requireSession = createRequireSession();
