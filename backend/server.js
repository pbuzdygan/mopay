import express from 'express';
import { browserSecurity } from './browserSecurity.js';
import morgan from 'morgan';
import cors from 'cors';
import path from 'path';
import { fileURLToPath } from 'url';
import { config } from './runtimeConfig.js';
import { completeStartup } from './demoState.js';
import { initializePin, verifyPinValue } from './pin.js';
import { createSessionAuth } from './auth.js';
import { createPinAttemptGuard, createSecurityAudit } from './security.js';
import { createFinanceRouter } from './financeRoutes.js';
import { inspectLegacy, openAccounts } from './accounts.js';
import { createAccountAccess } from './accountRoutes.js';
import { createAccountFinance } from './accountFinance.js';
import { legacyOwner, prepareLedger } from './ledgerStorage.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

process.umask(0o077);
const app = express();
const PORT = Number(process.env.PORT || 8010);
const { default: db, demoState } = config.demo ? await import('./db.js') : {};
if (config.demo) initializePin(db, '1234');
const APP_VERSION = process.env.APP_VERSION || 'dev';
const APP_REPO = process.env.APP_REPO || 'pbuzdygan/mopay';
const APP_CHANNEL = process.env.APP_CHANNEL || 'main';
const CORS_ALLOWED_ORIGINS = (process.env.CORS_ALLOWED_ORIGINS || '')
  .split(',')
  .map((value) => value.trim())
  .filter(Boolean);
const CORS_ALLOWED_ORIGIN_SET = new Set(CORS_ALLOWED_ORIGINS);
const APP_PIN_MAX_CONCURRENT = (() => {
  const parsed = Number(process.env.APP_PIN_MAX_CONCURRENT || 2);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : 2;
})();
const APP_TRUST_PROXY = (process.env.APP_TRUST_PROXY || '').trim();
if (APP_TRUST_PROXY) {
  const proxyHops = Number(APP_TRUST_PROXY);
  if (!Number.isInteger(proxyHops) || proxyHops < 1 || proxyHops > 10) {
    throw new Error('APP_TRUST_PROXY must be an integer between 1 and 10');
  }
  app.set('trust proxy', proxyHops);
}
app.disable('x-powered-by');
let activePinVerifications = 0;
const auth = createSessionAuth();
const pinAttemptGuard = createPinAttemptGuard();
const securityAudit = createSecurityAudit({ webhooks: !config.demo, failureType: config.demo ? 'PIN_FAIL_THRESHOLD' : 'AUTH_FAIL_THRESHOLD' });

app.use(browserSecurity);
morgan.token('mopay-route', (req) => req.route?.path || (req.originalUrl.startsWith('/api/') ? '/api' : '/asset'));
app.use(morgan(':method :mopay-route :status :response-time ms'));

if (config.demo && CORS_ALLOWED_ORIGINS.length > 0) {
  app.use(
    cors({
      origin: (origin, callback) => {
        if (!origin) return callback(null, true);
        if (CORS_ALLOWED_ORIGIN_SET.has(origin)) return callback(null, true);
        return callback(new Error('Origin not allowed by CORS'));
      },
      credentials: false,
      allowedHeaders: ['Content-Type', 'X-Mopay-Session', 'Authorization'],
      methods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
    })
  );
}

const PUBLIC_API_PATHS = new Set(['/pin/verify', '/pin/logout', '/meta']);
const LARGE_JSON_API_PATHS = new Set(['/import', '/import/validate']);
const pinJsonParser = express.json({ limit: '2kb', inflate: false });
const standardJsonParser = express.json({ limit: '64kb', inflate: false });
const importJsonParser = express.json({ limit: '10mb', inflate: false });
if (config.demo) app.use('/api', (req, res, next) => {
  if (req.path === '/pin/verify') return pinJsonParser(req, res, next);
  if (PUBLIC_API_PATHS.has(req.path)) return next();
  const authResult = auth.authorizeRequest(req);
  if (!authResult.ok) {
    securityAudit.log('AUTH_DENY', {
      ip: req.ip || 'unknown',
      error: authResult.error,
      path: '/api',
      method: req.method,
    });
    return res.status(401).json({ ok: false, error: authResult.error });
  }
  req.authSession = { token: authResult.token, ...authResult.session };
  if (config.demo && !['GET', 'HEAD', 'OPTIONS'].includes(req.method)
      && !(req.method === 'POST' && req.path === '/export')) {
    return res.status(403).json({ error: 'DEMO_READ_ONLY', message: 'Demo mode is read only.' });
  }
  const parser = LARGE_JSON_API_PATHS.has(req.path) ? importJsonParser : standardJsonParser;
  return parser(req, res, next);
});

// Health check
app.get('/health', (_req,res)=> res.json({ status: 'ok' }));

app.get('/api/meta', (_req, res) => {
  res.json({ version: APP_VERSION, repo: APP_REPO, channel: APP_CHANNEL, demo: config.demo, ...(config.demo ? { demoPin: '1234' } : {}) });
});

