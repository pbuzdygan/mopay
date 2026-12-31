import express from 'express';
import { browserSecurity } from './browserSecurity.js';
import morgan from 'morgan';
import cors from 'cors';
import path from 'path';
import { fileURLToPath } from 'url';
import db, { demoState } from './db.js';
import { config } from './runtimeConfig.js';
import { completeStartup } from './demoState.js';
import ExcelJS from 'exceljs';
import { loadImportWorkbook } from './importParser.js';
import { parseImportTemplate, templateErrorBody } from './importTemplate.js';
import { IMPORT_LIMITS } from './importLimits.js';
import { createImportRevision, workbookDigest } from './importRevisions.js';
import { exportYearsToWorkbook, exportImportTemplateWorkbook } from './export.js';
import { encryptNumber, decryptToNumber, KEY_FINGERPRINT } from './encryption.js';
import { runEncryptionMigration, evaluateEncryptionState, repairEncryptionState } from './migration.js';
import { runTagsMigration } from './tagsMigration.js';
import { runGroupsMigration } from './groupsMigration.js';
import { initializePin, verifyPinValue } from './pin.js';
import { createSessionAuth } from './auth.js';
import { createPinAttemptGuard, createSecurityAudit } from './security.js';
import { prepareSubscriptionInsert, subscriptionsRouter } from './subscriptions.js';
import { MAX_SUBSCRIPTIONS } from './subscriptionInput.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = Number(process.env.PORT || 8010);
const APP_PIN = config.demo ? '1234' : process.env.APP_PIN || '';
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
let keyMismatch = false;
let importInProgress = false;
let exportInProgress = false;
let activePinVerifications = 0;
const auth = createSessionAuth();
const pinAttemptGuard = createPinAttemptGuard();
const securityAudit = createSecurityAudit({ webhooks: !config.demo });

const isSqliteBusyError = (err) => {
  if (!err) return false;
  const code = typeof err === 'object' && 'code' in err ? err.code : null;
  if (code === 'SQLITE_BUSY' || code === 'SQLITE_BUSY_SNAPSHOT' || code === 'SQLITE_LOCKED') return true;
  const msg = err instanceof Error ? err.message : String(err);
  return msg.includes('SQLITE_BUSY') || msg.includes('SQLITE_LOCKED');
};

const respondSqliteBusy = (res) =>
  res.status(503).json({
    ok: false,
    error: 'SQLITE_BUSY',
    message:
      'Database is busy/locked (SQLITE_BUSY). Please retry in a moment. Recommended: single Mopay process per DB file; avoid NAS/sync storage for the DB.',
  });

const getMetaValue = (key) => db.prepare('SELECT value FROM meta WHERE key=?').get(key);
const setMetaValue = (key, value) =>
  db.prepare('INSERT OR REPLACE INTO meta(key,value) VALUES (?, ?)').run(key, value);

const KEY_MISMATCH_MESSAGE =
  'Your APP_ENC_KEY has been changed! Revert to previous encryption key to keep your data.';
const KEY_MISMATCH_RESPONSE = {
  error: 'ENCRYPTION_KEY_MISMATCH',
  message: `${KEY_MISMATCH_MESSAGE} You can also reset the database to start fresh with the current key.`,
};

const guardKeyMismatch = (res) => {
  if (!keyMismatch) return false;
  res.status(409).json(KEY_MISMATCH_RESPONSE);
  return true;
};
const migrationInfo = runEncryptionMigration(db);
console.log(migrationInfo.migrationRan ? 'Encryption migration executed on startup' : 'Encryption migration not required');
const tagsMigrationInfo = runTagsMigration(db);
console.log(
  tagsMigrationInfo.created
    ? 'Tagging migration executed (entry_tags table ready)'
    : 'Tagging migration not required'
);
const groupsMigrationInfo = runGroupsMigration(db);
console.log(
  groupsMigrationInfo.created
    ? 'Grouping migration completed successfully (entry_groups/group_id ready)'
    : 'Grouping migration not required'
);

const runOrphanCleanup = () => {
  const orphanTagCount = Number(
    db
      .prepare(
        `SELECT COUNT(*) AS cnt
         FROM entry_tags t
         LEFT JOIN entries e ON e.id = t.entry_id
         WHERE e.id IS NULL`
      )
      .get()?.cnt ?? 0
  );
  if (orphanTagCount > 0) {
    db.prepare(
      `DELETE FROM entry_tags
       WHERE entry_id NOT IN (SELECT id FROM entries)`
    ).run();
  }

  const orphanEntryCount = Number(
    db
      .prepare(
        `SELECT COUNT(*) AS cnt
         FROM entries e
         LEFT JOIN years y ON y.id = e.year_id
         WHERE y.id IS NULL`
      )
      .get()?.cnt ?? 0
  );
  if (orphanEntryCount > 0) {
    db.prepare(
      `DELETE FROM entries
       WHERE year_id NOT IN (SELECT id FROM years)`
    ).run();
  }

  const orphanGroupCount = Number(
    db
      .prepare(
        `SELECT COUNT(*) AS cnt
         FROM entry_groups g
         LEFT JOIN years y ON y.id = g.year_id
         WHERE y.id IS NULL`
      )
      .get()?.cnt ?? 0
  );
  if (orphanGroupCount > 0) {
    db.prepare(
      `DELETE FROM entry_groups
       WHERE year_id NOT IN (SELECT id FROM years)`
    ).run();
  }

  const orphanItemCount = Number(
    db
      .prepare(
        `SELECT COUNT(*) AS cnt
         FROM savings_items i
         LEFT JOIN savings_goals g ON g.id = i.goal_id
         WHERE g.id IS NULL`
      )
      .get()?.cnt ?? 0
  );
  if (orphanItemCount > 0) {
    db.prepare(
      `DELETE FROM savings_items
       WHERE goal_id NOT IN (SELECT id FROM savings_goals)`
    ).run();
  }

  console.log(
    'Maintenance: orphan cleanup finished (removed: ' +
      `tags=${orphanTagCount}, ` +
      `entries=${orphanEntryCount}, ` +
      `groups=${orphanGroupCount}, ` +
      `` +
      `items=${orphanItemCount})`
  );
};

runOrphanCleanup();
initializePin(db, APP_PIN);
const fingerprintRow = getMetaValue('enc_key_fingerprint');
if (!fingerprintRow?.value) {
  setMetaValue('enc_key_fingerprint', KEY_FINGERPRINT);
  setMetaValue('enc_key_mismatch', '0');
} else if (fingerprintRow.value !== KEY_FINGERPRINT) {
  keyMismatch = true;
  setMetaValue('enc_key_mismatch', '1');
  console.error(KEY_MISMATCH_MESSAGE);
} else {
  setMetaValue('enc_key_mismatch', '0');
}

