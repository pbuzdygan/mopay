import crypto from 'crypto';

const DEFAULT_TTL_SECONDS = 60 * 60 * 12;

function parseSessionToken(req) {
  const headerToken = req.get('x-mopay-session');
  if (typeof headerToken === 'string' && headerToken.trim()) {
    return headerToken.trim();
  }
  const authHeader = req.get('authorization');
  if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
    const token = authHeader.slice('Bearer '.length).trim();
    if (token) return token;
  }
  return null;
}

function readPositiveNumberEnv(key, fallback) {
  const value = process.env[key];
  if (!value) return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return parsed;
}

export function createSessionAuth({ readToken = parseSessionToken, validateSession = () => true } = {}) {
  const ttlMs = readPositiveNumberEnv('APP_SESSION_TTL_SECONDS', DEFAULT_TTL_SECONDS) * 1000;
  const maxAgeMs = readPositiveNumberEnv('APP_SESSION_MAX_AGE_SECONDS', DEFAULT_TTL_SECONDS) * 1000;
  const maxSessions = readPositiveNumberEnv('APP_SESSION_MAX_ACTIVE', 5000);
  const sessions = new Map();
  let nextCleanupAt = 0;

  const cleanup = (now = Date.now()) => {
    if (now < nextCleanupAt) return;
    for (const [token, session] of sessions.entries()) {
      if (session.expiresAt <= now) sessions.delete(token);
    }
    nextCleanupAt = now + 60_000;
  };

  const createSession = (identity = {}) => {
    cleanup();
    if (sessions.size >= maxSessions) {
      const oldest = sessions.entries().next().value?.[0];
      if (oldest) sessions.delete(oldest);
    }
    const token = crypto.randomBytes(32).toString('base64url');
    const createdAt = Date.now();
    const deadline = createdAt + maxAgeMs;
    sessions.set(token, { ...identity, createdAt, deadline, expiresAt: Math.min(createdAt + ttlMs, deadline) });
    return token;
  };

  const revokeSession = (token) => {
    if (!token) return false;
    return sessions.delete(token);
  };

  const authorizeRequest = (req) => {
    cleanup();
    const token = readToken(req);
    if (!token) {
      return { ok: false, error: 'AUTH_REQUIRED', token: null };
    }
    const session = sessions.get(token);
    if (!session) {
      return { ok: false, error: 'AUTH_REQUIRED', token };
    }
    if (session.expiresAt <= Date.now()) {
      sessions.delete(token);
      return { ok: false, error: 'AUTH_EXPIRED', token };
    }
    if (!validateSession(req, session)) {
      return { ok: false, error: 'AUTH_REQUIRED', token: null };
    }
    session.expiresAt = Math.min(Date.now() + ttlMs, session.deadline);
    return { ok: true, token, session };
  };

  const requireSession = (req, res, next) => {
    const authResult = authorizeRequest(req);
    if (!authResult.ok) {
      return res.status(401).json({ ok: false, error: authResult.error });
    }
    req.authSession = { token: authResult.token, ...authResult.session };
    next();
  };

  return {
    createSession,
    revokeSession,
    revokeAllSessions: () => sessions.clear(),
    revokeAccountSessions: (accountId) => {
      for (const [token, session] of sessions) {
        if (session.accountId === accountId) sessions.delete(token);
      }
    },
    requireSession,
    authorizeRequest,
    getTokenFromRequest: readToken,
  };
}