// Pin verification
if (config.demo) {
app.post('/api/pin/verify', async (req,res,next)=>{
  const ip = req.ip || 'unknown';
  const guardResult = pinAttemptGuard.beforeVerify(ip);
  if (!guardResult.allowed) {
    if (guardResult.retryAfterSeconds) {
      res.setHeader('Retry-After', String(guardResult.retryAfterSeconds));
    }
    securityAudit.log('PIN_VERIFY_BLOCKED', {
      ip,
      reason: guardResult.reason,
      retryAfterSeconds: guardResult.retryAfterSeconds ?? null,
    });
    return res.status(429).json({
      ok: false,
      error: guardResult.reason,
      retryAfterSeconds: guardResult.retryAfterSeconds ?? null,
      message:
        guardResult.reason === 'LOCKOUT'
          ? 'PIN temporarily locked after multiple failures.'
          : 'Too many PIN attempts. Please wait and retry.',
    });
  }

  const { pin } = req.body || {};
  const startedAt = Date.now();
  const minDelayMs = Number(process.env.APP_PIN_MIN_RESPONSE_MS || 250);
  const finishWithDelay = (fn) => {
    const elapsed = Date.now() - startedAt;
    const remaining = Math.max(0, minDelayMs - elapsed);
    if (!remaining) return fn();
    return setTimeout(fn, remaining);
  };
  let pinMatches = false;
  if (typeof pin === 'string' && /^[0-9]{4,8}$/.test(pin)) {
    if (activePinVerifications >= APP_PIN_MAX_CONCURRENT) {
      res.setHeader('Retry-After', '1');
      securityAudit.log('PIN_VERIFY_BLOCKED', {
        ip,
        reason: 'PIN_VERIFY_BUSY',
      });
      return res.status(429).json({
        ok: false,
        error: 'PIN_VERIFY_BUSY',
        retryAfterSeconds: 1,
        message: 'PIN verification is busy. Please retry in a moment.',
      });
    }
    activePinVerifications += 1;
    try {
      pinMatches = await verifyPinValue(db, pin);
    } catch (error) {
      return next(error);
    } finally {
      activePinVerifications -= 1;
    }
  }
  if (pinMatches) {
    pinAttemptGuard.onSuccess(ip);
    const sessionToken = auth.createSession();
    securityAudit.log('PIN_VERIFY_SUCCESS', { ip }, 'info');
    return finishWithDelay(() => res.json({ ok: true, sessionToken }));
  }
  const lockInfo = pinAttemptGuard.onFailure(ip);
  securityAudit.log('PIN_VERIFY_FAIL', {
    ip,
    lockApplied: lockInfo.lockApplied,
    lockMs: lockInfo.lockMs,
  });
  securityAudit.trackFailure(ip);
  if (lockInfo.lockApplied) {
    const retryAfterSeconds = Math.max(1, Math.ceil(lockInfo.lockMs / 1000));
    res.setHeader('Retry-After', String(retryAfterSeconds));
    return finishWithDelay(() =>
      res.status(429).json({
        ok: false,
        error: 'LOCKOUT',
        retryAfterSeconds,
        message: 'PIN temporarily locked after multiple failures.',
      })
    );
  }
  return finishWithDelay(() => res.status(401).json({ ok: false, error: 'Wrong Pin' }));
});

app.post('/api/pin/logout', (req, res) => {
  const token = auth.getTokenFromRequest(req);
  if (token) auth.revokeSession(token);
  res.json({ ok: true });
});

app.use(createFinanceRouter(db, { ownerId: legacyOwner }));
} else {
  const legacy = inspectLegacy();
  const accounts = openAccounts();
  const finance = createAccountFinance(accounts);
  const access = createAccountAccess(accounts, {
    audit: securityAudit, provisionFinance: finance.provision, removeFinance: finance.remove,
    legacyFingerprint: legacy?.fingerprint,
  });
  const ledgerReady = access.keyMatches && prepareLedger(accounts);
  app.use('/api/account', access.router);
  app.use('/api', access.csrf, access.authorize, (req, res, next) => {
    if (req.account.role !== 'user') return res.status(403).json({ error: 'ACCESS_DENIED' });
    const parser = LARGE_JSON_API_PATHS.has(req.path) ? importJsonParser : standardJsonParser;
    parser(req, res, error => {
      if (error) return next(error);
      if (!access.isAuthorized(req)) return res.status(401).json({ error: 'AUTH_REQUIRED' });
      next();
    });
  });
  const dispatch = finance.dispatch(access, !ledgerReady);
  app.use((req, res, next) => req.path.startsWith('/api/') ? dispatch(req, res, next) : next());
}
app.use('/api', (_req, res) => res.status(404).json({ error: 'NOT_FOUND' }));


app.use('/api', (err, _req, res, next) => {
  // A partially streamed XLSX cannot be replaced with a JSON error response.
  if (res.headersSent) return next(err);
  if (err?.type === 'encoding.unsupported' || err?.type === 'charset.unsupported') {
    return res.status(415).json({ ok: false, error: 'UNSUPPORTED_ENCODING' });
  }
  if (err?.type === 'entity.too.large') {
    return res.status(413).json({ ok: false, error: 'PAYLOAD_TOO_LARGE' });
  }
  if (err?.type === 'entity.parse.failed') {
    return res.status(400).json({ ok: false, error: 'INVALID_JSON' });
  }
  console.error('API request failed', err);
  return res.status(500).json({ ok: false, error: 'INTERNAL_ERROR' });
});

// Static frontend
app.use(express.static(path.join(__dirname, 'public')));
app.get('*', (_req,res)=> res.sendFile(path.join(__dirname, 'public', 'index.html')));

const server = app.listen(PORT, ()=> {
  try {
    completeStartup(config, demoState);
    if (config.demo) console.log('Demo mode — sample data, read only. Public demo PIN: 1234');
    console.log('Mopay app listening on :' + server.address().port);
  } catch (error) {
    console.error('Startup state could not be saved:', error.message);
    process.exit(1);
  }
});