if (!keyMismatch) {
  const encryptionState = evaluateEncryptionState(db);
  if (!encryptionState.hasData) {
    console.log('Encryption verification: no monetary data stored yet (ready for encrypted writes)');
  } else if (encryptionState.encrypted) {
    console.log('Encryption verification: monetary columns confirmed encrypted');
  } else {
    const sources = encryptionState.sources.join(', ');
    console.warn(`Encryption verification: detected unencrypted monetary values in: ${sources || 'unknown tables'}`);
    const repairInfo = repairEncryptionState(db);
    if (repairInfo.changed) {
      console.log(
        `Encryption repair applied (entries: ${repairInfo.entriesUpdated}, goals: ${repairInfo.goalsUpdated}, items: ${repairInfo.itemsUpdated}, subscriptions: ${repairInfo.subscriptionsUpdated})`
      );
      const postState = evaluateEncryptionState(db);
      if (postState.encrypted) {
        console.log('Encryption verification after repair: monetary columns confirmed encrypted');
      } else {
        console.warn('Encryption verification after repair still detects issues – manual inspection recommended');
      }
    } else {
      console.warn('Encryption repair ran but no values needed updating – please inspect the database manually');
    }
  }
} else {
  console.warn('Mopay is locked because the encryption key does not match the stored data.');
}

const MONTH_COLUMNS = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
const MONTH_COLUMNS_SQL = MONTH_COLUMNS.map((column) => `"${column}"`).join(', ');
// The schema defaults months to zero, so insert NULL for a blank ledger.
const BLANK_MONTHS_SQL = MONTH_COLUMNS.map(() => 'NULL').join(', ');
const TAG_COLORS = new Set(['none', 'grey', 'green', 'orange', 'red']);
const MONTH_COLUMN_SET = new Set(MONTH_COLUMNS);
const ENTRY_NAME_MAX_LEN = 80;
const ENTRY_COMMENT_MAX_LEN = 240;
const MAX_EXPORT_YEARS = 100;

const clampText = (value, max = 80) =>
  typeof value === 'string' ? value.trim().slice(0, max) : '';

const normalizeEntryName = (value) => {
  if (typeof value !== 'string') return { ok: false, error: 'Invalid name' };
  const trimmed = clampText(value, ENTRY_NAME_MAX_LEN);
  if (!trimmed) return { ok: false, error: 'Invalid name' };
  return { ok: true, value: trimmed };
};

const normalizeEntryComment = (value) => {
  if (value === null) return { ok: true, value: null };
  if (typeof value !== 'string') return { ok: false, error: 'Invalid comment' };
  return { ok: true, value: clampText(value, ENTRY_COMMENT_MAX_LEN) };
};

const normalizeEntrySortIndex = (value) => {
  let parsed = Number.NaN;
  if (typeof value === 'number') parsed = value;
  else if (typeof value === 'string' && value.trim() !== '') parsed = Number(value.trim());
  if (!Number.isInteger(parsed) || parsed < 0) return { ok: false, error: 'Invalid sort_index' };
  return { ok: true, value: parsed };
};

const normalizeEntryMonthValue = (month, value) => {
  if (!MONTH_COLUMN_SET.has(month)) return { ok: false, error: `Invalid month field: ${month}` };
  if (value === null || value === '-' || value === '–') return { ok: true, value: null };

  let parsed = Number.NaN;
  if (typeof value === 'number') {
    parsed = value;
  } else if (typeof value === 'string') {
    const cleaned = value.trim().replace(',', '.');
    if (!cleaned) return { ok: false, error: `Invalid ${month}` };
    parsed = Number(cleaned);
  } else {
    return { ok: false, error: `Invalid ${month}` };
  }

  if (!Number.isFinite(parsed)) return { ok: false, error: `Invalid ${month}` };
  return { ok: true, value: parsed };
};

function respondImportLimit(res, error) {
  const status = {
    IMPORT_LIMIT_EXCEEDED: 413,
    IMPORT_BUSY: 429,
    IMPORT_TIMEOUT: 408,
  }[error?.code];
  if (typeof status !== 'number') return false;
  if (status === 429) res.setHeader('Retry-After', '1');
  const messages = {
    IMPORT_LIMIT_EXCEEDED: 'The file exceeds import limits. Split it into smaller files or remove unused worksheets and media.',
    IMPORT_BUSY: 'Another file is being checked. Please wait and try again.',
    IMPORT_TIMEOUT: 'Import took too long. Try a smaller file.',
  };
  res.status(status).json({ ok: false, error: error.code, message: messages[error.code] });
  return true;
}

const IMPORT_FILE_NAME_MAX = 255;
// The browser-provided name is only a type hint (content is fully checked), so
// any .xlsx name is accepted, e.g. "mopay_import_template (1).xlsx".
const isImportFileName = (name) =>
  typeof name === 'string' && name.length <= IMPORT_FILE_NAME_MAX && /\.xlsx$/i.test(name.trim());

const clearYearData = (yearId) => {
  const entryIds = db.prepare('SELECT id FROM entries WHERE year_id=?').all(yearId).map((row) => row.id);
  if (entryIds.length) {
    db.prepare(`DELETE FROM entry_tags WHERE entry_id IN (${entryIds.map(() => '?').join(',')})`).run(...entryIds);
  }
  db.prepare('DELETE FROM entries WHERE year_id=?').run(yearId);
  db.prepare('DELETE FROM entry_groups WHERE year_id=?').run(yearId);
};

const getYearRow = (yearValue) => {
  const numericYear = Number(yearValue);
  if (!Number.isInteger(numericYear)) return null;
  return db.prepare('SELECT id FROM years WHERE year=?').get(numericYear);
};

app.use(browserSecurity);
morgan.token('mopay-route', (req) => req.route?.path || (req.originalUrl.startsWith('/api/') ? '/api' : '/asset'));
app.use(morgan(':method :mopay-route :status :response-time ms'));

