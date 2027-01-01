import Database from 'better-sqlite3';
import fs from 'node:fs';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { config } from './runtimeConfig.js';

export const normalizeLogin = value => {
  const login = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return /^[a-z0-9][a-z0-9_.-]{2,63}$/.test(login) ? login : null;
};

export const digestToken = value => createHash('sha256').update(value).digest('hex');
const newActivationCode = () => randomBytes(24).toString('base64url');
const activationLifetime = 24 * 60 * 60 * 1000;

export function inspectLegacy() {
  const stat = fs.lstatSync(config.normalFile, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile() || stat.nlink !== 1) throw new Error('Invalid legacy database file.');
  const db = new Database(config.normalFile, { readonly: true, fileMustExist: true });
  try {
    const hasTable = name => db.prepare("SELECT 1 FROM sqlite_schema WHERE name = ? AND type = 'table'").get(name);
    const meta = hasTable('meta') && db.prepare('SELECT value FROM meta WHERE key = ?');
    if (meta && meta.get('demo_owner')) throw new Error('DB_FILE points to a demo database; select the normal database.');
    return { ledger: Boolean(hasTable('years')), fingerprint: meta && meta.get('enc_key_fingerprint')?.value };
  } finally {
    db.close();
  }
}

export function openAccounts() {
  if (config.demo) throw new Error('Accounts are disabled in demo mode.');
  const stat = fs.lstatSync(config.normalFile, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error('Invalid database file.');
  const db = new Database(config.normalFile);
  db.pragma('journal_mode = WAL');
  db.pragma('secure_delete = ON');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  db.exec(`
    CREATE TABLE IF NOT EXISTS accounts (
      id TEXT PRIMARY KEY NOT NULL,
      login TEXT NOT NULL UNIQUE,
      role TEXT NOT NULL CHECK (role IN ('admin', 'user')),
      status TEXT NOT NULL CHECK (status IN ('pending', 'active', 'blocked', 'deleting')),
      legacy INTEGER NOT NULL DEFAULT 0 CHECK (legacy IN (0, 1)),
      activation_hash TEXT,
      activation_expires INTEGER,
      password_hash TEXT,
      totp_secret TEXT,
      last_totp_step INTEGER NOT NULL DEFAULT -1,
      access_version INTEGER NOT NULL DEFAULT 0,
      last_login_at INTEGER
    );
    CREATE TABLE IF NOT EXISTS account_recovery_codes (
      account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      code_hash TEXT NOT NULL,
      PRIMARY KEY (account_id, code_hash)
    );
    CREATE TABLE IF NOT EXISTS account_recovery_requests (
      account_id TEXT PRIMARY KEY NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      code_hash TEXT NOT NULL,
      mode TEXT NOT NULL CHECK (mode IN ('mfa', 'password', 'full')),
      access_version INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS account_trusted_browsers (
      token_hash TEXT PRIMARY KEY NOT NULL,
      account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      access_version INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS account_trusted_browsers_account
      ON account_trusted_browsers(account_id, expires_at);
    CREATE TABLE IF NOT EXISTS account_events (
      id INTEGER PRIMARY KEY,
      event TEXT NOT NULL,
      actor_id TEXT,
      account_id TEXT NOT NULL,
      recorded_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS account_settings (name TEXT PRIMARY KEY, value TEXT NOT NULL);
  `);
  db.transaction(() => {
    if (!db.pragma('table_info(accounts)').some(column => column.name === 'last_login_at')) {
      db.exec('ALTER TABLE accounts ADD COLUMN last_login_at INTEGER');
    }
  }).immediate();
  return db;
}

export function createAccount(db, login, role, { bootstrap = false, legacy = false } = {}) {
  const id = randomUUID();
  const code = newActivationCode();
  const provision = db.transaction(() => {
    const existing = db.prepare('SELECT 1 FROM accounts WHERE login = ?').get(login);
    if (existing) return null;
    if (bootstrap && db.prepare("SELECT 1 FROM accounts WHERE role = 'admin'").get()) return null;
    if (legacy) {
      const scoped = db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'ledger_owners' AND type = 'table'").get();
      const ledger = scoped ? db.prepare("SELECT 1 FROM ledger_owners WHERE id = 'legacy'").get()
        : db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'years' AND type = 'table'").get();
      if (!ledger || db.prepare("SELECT 1 FROM account_settings WHERE name = 'legacy_claimed'").get()) return null;
    }
    db.prepare(`INSERT INTO accounts (id, login, role, status, legacy, activation_hash, activation_expires)
      VALUES (?, ?, ?, 'pending', ?, ?, ?)`).run(
      id, login, role, Number(legacy), digestToken(code), Date.now() + activationLifetime
    );
    if (legacy) db.prepare("INSERT INTO account_settings VALUES ('legacy_claimed', '1')").run();
    return { id, login, code };
  });
  return provision.immediate();
}

export function renewActivation(db, account) {
  const code = newActivationCode();
  const result = db.prepare(`UPDATE accounts SET activation_hash = ?, activation_expires = ?
    WHERE id = ? AND status = 'pending'`).run(digestToken(code), Date.now() + activationLifetime, account.id);
  return result.changes ? { login: account.login, code } : null;
}

export const recoveryLifetimeMinutes = 15;

export function issueRecovery(db, accountId, mode, { actorId = null } = {}) {
  if (!['mfa', 'password', 'full'].includes(mode)) return null;
  const code = newActivationCode();
  return db.transaction(() => {
    const account = db.prepare("SELECT id, login, role, access_version FROM accounts WHERE id = ? AND status = 'active'").get(accountId);
    // App administrators can replace one factor for a user. Host access is required
    // to replace both factors or recover an administrator account.
    if (!account || (actorId && (account.role !== 'user' || mode === 'full'))) return null;
    const version = account.access_version + 1;
    const now = Date.now();
    const expiresAt = now + recoveryLifetimeMinutes * 60_000;
    db.prepare('UPDATE accounts SET access_version = ? WHERE id = ?').run(version, account.id);
    db.prepare('DELETE FROM account_trusted_browsers WHERE account_id = ?').run(account.id);
    db.prepare(`INSERT OR REPLACE INTO account_recovery_requests
      (account_id, code_hash, mode, access_version, expires_at) VALUES (?, ?, ?, ?, ?)`)
      .run(account.id, digestToken(code), mode, version, expiresAt);
    db.prepare('INSERT INTO account_events(event, account_id, actor_id, recorded_at) VALUES (?, ?, ?, ?)')
      .run('ACCOUNT_RECOVERY_ISSUED', account.id, actorId, now);
    db.prepare(`DELETE FROM account_events WHERE id <=
      (SELECT id FROM account_events ORDER BY id DESC LIMIT 1 OFFSET 200)`).run();
    return { login: account.login, code, mode, expiresAt };
  }).immediate();
}