if (CORS_ALLOWED_ORIGINS.length > 0) {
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

const PUBLIC_API_PATHS = new Set(['/pin/verify', '/pin/logout', '/meta', '/encryption/status']);
const LARGE_JSON_API_PATHS = new Set(['/import', '/import/validate']);
const pinJsonParser = express.json({ limit: '2kb', inflate: false });
const standardJsonParser = express.json({ limit: '64kb', inflate: false });
const importJsonParser = express.json({ limit: '10mb', inflate: false });
app.use('/api', (req, res, next) => {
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
  securityAudit.trackPinFailure(ip);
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

app.use('/api/subscriptions', subscriptionsRouter(db, guardKeyMismatch));

// Years
const createYear = db.transaction((year, basedOnYear) => {
  const source = basedOnYear === undefined ? null : getYearRow(basedOnYear);
  if (basedOnYear !== undefined && !source) return 'source-not-found';

  const result = db.prepare('INSERT INTO years(year) VALUES (?) ON CONFLICT(year) DO NOTHING').run(year);
  if (result.changes === 0) return 'duplicate';
  if (!source) return 'created';

  const yearId = result.lastInsertRowid;
  const groupIds = new Map();
  const groups = db.prepare('SELECT id, type, name, sort_index FROM entry_groups WHERE year_id=? ORDER BY id').all(source.id);
  const insertGroup = db.prepare('INSERT INTO entry_groups(type, name, year_id, sort_index) VALUES (?, ?, ?, ?)');
  for (const group of groups) {
    const newGroup = insertGroup.run(group.type, group.name, yearId, group.sort_index);
    groupIds.set(group.id, newGroup.lastInsertRowid);
  }

  const insertEntry = db.prepare(
    `INSERT INTO entries(type, name, year_id, group_id, comment, sort_index, ${MONTH_COLUMNS_SQL})
     VALUES (?, ?, ?, ?, ?, ?, ${BLANK_MONTHS_SQL})`
  );
  const entries = db.prepare('SELECT type, name, group_id, comment, sort_index FROM entries WHERE year_id=? ORDER BY id').all(source.id);
  for (const entry of entries) {
    insertEntry.run(entry.type, entry.name, yearId, groupIds.get(entry.group_id) ?? null, entry.comment, entry.sort_index);
  }
  return 'created';
});

app.get('/api/years', (req,res)=>{
  if (guardKeyMismatch(res)) return;
  const years = db.prepare('SELECT year FROM years ORDER BY year ASC').all().map(r=>r.year);
  res.json({ years });
});
app.get('/api/years/exists', (req,res)=>{
  if (guardKeyMismatch(res)) return;
  const c = db.prepare('SELECT COUNT(1) c FROM years').get().c;
  res.json({ hasAny: c > 0 });
});
app.post('/api/years', (req,res)=>{
  if (guardKeyMismatch(res)) return;
  const { year, basedOnYear } = req.body || {};
  if (!Number.isInteger(year) || String(year).length !== 4) return res.status(400).json({ error: 'Invalid year' });
  if (basedOnYear !== undefined && (!Number.isInteger(basedOnYear) || String(basedOnYear).length !== 4)) {
    return res.status(400).json({ error: 'Invalid source year' });
  }
  try {
    const result = createYear.immediate(year, basedOnYear);
    if (result === 'source-not-found') return res.status(404).json({ error: 'Source year not found' });
    if (result === 'duplicate') return res.status(409).json({ error: 'Year already in database' });
    res.json({ ok: true });
  } catch (e) {
    if (isSqliteBusyError(e)) return respondSqliteBusy(res);
    throw e;
  }
});
app.delete('/api/years', (req,res)=>{
  if (guardKeyMismatch(res)) return;
  const { years } = req.body;
  if (!Array.isArray(years) || years.length===0) return res.status(400).json({ error: 'No years provided' });
  const found = db.prepare(`SELECT id, year FROM years WHERE year IN (${years.map(()=>'?').join(',')})`).all(...years);
  const ids = found.map(x=>x.id);
  if (ids.length) {
    db.prepare(`DELETE FROM entries WHERE year_id IN (${ids.map(()=>'?').join(',')})`).run(...ids);
    db.prepare(`DELETE FROM entry_groups WHERE year_id IN (${ids.map(()=>'?').join(',')})`).run(...ids);

    db.prepare(`DELETE FROM years WHERE id IN (${ids.map(()=>'?').join(',')})`).run(...ids);
  }
  res.json({ ok: true, removedYears: found.map(x=>x.year) });
});

// Entry groups
app.get('/api/entry-groups', (req, res) => {
  if (guardKeyMismatch(res)) return;
  const { type, year } = req.query;
  if (!['income', 'expense'].includes(type)) return res.status(400).json({ error: 'Invalid type' });
  const yr = getYearRow(year);
  if (!yr) {
    if (!Number.isInteger(Number(year))) return res.status(400).json({ error: 'Invalid year' });
    return res.json({ groups: [] });
  }
  const rows = db
    .prepare(
      `SELECT id, name, sort_index AS sortIndex
       FROM entry_groups
       WHERE year_id=? AND type=?
       ORDER BY sort_index, id`
    )
    .all(yr.id, type);
  res.json({ groups: rows });
});

app.post('/api/entry-groups', (req, res) => {
  if (guardKeyMismatch(res)) return;
  const { type, year, name } = req.body || {};
  if (!['income', 'expense'].includes(type)) return res.status(400).json({ error: 'Invalid type' });
  const yr = getYearRow(year);
  if (!yr) return res.status(404).json({ error: 'Year not found' });
  const trimmed = clampText(name ?? '', 40);
  if (!trimmed) return res.status(400).json({ error: 'Invalid name' });
  const mx = db
    .prepare('SELECT COALESCE(MAX(sort_index),0) mx FROM entry_groups WHERE year_id=? AND type=?')
    .get(yr.id, type)?.mx;
  const info = db
    .prepare('INSERT INTO entry_groups(type,name,year_id,sort_index) VALUES (?,?,?,?)')
    .run(type, trimmed, yr.id, Number(mx ?? 0) + 1);
  res.json({ ok: true, id: info.lastInsertRowid });
});

app.patch('/api/entry-groups/order', (req, res) => {
  if (guardKeyMismatch(res)) return;
  const { type, year, orderedIds } = req.body || {};
  if (!['income', 'expense'].includes(type)) return res.status(400).json({ error: 'Invalid type' });
  if (!Array.isArray(orderedIds) || orderedIds.length === 0) {
    return res.status(400).json({ error: 'Invalid orderedIds' });
  }
  const yr = getYearRow(year);
  if (!yr) return res.status(404).json({ error: 'Year not found' });
  const ids = orderedIds.map((v) => Number(v)).filter((v) => Number.isInteger(v));
  if (ids.length !== orderedIds.length) return res.status(400).json({ error: 'Invalid orderedIds' });
  const existing = db
    .prepare('SELECT id FROM entry_groups WHERE year_id=? AND type=? ORDER BY sort_index, id')
    .all(yr.id, type)
    .map((row) => row.id);
  if (existing.length !== ids.length) return res.status(400).json({ error: 'Invalid orderedIds' });
  const existingSet = new Set(existing);
  if (ids.some((id) => !existingSet.has(id))) {
    return res.status(400).json({ error: 'Invalid orderedIds' });
  }
  const tx = db.transaction((order) => {
    const stmt = db.prepare('UPDATE entry_groups SET sort_index=? WHERE id=?');
    order.forEach((id, idx) => stmt.run(idx + 1, id));
  });
  tx(ids);
  res.json({ ok: true });
});

app.patch('/api/entry-groups/:id', (req, res) => {
  if (guardKeyMismatch(res)) return;
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'Invalid id' });
  const { name, sortIndex } = req.body || {};
  const sets = [];
  const vals = [];
  if (name !== undefined) {
    const trimmed = clampText(name ?? '', 40);
    if (!trimmed) return res.status(400).json({ error: 'Invalid name' });
    sets.push('name=?');
    vals.push(trimmed);
  }
  if (sortIndex !== undefined) {
    const idx = Number(sortIndex);
    if (!Number.isFinite(idx)) return res.status(400).json({ error: 'Invalid sortIndex' });
    sets.push('sort_index=?');
    vals.push(Math.max(0, Math.floor(idx)));
  }
  if (!sets.length) return res.status(400).json({ error: 'Nothing to update' });
  vals.push(id);
  const info = db.prepare(`UPDATE entry_groups SET ${sets.join(', ')} WHERE id=?`).run(...vals);
  res.json({ ok: true, updated: info.changes });
});

app.delete('/api/entry-groups', (req, res) => {
  if (guardKeyMismatch(res)) return;
  const { ids } = req.body || {};
  if (!Array.isArray(ids) || ids.length === 0) return res.status(400).json({ error: 'No ids' });
  const normalizedIds = ids.map((v) => Number(v)).filter((v) => Number.isInteger(v));
  if (normalizedIds.length === 0) return res.status(400).json({ error: 'No ids' });

  const tx = db.transaction((list) => {
    db.prepare(`UPDATE entries SET group_id=NULL WHERE group_id IN (${list.map(() => '?').join(',')})`).run(...list);
    db.prepare(`DELETE FROM entry_groups WHERE id IN (${list.map(() => '?').join(',')})`).run(...list);
  });
  tx(normalizedIds);
  res.json({ ok: true });
});

// Entries
app.get('/api/entries', (req,res)=>{
  if (guardKeyMismatch(res)) return;
  const { type, year } = req.query;
  if (!['income','expense'].includes(type)) return res.status(400).json({ error: 'Invalid type' });
  const y = Number(year);
  if (!Number.isInteger(y)) return res.status(400).json({ error: 'Invalid year' });
  const yr = db.prepare('SELECT id FROM years WHERE year=?').get(y);
  if (!yr) return res.json({ entries: [] });
  const rows = db.prepare(
    `SELECT e.id, e.name, e.comment, e.group_id AS groupId, e.sort_index,
            e.Jan, e.Feb, e.Mar, e.Apr, e.May, e.Jun, e.Jul, e.Aug, e.Sep, e.Oct, e.Nov, e."Dec" as Decm
     FROM entries e
     LEFT JOIN entry_groups g ON g.id = e.group_id
     WHERE e.type=? AND e.year_id=?
     ORDER BY (e.group_id IS NULL) ASC, g.sort_index ASC, g.id ASC, e.sort_index ASC, e.id ASC`
  ).all(type, yr.id);
  const toNumberOrNull = (value) => (value === null || value === undefined ? null : decryptToNumber(value));
  const decrypted = rows.map((row)=>({
    ...row,
    Jan: toNumberOrNull(row.Jan),
    Feb: toNumberOrNull(row.Feb),
    Mar: toNumberOrNull(row.Mar),
    Apr: toNumberOrNull(row.Apr),
    May: toNumberOrNull(row.May),
    Jun: toNumberOrNull(row.Jun),
    Jul: toNumberOrNull(row.Jul),
    Aug: toNumberOrNull(row.Aug),
    Sep: toNumberOrNull(row.Sep),
    Oct: toNumberOrNull(row.Oct),
    Nov: toNumberOrNull(row.Nov),
    Decm: toNumberOrNull(row.Decm),
  }));
  res.json({ entries: decrypted });
});
app.post('/api/entries', (req,res)=>{
  if (guardKeyMismatch(res)) return;
  const { type, year, name, groupId } = req.body;
  if (!['income','expense'].includes(type)) return res.status(400).json({ error: 'Invalid payload' });
  const normalizedNameResult = normalizeEntryName(name);
  if (!normalizedNameResult.ok) return res.status(400).json({ error: normalizedNameResult.error });
  const yr = db.prepare('SELECT id FROM years WHERE year=?').get(year);
  if (!yr) return res.status(404).json({ error: 'Year not found' });
  const normalizedGroupId = groupId === null || groupId === undefined ? null : Number(groupId);
  if (normalizedGroupId !== null && !Number.isInteger(normalizedGroupId)) {
    return res.status(400).json({ error: 'Invalid groupId' });
  }
  if (normalizedGroupId !== null) {
    const group = db
      .prepare('SELECT id FROM entry_groups WHERE id=? AND year_id=? AND type=?')
      .get(normalizedGroupId, yr.id, type);
    if (!group) return res.status(404).json({ error: 'Group not found' });
  }
  const mxRow =
    normalizedGroupId === null
      ? db
          .prepare('SELECT COALESCE(MAX(sort_index),0) mx FROM entries WHERE year_id=? AND type=? AND group_id IS NULL')
          .get(yr.id, type)
      : db
          .prepare('SELECT COALESCE(MAX(sort_index),0) mx FROM entries WHERE year_id=? AND type=? AND group_id=?')
          .get(yr.id, type, normalizedGroupId);
  const mx = mxRow?.mx ?? 0;
  const stmt = db.prepare(
    `INSERT INTO entries(type, name, year_id, group_id, sort_index, ${MONTH_COLUMNS_SQL})
     VALUES (?, ?, ?, ?, ?, ${BLANK_MONTHS_SQL})`
  );
  const info = stmt.run(type, normalizedNameResult.value, yr.id, normalizedGroupId, Number(mx) + 1);
  res.json({ ok: true, id: info.lastInsertRowid });
});

const normalizeMonth = (month) => {
  if (typeof month !== 'string') return null;
  const match = MONTH_COLUMNS.find((m) => m.toLowerCase() === month.toLowerCase());
  return match ?? null;
};

app.get('/api/tags', (req,res)=>{
  if (guardKeyMismatch(res)) return;
  const y = Number(req.query.year);
  if (!Number.isInteger(y)) return res.status(400).json({ error: 'Invalid year' });
  const rows = db.prepare(
    `SELECT t.id, t.entry_id as entryId, t.month, t.color, t.text
     FROM entry_tags t
     JOIN entries e ON e.id = t.entry_id
     JOIN years y ON y.id = e.year_id
     WHERE y.year=?`
  ).all(y);
  res.json({ tags: rows });
});

app.post('/api/tags', (req,res)=>{
  if (guardKeyMismatch(res)) return;
  const { entryId, month, color, text } = req.body || {};
  if (!Number.isInteger(entryId)) return res.status(400).json({ error: 'Invalid entryId' });
  const normalizedMonth = normalizeMonth(month);
  if (!normalizedMonth) return res.status(400).json({ error: 'Invalid month' });
  if (typeof color !== 'string' || !TAG_COLORS.has(color)) return res.status(400).json({ error: 'Invalid color' });
  const entry = db.prepare('SELECT id FROM entries WHERE id=?').get(entryId);
  if (!entry) return res.status(404).json({ error: 'Entry not found' });
  const tagText = clampText(text ?? '', 200);
  db.prepare(
    `INSERT INTO entry_tags(entry_id, month, color, text, created_at, updated_at)
     VALUES (@entryId, @month, @color, @text, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
     ON CONFLICT(entry_id, month)
     DO UPDATE SET color=excluded.color, text=excluded.text, updated_at=CURRENT_TIMESTAMP`
  ).run({ entryId, month: normalizedMonth, color, text: tagText });
  res.json({ ok: true });
});

app.delete('/api/tags', (req,res)=>{
  if (guardKeyMismatch(res)) return;
  const entryId = Number(req.query.entryId);
  const normalizedMonth = normalizeMonth(req.query.month);
  if (!Number.isInteger(entryId)) return res.status(400).json({ error: 'Invalid entryId' });
  if (!normalizedMonth) return res.status(400).json({ error: 'Invalid month' });
  db.prepare('DELETE FROM entry_tags WHERE entry_id=? AND month=?').run(entryId, normalizedMonth);
  res.json({ ok: true });
});

function normalizeEntrySortIndexes(yearId, type, groupId) {
  const ids =
    groupId === null || groupId === undefined
      ? db
          .prepare(
            'SELECT id FROM entries WHERE year_id=? AND type=? AND group_id IS NULL ORDER BY sort_index, id'
          )
          .all(yearId, type)
          .map((row) => row.id)
      : db
          .prepare(
            'SELECT id FROM entries WHERE year_id=? AND type=? AND group_id=? ORDER BY sort_index, id'
          )
          .all(yearId, type, groupId)
          .map((row) => row.id);
  const stmt = db.prepare('UPDATE entries SET sort_index=? WHERE id=?');
  let i = 1;
  for (const id of ids) {
    stmt.run(i++, id);
  }
}

app.patch('/api/entries/:id', (req,res)=>{
  if (guardKeyMismatch(res)) return;
  const { id } = req.params;
  const payload = req.body || {};
  const entryId = Number(id);
  if (!Number.isInteger(entryId)) return res.status(400).json({ error: 'Invalid id' });

  let groupChange = null;
  const patchGroup = ('groupId' in payload) || ('group_id' in payload);
  if (patchGroup) {
    const newGroupRaw = 'groupId' in payload ? payload.groupId : payload.group_id;
    const newGroupId = newGroupRaw === null || newGroupRaw === undefined ? null : Number(newGroupRaw);
    if (newGroupId !== null && !Number.isInteger(newGroupId)) {
      return res.status(400).json({ error: 'Invalid groupId' });
    }

    const entry = db
      .prepare('SELECT id, year_id AS yearId, type, group_id AS groupId FROM entries WHERE id=?')
      .get(entryId);
    if (!entry) return res.status(404).json({ error: 'Entry not found' });

    if (newGroupId !== null) {
      const group = db
        .prepare('SELECT id FROM entry_groups WHERE id=? AND year_id=? AND type=?')
        .get(newGroupId, entry.yearId, entry.type);
      if (!group) return res.status(404).json({ error: 'Group not found' });
    }

    if ((entry.groupId ?? null) !== newGroupId) {
      groupChange = { entry, newGroupId };
    }
  }

  const fields = ['name','comment','sort_index','Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  const sets = [], vals = [];
  for (const f of fields) if (f in payload) {
    const col = (f==='Dec') ? '"Dec"' : f;
    let normalized;
    if (f === 'name') {
      normalized = normalizeEntryName(payload[f]);
      if (!normalized.ok) return res.status(400).json({ error: normalized.error });
      sets.push(`${col}=?`);
      vals.push(normalized.value);
      continue;
    }
    if (f === 'comment') {
      normalized = normalizeEntryComment(payload[f]);
      if (!normalized.ok) return res.status(400).json({ error: normalized.error });
      sets.push(`${col}=?`);
      vals.push(normalized.value);
      continue;
    }
    if (f === 'sort_index') {
      normalized = normalizeEntrySortIndex(payload[f]);
      if (!normalized.ok) return res.status(400).json({ error: normalized.error });
      sets.push(`${col}=?`);
      vals.push(normalized.value);
      continue;
    }
    normalized = normalizeEntryMonthValue(f, payload[f]);
    if (!normalized.ok) return res.status(400).json({ error: normalized.error });
    sets.push(`${col}=?`);
    vals.push(encryptNumber(normalized.value));
  }
  if (!sets.length && !groupChange) {
    return res.status(400).json({ error: 'Nothing to update' });
  }

  // All validation must finish before any grouping, ordering or field writes.
  const updateEntry = db.transaction(() => {
    if (groupChange) {
      const { entry, newGroupId } = groupChange;
      const maxRow = newGroupId === null
        ? db.prepare('SELECT COALESCE(MAX(sort_index),0) mx FROM entries WHERE year_id=? AND type=? AND group_id IS NULL')
            .get(entry.yearId, entry.type)
        : db.prepare('SELECT COALESCE(MAX(sort_index),0) mx FROM entries WHERE year_id=? AND type=? AND group_id=?')
            .get(entry.yearId, entry.type, newGroupId);
      const nextIndex = Number(maxRow?.mx ?? 0) + 1;
      db.prepare('UPDATE entries SET group_id=?, sort_index=? WHERE id=?').run(newGroupId, nextIndex, entryId);
      normalizeEntrySortIndexes(entry.yearId, entry.type, entry.groupId ?? null);
      normalizeEntrySortIndexes(entry.yearId, entry.type, newGroupId);
    }
    if (!sets.length) return 1;
    const info = db.prepare(`UPDATE entries SET ${sets.join(', ')} WHERE id=?`).run(...vals, entryId);
    return info.changes;
  });
  res.json({ ok: true, updated: updateEntry() });
});
app.delete('/api/entries', (req,res)=>{
  if (guardKeyMismatch(res)) return;
  const { ids } = req.body;
  if (!Array.isArray(ids) || ids.length===0) return res.status(400).json({ error: 'No ids' });
  const info = db.prepare(`DELETE FROM entries WHERE id IN (${ids.map(()=>'?').join(',')})`).run(...ids);
  res.json({ ok: true, removed: info.changes });
});
app.post('/api/entries/reorder', (req,res)=>{
  if (guardKeyMismatch(res)) return;
  const { orderedIds } = req.body;
  if (!Array.isArray(orderedIds)) return res.status(400).json({ error: 'orderedIds required' });
  const stmt = db.prepare('UPDATE entries SET sort_index=? WHERE id=?');
  let i = 1;
  const tx = db.transaction(list => { for (const id of list) stmt.run(i++, id); });
  tx(orderedIds);
  res.json({ ok: true });
});

// Savings
app.get('/api/savings', (req,res)=>{
  if (guardKeyMismatch(res)) return;
  const goals = db.prepare(
    'SELECT id, name, target_value AS targetValue, sort_index FROM savings_goals ORDER BY sort_index, id'
  ).all();
  const items = db.prepare(
    'SELECT id, goal_id AS goalId, name, value, sort_index FROM savings_items ORDER BY sort_index, id'
  ).all();
  const grouped = new Map();
  for (const item of items) {
    if (!grouped.has(item.goalId)) grouped.set(item.goalId, []);
    grouped.get(item.goalId).push({
      id: item.id,
      goalId: item.goalId,
      name: item.name ?? '',
      value: item.value,
      sortIndex: item.sort_index ?? item.sortIndex ?? 0,
    });
  }
  const response = goals.map((goal) => ({
    id: goal.id,
    name: goal.name,
    targetValue: goal.targetValue == null ? null : decryptToNumber(goal.targetValue),
    sortIndex: goal.sort_index ?? goal.sortIndex ?? 0,
    items: (grouped.get(goal.id) ?? []).map(item => ({
      ...item,
      value: decryptToNumber(item.value),
    })),
  }));
  res.json({ goals: response });
});

app.post('/api/savings', (req,res)=>{
  if (guardKeyMismatch(res)) return;
  const { name, targetValue } = req.body || {};
  const trimmedName = clampText(name, 80);
  if (!trimmedName) return res.status(400).json({ error: 'Goal name required' });
  let target = null;
  if (targetValue !== undefined && targetValue !== null && targetValue !== '') {
    const n = Number(targetValue);
    if (!Number.isFinite(n)) return res.status(400).json({ error: 'Invalid target value' });
    target = encryptNumber(n);
  }
  const info = db.prepare(
    `INSERT INTO savings_goals(name, target_value, sort_index)
     SELECT ?, ?, COALESCE(MAX(sort_index), 0) + 1 FROM savings_goals`
  ).run(trimmedName, target);
  res.json({ ok: true, id: info.lastInsertRowid });
});

app.patch('/api/savings/:goalId', (req,res)=>{
  if (guardKeyMismatch(res)) return;
  const { goalId } = req.params;
  const payload = req.body || {};
  const sets = [];
  const vals = [];
  if (typeof payload.name === 'string') {
    const trimmed = clampText(payload.name, 80);
    if (!trimmed) return res.status(400).json({ error: 'Goal name required' });
    sets.push('name=?');
    vals.push(trimmed);
  }
  if ('targetValue' in payload) {
    if (payload.targetValue === null || payload.targetValue === '') {
      sets.push('target_value=?');
      vals.push(null);
    } else {
      const num = Number(payload.targetValue);
      if (!Number.isFinite(num)) return res.status(400).json({ error: 'Invalid target value' });
      sets.push('target_value=?');
      vals.push(encryptNumber(num));
    }
  }
  if (!sets.length) return res.status(400).json({ error: 'Nothing to update' });
  vals.push(goalId);
  const info = db.prepare(`UPDATE savings_goals SET ${sets.join(', ')} WHERE id=?`).run(...vals);
  res.json({ ok: true, updated: info.changes });
});

app.delete('/api/savings/:goalId', (req,res)=>{
  if (guardKeyMismatch(res)) return;
  const { goalId } = req.params;
  const info = db.prepare('DELETE FROM savings_goals WHERE id=?').run(goalId);
  res.json({ ok: true, removed: info.changes });
});

app.post('/api/savings/:goalId/items', (req,res)=>{
  if (guardKeyMismatch(res)) return;
  const { goalId } = req.params;
  const goal = db.prepare('SELECT id FROM savings_goals WHERE id=?').get(goalId);
  if (!goal) return res.status(404).json({ error: 'Goal not found' });
  const { name = '', value = 0 } = req.body || {};
  const trimmedName = clampText(name, 80);
  const numericValue = Number(value);
  if (!Number.isFinite(numericValue)) return res.status(400).json({ error: 'Invalid value' });
  const mx = db.prepare('SELECT COALESCE(MAX(sort_index),0) AS mx FROM savings_items WHERE goal_id=?').get(goalId)
    .mx;
  const info = db
    .prepare('INSERT INTO savings_items(goal_id, name, value, sort_index) VALUES (?,?,?,?)')
    .run(goalId, trimmedName || null, encryptNumber(numericValue), Number(mx ?? 0) + 1);
  res.json({ ok: true, id: info.lastInsertRowid });
});

app.patch('/api/savings/items/:itemId', (req,res)=>{
  if (guardKeyMismatch(res)) return;
  const { itemId } = req.params;
  const payload = req.body || {};
  const sets = [];
  const vals = [];
  if ('name' in payload) {
    const trimmed = clampText(payload.name, 80);
    sets.push('name=?');
    vals.push(trimmed || null);
  }
  if ('value' in payload) {
    const num = Number(payload.value);
    if (!Number.isFinite(num)) return res.status(400).json({ error: 'Invalid value' });
    sets.push('value=?');
    vals.push(encryptNumber(num));
  }
  if (!sets.length) return res.status(400).json({ error: 'Nothing to update' });
  vals.push(itemId);
  const info = db.prepare(`UPDATE savings_items SET ${sets.join(', ')} WHERE id=?`).run(...vals);
  res.json({ ok: true, updated: info.changes });
});

app.delete('/api/savings/items/:itemId', (req,res)=>{
  if (guardKeyMismatch(res)) return;
  const { itemId } = req.params;
  const info = db.prepare('DELETE FROM savings_items WHERE id=?').run(itemId);
  res.json({ ok: true, removed: info.changes });
});

// Export
app.post('/api/export', async (req,res,next)=>{
  if (guardKeyMismatch(res)) return;
  const { years, savings = true, subscriptions = true } = req.body || {};
  if (!Array.isArray(years) || typeof savings !== 'boolean' || typeof subscriptions !== 'boolean') {
    return res.status(400).json({ error: 'Invalid export selection' });
  }
  if (!years.length && !savings && !subscriptions) return res.status(400).json({ error: 'No data selected' });
  if (years.length > MAX_EXPORT_YEARS) return res.status(400).json({ error: `Too many years (maximum ${MAX_EXPORT_YEARS})` });
  if (years.some((year) => !Number.isInteger(year) || year < 1000 || year > 9999)) {
    return res.status(400).json({ error: 'Invalid years' });
  }
  if (exportInProgress) {
    res.setHeader('Retry-After', '1');
    return res.status(429).json({ error: 'EXPORT_BUSY', message: 'Another export is running. Please retry.' });
  }
  exportInProgress = true;
  try {
    const wb = await exportYearsToWorkbook([...new Set(years)], { savings, subscriptions });
    if (!wb.worksheets.length) return res.status(404).json({ error: 'No selected years found' });
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename="mopay_export.xlsx"');
    await wb.xlsx.write(res);
    res.end();
  } catch (err) {
    if (err?.code === 'EXPORT_LIMIT_EXCEEDED') {
      return res.status(413).json({
        error: err.code,
        message: 'This export selection is too large. Export fewer years or collections at a time, or use a SQLite backup for a full copy.',
      });
    }
    if (!res.headersSent && isSqliteBusyError(err)) return respondSqliteBusy(res);
    return next(err);
  } finally {
    exportInProgress = false;
  }
});

app.get('/api/import/template', async (_req,res,next)=>{
  if (guardKeyMismatch(res)) return;
  try {
    const wb = await exportImportTemplateWorkbook();
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename="mopay_import_template.xlsx"');
    await wb.xlsx.write(res);
    res.end();
  } catch (err) {
    if (!res.headersSent && isSqliteBusyError(err)) return respondSqliteBusy(res);
    return next(err);
  }
});

const importCollectionNames = ['savings', 'subscriptions'];
const countGlobalData = () => ({
  savings: db.prepare('SELECT COUNT(*) AS count FROM savings_goals').get().count,
  subscriptions: db.prepare('SELECT COUNT(*) AS count FROM subscriptions').get().count,
});
const importRevision = createImportRevision(db);

const previewImport = db.transaction((parsed, digest) => {
  const existingGlobals = countGlobalData();
  const replacementRevisions = {};
  const years = parsed.years.map(({ year, counts }) => {
    const exists = Boolean(getYearRow(year));
    if (exists) replacementRevisions[year] = importRevision(digest, year);
    return { year, exists, ...counts };
  });
  for (const key of importCollectionNames) {
    if (existingGlobals[key] && parsed.globals[key].length) {
      replacementRevisions[key] = importRevision(digest, key);
    }
  }
  return {
    ok: true,
    years,
    collections: {
      savings: {
        existing: existingGlobals.savings,
        count: parsed.globals.savings.length,
        items: parsed.globals.savings.reduce((total, goal) => total + goal.items.length, 0),
      },
      subscriptions: {
        existing: existingGlobals.subscriptions,
        count: parsed.globals.subscriptions.length,
        limit: MAX_SUBSCRIPTIONS,
      },
    },
    replacementRevisions,
    warnings: parsed.warnings,
  };
});

function validReplacementRevisions(revisions) {
  if (!revisions || typeof revisions !== 'object' || Array.isArray(revisions)) return false;
  const entries = Object.entries(revisions);
  return entries.length <= IMPORT_LIMITS.sheets + importCollectionNames.length && entries.every(([key, value]) =>
    (/^(?:0|[1-9]\d{0,3})$/.test(key) || importCollectionNames.includes(key)) &&
    typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
  );
}

app.post('/api/import/validate', async (req,res)=>{
  if (guardKeyMismatch(res)) return;
  const { name, data } = req.body || {};
  if (!isImportFileName(name)) {
    return res.status(400).json({ ok: false, error: 'INVALID_NAME', message: 'Select an .xlsx file based on the Mopay import template.' });
  }
  if (!data || typeof data !== 'string') {
    return res.status(400).json({ ok: false, error: 'MISSING_DATA' });
  }

  try {
    const parsed = parseImportTemplate(await loadImportWorkbook(data));
    if (!parsed.ok) return res.status(400).json(templateErrorBody(parsed));
    res.json(previewImport(parsed, workbookDigest(data)));
  } catch (err) {
    if (respondImportLimit(res, err)) return;
    if (isSqliteBusyError(err)) return respondSqliteBusy(res);
    console.error('Import template validation failed', err);
    res.status(400).json({ ok: false, error: 'INVALID_FILE', message: 'The file could not be read as an XLSX workbook. Save it again as .xlsx and retry.' });
  }
});

app.post('/api/import', async (req,res)=>{
  if (guardKeyMismatch(res)) return;
  if (importInProgress) {
    return res.status(423).json({
      ok: false,
      error: 'IMPORT_IN_PROGRESS',
      message: 'Another import is currently running. Please wait and try again.',
    });
  }
  const { name, data, overwriteYears, importYears, collections, replacementRevisions = {} } = req.body || {};
  if (!isImportFileName(name)) {
    return res.status(400).json({ ok: false, error: 'INVALID_NAME', message: 'Select an .xlsx file based on the Mopay import template.' });
  }
  if (!data || typeof data !== 'string') {
    return res.status(400).json({ ok: false, error: 'MISSING_DATA' });
  }
  if (collections !== undefined && (!collections || typeof collections !== 'object' ||
      Array.isArray(collections) || Object.entries(collections).some(([key, mode]) =>
        !importCollectionNames.includes(key) || !['skip', 'add', 'append', 'replace'].includes(mode)))) {
    return res.status(400).json({ ok: false, error: 'INVALID_COLLECTION_SELECTION', message: 'Choose a valid import action.' });
  }
  if (!validReplacementRevisions(replacementRevisions)) {
    return res.status(400).json({ ok: false, error: 'INVALID_REPLACEMENT_REVISIONS', message: 'Check the workbook again before replacing data.' });
  }
  const overwriteSet = new Set(
    Array.isArray(overwriteYears)
      ? overwriteYears.map((year) => Number(year)).filter((year) => Number.isInteger(year))
      : []
  );
  const importYearSet = new Set(
    Array.isArray(importYears)
      ? importYears.map((year) => Number(year)).filter((year) => Number.isInteger(year))
      : []
  );

  try {
    importInProgress = true;
    const parsed = parseImportTemplate(await loadImportWorkbook(data));
    if (!parsed.ok) return res.status(400).json(templateErrorBody(parsed));
    const allSheets = parsed.years;
    const workbookYears = allSheets.map(({ year }) => year);
    const explicitYears = importYearSet.size > 0 || collections !== undefined;
    const sheets = explicitYears ? allSheets.filter(({ year }) => importYearSet.has(year)) : allSheets;

    const importTx = db.transaction(() => {
      const existing = workbookYears.length
        ? db.prepare(`SELECT year FROM years WHERE year IN (${workbookYears.map(() => '?').join(',')})`).all(...workbookYears)
        : [];
      const existingSet = new Set(existing.map(({ year }) => year));
      const missingOverwrite = explicitYears
        ? sheets.filter(({ year }) => existingSet.has(year) && !overwriteSet.has(year)).map(({ year }) => year)
        : [];
      if (missingOverwrite.length) return { error: 'OVERWRITE_REQUIRED', years: missingOverwrite };

      const counts = countGlobalData();
      const modes = Object.fromEntries(importCollectionNames.map(key => [
        key, collections?.[key] ?? (collections === undefined && !counts[key] ? 'add' : 'skip'),
      ]));
      const replacements = [
        ...sheets.map(({ year }) => year).filter(year => overwriteSet.has(year)),
        ...importCollectionNames.filter(key => modes[key] === 'replace' && parsed.globals[key].length),
      ];
      if (replacements.length) {
        const digest = workbookDigest(data);
        if (replacements.some(key => !replacementRevisions[key] ||
            replacementRevisions[key] !== importRevision(digest, key))) {
          return {
            error: 'IMPORT_PREVIEW_STALE',
            message: 'The import preview is out of date. Review the current data and confirm replacement again.',
          };
        }
      }
      // Older clients use add only for an empty collection. Append is an explicit choice.
      const conflicts = importCollectionNames.filter(key =>
        modes[key] === 'add' && counts[key] && parsed.globals[key].length
      );
      if (conflicts.length) {
        return {
          error: 'COLLECTION_OVERWRITE_REQUIRED',
          existing: Object.fromEntries(conflicts.map(key => [key, counts[key]])),
          message: 'The database now has data in a selected collection. Review the import and confirm replacement if needed.',
        };
      }

      const incomingSubscriptions = parsed.globals.subscriptions.length;
      if (modes.subscriptions === 'append' && counts.subscriptions + incomingSubscriptions > MAX_SUBSCRIPTIONS && incomingSubscriptions > 0) {
        return {
          error: 'SUBSCRIPTION_LIMIT',
          existing: counts.subscriptions,
          limit: MAX_SUBSCRIPTIONS,
          message: `Adding ${incomingSubscriptions} subscriptions would exceed the limit of ${MAX_SUBSCRIPTIONS}, including archived subscriptions.`,
        };
      }

      const results = {
        imported: [],
        skipped: explicitYears ? workbookYears.filter(year => existingSet.has(year) && !importYearSet.has(year)) : [],
        overwritten: [],
        collections: {},
      };

      for (const { year, incomes, expenses, exported } of sheets) {
        const exists = existingSet.has(year);
        const shouldOverwrite = overwriteSet.has(year);
        if (exists && !shouldOverwrite) {
          results.skipped.push(year);
          continue;
        }

        let yearRow = getYearRow(year);
        if (exists && yearRow && shouldOverwrite) {
          clearYearData(yearRow.id);
          results.overwritten.push(year);
        }
        if (!yearRow) {
          db.prepare('INSERT INTO years(year) VALUES (?)').run(year);
          yearRow = getYearRow(year);
        }
        if (!yearRow) throw new Error('YEAR_CREATE_FAILED');

        const monthPlaceholders = MONTH_COLUMNS.map(() => '?').join(', ');
        const insertEntry = db.prepare(
          `INSERT INTO entries(type,name,year_id,group_id,comment,${MONTH_COLUMNS_SQL},sort_index)
           VALUES (?,?,?,?, ?, ${monthPlaceholders}, ?)`
        );
        const insertTag = db.prepare(
          `INSERT INTO entry_tags(entry_id, month, color, text, created_at, updated_at)
           VALUES (@entryId, @month, @color, @text, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
           ON CONFLICT(entry_id, month)
           DO UPDATE SET color=excluded.color, text=excluded.text, updated_at=CURRENT_TIMESTAMP`
        );
        const insertGroup = db.prepare(
          'INSERT INTO entry_groups(type,name,year_id,sort_index) VALUES (?,?,?,?)'
        );

        const importEntriesForType = (items, entryType) => {
          const groupIdByName = new Map();
          let groupSort = 0;
          const entrySortByGroup = new Map(); // key: groupId (number) or null
          let currentGroupId = null;

          const ensureGroupId = (groupName) => {
            // The template parser already maps "Ungrouped" and empty names to null.
            const normalized = clampText(groupName ?? '', 40);
            if (!normalized) return null;
            if (!exported && groupIdByName.has(normalized)) return groupIdByName.get(normalized);
            groupSort += 1;
            const info = insertGroup.run(entryType, normalized, yearRow.id, groupSort);
            const id = info.lastInsertRowid;
            groupIdByName.set(normalized, id);
            return id;
          };

          for (const item of items) {
            if (item.kind === 'group') {
              currentGroupId = ensureGroupId(item.name);
              continue;
            }
            if (item.kind !== 'entry') continue;
            const months = item.months.map((value) => encryptNumber(value));
            const sortKey = currentGroupId ?? null;
            const nextSort = (entrySortByGroup.get(sortKey) ?? 0) + 1;
            entrySortByGroup.set(sortKey, nextSort);
            const info = insertEntry.run(
              entryType,
              item.name,
              yearRow.id,
              currentGroupId,
              item.comment || null,
              ...months,
              nextSort
            );
            const entryId = info.lastInsertRowid;
            if (item.tags) {
              for (const [month, tag] of Object.entries(item.tags)) {
                const color = TAG_COLORS.has(tag.color) ? tag.color : 'none';
                const tagText = clampText(tag.text ?? '', 200);
                if (color === 'none' && !tagText) continue;
                insertTag.run({ entryId, month, color, text: tagText });
              }
            }
          }
        };

        importEntriesForType(incomes, 'income');
        importEntriesForType(expenses, 'expense');

        results.imported.push(year);
      }

      if (modes.savings !== 'skip' && parsed.globals.savings.length) {
        if (modes.savings === 'replace') db.prepare('DELETE FROM savings_goals').run();
        const firstGoalIndex = modes.savings === 'append' && counts.savings > 0
          ? db.prepare('SELECT COALESCE(MAX(sort_index), 0) + 1 AS next FROM savings_goals').get().next
          : 0;
        const insertGoal = db.prepare('INSERT INTO savings_goals(name, target_value, sort_index) VALUES (?,?,?)');
        const insertItem = db.prepare('INSERT INTO savings_items(goal_id, name, value, sort_index) VALUES (?,?,?,?)');
        parsed.globals.savings.forEach((goal, goalIndex) => {
          const goalId = insertGoal.run(goal.name, encryptNumber(goal.targetValue), firstGoalIndex + goalIndex).lastInsertRowid;
          goal.items.forEach((item, itemIndex) => {
            insertItem.run(goalId, item.name || null, encryptNumber(item.value), itemIndex);
          });
        });
        results.collections.savings = parsed.globals.savings.length;
      }

      if (modes.subscriptions !== 'skip' && parsed.globals.subscriptions.length) {
        if (modes.subscriptions === 'replace') db.prepare('DELETE FROM subscriptions').run();
        const insertSubscription = prepareSubscriptionInsert(db);
        parsed.globals.subscriptions.forEach(insertSubscription);
        results.collections.subscriptions = parsed.globals.subscriptions.length;
      }

      return results;
    });

    const results = importTx.immediate();
    if (results.error) {
      return res.status(results.error === 'OVERWRITE_REQUIRED' ? 400 : 409).json({ ok: false, ...results });
    }
    res.json({ ok: true, ...results });
  } catch (err) {
    if (respondImportLimit(res, err)) return;
    if (isSqliteBusyError(err)) return respondSqliteBusy(res);
    console.error('Import failed', err);
    res.status(400).json({ ok: false, error: 'IMPORT_FAILED' });
  } finally {
    importInProgress = false;
  }
});

// Encryption status for migration notice
app.get('/api/encryption/status', (_req,res)=>{
  const migrated = db.prepare("SELECT value FROM meta WHERE key='enc_migrated'").get();
  const notice = db.prepare("SELECT value FROM meta WHERE key='enc_notice_pending'").get();
  res.json({
    encryptionEnabled: true,
    migrationRan: migrated?.value === '1',
    showNotice: notice?.value === '1',
    keyMismatch,
  });
});

app.post('/api/encryption/notice-ack', (_req,res)=>{
  db.prepare("INSERT OR REPLACE INTO meta(key,value) VALUES('enc_notice_pending','0')").run();
  res.json({ ok: true });
});

app.post('/api/encryption/reset', (req,res)=>{
  if (!keyMismatch) return res.status(400).json({ error: 'Reset not available', message: 'Encryption key mismatch not detected.' });
  const { confirm } = req.body || {};
  if (confirm !== true) {
    return res.status(400).json({ error: 'ConfirmationRequired', message: 'Reset confirmation flag is required.' });
  }
  if (Date.now() - req.authSession.createdAt > 5 * 60_000) {
    return res.status(403).json({ error: 'REAUTH_REQUIRED', message: 'Enter the PIN again to reset the database.' });
  }
  const resetTx = db.transaction(() => {
    db.prepare('DELETE FROM subscriptions').run();
    db.prepare('DELETE FROM entries').run();
    db.prepare('DELETE FROM savings_items').run();
    db.prepare('DELETE FROM savings_goals').run();
    db.prepare('DELETE FROM years').run();
    setMetaValue('enc_migrated', '1');
    setMetaValue('enc_notice_pending', '0');
    setMetaValue('enc_key_mismatch', '0');
    setMetaValue('enc_key_fingerprint', KEY_FINGERPRINT);
  });
  resetTx();
  keyMismatch = false;
  auth.revokeAllSessions();
  console.warn('All Mopay data has been deleted after encryption key reset confirmation.');
  res.json({ ok: true });
});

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

app.listen(PORT, ()=> {
  try {
    completeStartup(config, demoState);
    if (config.demo) console.log('Demo mode — sample data, read only. Public demo PIN: 1234');
    console.log('Mopay app listening on :' + PORT);
  } catch (error) {
    console.error('Startup state could not be saved:', error.message);
    process.exit(1);
  }
});
