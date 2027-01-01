import express from 'express';
import { argon2, randomBytes, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { generateSecret, generateURI, verifySync } from 'otplib';
import qrCodeGenerator from 'qrcode-generator';
import { createAccount, digestToken, issueRecovery, normalizeLogin, renewActivation } from './accounts.js';
import { decryptText, encryptText, KEY_FINGERPRINT } from './encryption.js';
import { createSessionAuth } from './auth.js';
import { createPinAttemptGuard } from './security.js';

const derive = promisify(argon2);
const dummySalt = randomBytes(16);
const dummyHash = randomBytes(32);
const freshFor = 5 * 60 * 1000;
const browserTrustFor = 7 * 24 * 60 * 60 * 1000;
const changeMethods = new Set(['POST', 'PATCH', 'PUT', 'DELETE']);
const validPassword = value => typeof value === 'string' && value.length <= 256;
const recoveryFormat = /^[a-f0-9]{24}$/;
const tokenFormat = /^[A-Za-z0-9_-]{32}$/;
const newToken = () => randomBytes(24).toString('base64url');
const loopback = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

function authenticatorQr(login, secret) {
  const qr = qrCodeGenerator(0, 'M');
  qr.addData(generateURI({ issuer: 'MoPay', label: login, secret }));
  qr.make();
  return qr.createDataURL(6, 24);
}

function hashPassword(password, nonce) {
  return derive('argon2id', { message: password, nonce, parallelism: 1, tagLength: 32, memory: 19456, passes: 2 });
}

function passwordPolicy(password, login) {
  return validPassword(password) && [...password].length >= 15 &&
    !['passwordpassword', '123456789012345', 'qwertyuiopasdfgh', 'correcthorsebatterystaple', login].includes(password.toLowerCase());
}

export function createAccountAccess(db, { audit, removeFinance, provisionFinance, legacyFingerprint }) {
  const router = express.Router();
  const production = process.env.NODE_ENV === 'production';
  const cookie = production ? '__Host-mopay-session' : 'mopay-session';
  const cookieOptions = { httpOnly: true, secure: production, sameSite: 'strict', path: '/' };
  const trustCookie = '__Host-mopay-trusted';
  const trustCookieOptions = { ...cookieOptions, secure: true };
  const readCookie = (req, name) => {
    const value = req.get('cookie')?.split(';').map(part => part.trim()).find(part => part.startsWith(`${name}=`));
    const token = value?.slice(name.length + 1);
    return /^[A-Za-z0-9_-]{43}$/.test(token ?? '') ? token : null;
  };
  const cookieToken = req => readCookie(req, cookie);
  const readTrustHash = req => {
    const token = readCookie(req, trustCookie);
    return token ? digestToken(token) : null;
  };
  const auth = createSessionAuth({
    readToken: cookieToken,
    validateSession(req, session) {
      const tab = req.get('X-Mopay-Tab');
      return Boolean(tab && /^[A-Za-z0-9_-]{43}$/.test(tab) &&
        timingSafeEqual(Buffer.from(digestToken(tab), 'hex'), session.tabHash));
    },
  });
  const challenges = new Map();
  const networkLimits = createPinAttemptGuard('APP_ACCOUNT', { burst: 12, minute: 30 });
  const accountLimits = createPinAttemptGuard('APP_ACCOUNT', { burst: 12, minute: 30 });
  let activeHashes = 0;
  const byId = db.prepare('SELECT * FROM accounts WHERE id = ?');
  const byLogin = db.prepare('SELECT * FROM accounts WHERE login = ?');
  const storedFingerprint = db.prepare("SELECT value FROM account_settings WHERE name = 'key_fingerprint'").get()?.value;
  const keyMatches = (storedFingerprint || legacyFingerprint || KEY_FINGERPRINT) === KEY_FINGERPRINT;
  if (keyMatches && !storedFingerprint) {
    db.prepare("INSERT OR IGNORE INTO account_settings VALUES ('key_fingerprint', ?)").run(KEY_FINGERPRINT);
  }

  const recordEvent = db.transaction((event, accountId, actor = null) => {
    db.prepare('INSERT INTO account_events(event, account_id, actor_id, recorded_at) VALUES (?, ?, ?, ?)')
      .run(event, accountId, actor, Date.now());
    db.prepare(`DELETE FROM account_events WHERE id <=
      (SELECT id FROM account_events ORDER BY id DESC LIMIT 1 OFFSET 200)`).run();
    audit.log(event, { accountId, ...(actor && { actor }) }, 'info');
  });

  const markLogin = db.prepare('UPDATE accounts SET last_login_at = ? WHERE id = ?');
  const cookieLogin = (res, account, verifiedAt = Date.now(), mfaRecoveryUntil = 0) => {
    const tab = randomBytes(32).toString('base64url');
    // Keep the cookie HttpOnly. Its separate tab proof is issued only on sign-in or rotation.
    const sessionToken = auth.createSession({
      accountId: account.id, version: account.access_version, verifiedAt, mfaRecoveryUntil,
      tabHash: Buffer.from(digestToken(tab), 'hex'),
    });
    auth.revokeSession(cookieToken(res.req));
    res.cookie(cookie, sessionToken, cookieOptions);
    res.set('X-Mopay-Tab', tab);
  };

  const findTrust = db.prepare(`SELECT 1 FROM account_trusted_browsers
    WHERE token_hash = ? AND account_id = ? AND access_version = ? AND expires_at > ?`);
  const removeTrust = db.prepare('DELETE FROM account_trusted_browsers WHERE account_id = ?');
  const saveTrust = db.transaction((account, previousHash, tokenHash, now) => {
    db.prepare(`DELETE FROM account_trusted_browsers
      WHERE expires_at <= ? OR token_hash = ?`).run(now, previousHash);
    db.prepare(`DELETE FROM account_trusted_browsers WHERE token_hash IN (
      SELECT token_hash FROM account_trusted_browsers WHERE account_id = ?
      ORDER BY expires_at DESC, token_hash LIMIT -1 OFFSET 19
    )`).run(account.id);
    db.prepare('INSERT INTO account_trusted_browsers VALUES (?, ?, ?, ?)')
      .run(tokenHash, account.id, account.access_version, now + browserTrustFor);
  });

  function completeLogin(req, res, account, trusted = false, mfaRecoveryUntil = 0) {
    networkLimits.onSuccess(req.ip || 'unknown');
    accountLimits.onSuccess(account.login);
    markLogin.run(Date.now(), account.id);
    // Browser trust skips the login prompt only. Sensitive actions require fresh MFA.
    cookieLogin(res, account, trusted ? 0 : Date.now(), mfaRecoveryUntil);
    audit.log(trusted ? 'ACCOUNT_TRUSTED_LOGIN' : 'ACCOUNT_LOGIN', { accountId: account.id }, 'info');
    return res.json({ id: account.id, role: account.role, login: account.login });
  }

  function csrf(req, res, next) {
    if (changeMethods.has(req.method) &&
        (req.get('X-Mopay-Request') !== '1' || ['cross-site', 'same-site'].includes(req.get('Sec-Fetch-Site')))) {
      return res.status(403).json({ error: 'REQUEST_ORIGIN_DENIED' });
    }
    next();
  }

  function authorize(req, res, next) {
    const result = auth.authorizeRequest(req);
    const account = result.ok && byId.get(result.session.accountId);
    if (!account || account.status !== 'active' || account.access_version !== result.session.version ||
        (req.get('X-Mopay-Account') && req.get('X-Mopay-Account') !== account.id)) {
      return res.status(401).json({ error: 'AUTH_REQUIRED' });
    }
    if (req.path !== '/session' && req.get('X-Mopay-Account') !== account.id) {
      return res.status(403).json({ error: 'CONTEXT_REQUIRED' });
    }
    if (req.path === '/session' && req.method !== 'GET' && req.get('X-Mopay-Account') !== account.id) {
      return res.status(403).json({ error: 'CONTEXT_REQUIRED' });
    }
    req.account = account;
    req.accountSession = result.session;
    req.accountToken = result.token;
    next();
  }

  function requireAdmin(req, res, next) {
    if (req.account.role !== 'admin') return res.status(403).json({ error: 'ACCESS_DENIED' });
    next();
  }

  function requireFresh(req, res, next) {
    if (Date.now() - req.accountSession.verifiedAt > freshFor) {
      return res.status(403).json({ error: 'REAUTH_REQUIRED', message: 'Confirm your identity in Account settings and try again.' });
    }
    next();
  }

  function requireConfirmation(req, res, next) {
    if (Date.now() - (req.accountSession.confirmedAt ?? 0) > freshFor) {
      return res.status(403).json({ error: 'REAUTH_REQUIRED', message: 'Confirm your password and authenticator code.' });
    }
    next();
  }

  function requireMfaReplacement(req, res, next) {
    if (req.accountSession.mfaRecoveryUntil > Date.now()) return next();
    return requireConfirmation(req, res, next);
  }

  function tooMany(res, seconds = 1) {
    res.setHeader('Retry-After', String(seconds));
    return res.status(429).json({ error: 'RATE_LIMIT', message: 'Too many attempts. Please wait and try again.' });
  }

  function attempt(req, res, login) {
    const ip = req.ip || 'unknown';
    const network = networkLimits.beforeVerify(ip);
    const account = login ? accountLimits.beforeVerify(login) : { allowed: true };
    if (!network.allowed || !account.allowed) {
      tooMany(res, Math.max(network.retryAfterSeconds ?? 0, account.retryAfterSeconds ?? 0, 1));
      return false;
    }
    return true;
  }

  function rejected(req, res, login) {
    networkLimits.onFailure(req.ip || 'unknown');
    if (login) accountLimits.onFailure(login);
    const ip = req.ip || 'unknown';
    audit.log('ACCOUNT_AUTH_FAILED', { ip });
    audit.trackFailure(ip);
    return res.status(401).json({ error: 'INVALID_CREDENTIALS', message: 'Check the details and try again.' });
  }

  async function checkPassword(account, password) {
    const [salt, hash] = account?.password_hash?.split(':').map(part => Buffer.from(part, 'base64url')) ?? [];
    const calculated = await hashPassword(password, salt ?? dummySalt);
    return timingSafeEqual(calculated, hash ?? dummyHash) && account?.status === 'active';
  }

  // Verify and consume the factor in one synchronous transaction.
  const secondFactor = db.transaction((account, value, allowRecovery = true) => {
    if (typeof value !== 'string') return false;
    if (allowRecovery && recoveryFormat.test(value)) {
      return db.prepare('DELETE FROM account_recovery_codes WHERE account_id = ? AND code_hash = ?')
        .run(account.id, digestToken(value)).changes === 1;
    }
    if (!/^\d{6}$/.test(value)) return false;
    const result = verifySync({
      secret: decryptText(account.totp_secret), token: value, epochTolerance: [30, 0],
      afterTimeStep: account.last_totp_step,
    });
    if (!result.valid) return false;
    return db.prepare('UPDATE accounts SET last_totp_step = ? WHERE id = ? AND last_totp_step < ?')
      .run(result.timeStep, account.id, result.timeStep).changes === 1;
  });

  function createChallenge(account, details) {
    const now = Date.now();
    for (const [id, challenge] of challenges) {
      if (challenge.expires <= now) challenges.delete(id);
    }
    if (challenges.size >= 1000) challenges.delete(challenges.keys().next().value);
    const id = newToken();
    challenges.set(id, { ...details, accountId: account.id, version: account.access_version, login: account.login, expires: now + freshFor });
    return id;
  }

  function readChallenge(req, kind) {
    const id = req.body?.challenge;
    if (typeof id !== 'string' || !tokenFormat.test(id)) return null;
    const challenge = challenges.get(id);
    if (challenge?.kind !== kind || challenge.expires <= Date.now()) return null;
    return { id, ...challenge };
  }

  const writeRecoveryCodes = db.transaction(accountId => {
    const codes = Array.from({ length: 10 }, () => randomBytes(12).toString('hex'));
    db.prepare('DELETE FROM account_recovery_codes WHERE account_id = ?').run(accountId);
    const insert = db.prepare('INSERT INTO account_recovery_codes VALUES (?, ?)');
    for (const code of codes) insert.run(accountId, digestToken(code));
    return codes;
  });

  const json = express.json({ limit: '4kb', inflate: false });
  router.use(csrf);
  router.use((req, res, next) => {
    if (!changeMethods.has(req.method)) return next();
    const origin = req.get('Origin');
    let trustedOrigin = false;
    if (origin && URL.canParse(origin)) {
      const { protocol, hostname } = new URL(origin);
      trustedOrigin = protocol === 'https:' || (protocol === 'http:' && loopback.has(hostname));
    }
    // HTTPS termination can be on the proxy while a browser's Origin still includes HTTPS.
    if (trustedOrigin || (!origin && (req.secure || loopback.has(req.hostname)))) return next();
    return res.status(403).json({
      error: 'HTTPS_REQUIRED',
      message: 'Open MoPay over HTTPS, or use localhost on the server, to sign in.',
    });
  });
  router.use(json);
  router.use((_req, res, next) => keyMatches ? next() : res.status(503).json({
    error: 'ENCRYPTION_KEY_MISMATCH', message: 'The server encryption key does not match. Contact the server operator.',
  }));

  router.post('/activate', async (req, res, next) => {
    const { login: input, activationCode, password } = req.body || {};
    const login = normalizeLogin(input);
    if (!attempt(req, res, login)) return;
    if (!login || !passwordPolicy(password, login)) {
      return res.status(400).json({ error: 'INVALID_PASSWORD', message: 'Enter a login and a password of 15 to 256 characters. Avoid common passwords.' });
    }
    const account = byLogin.get(login);
    if (account?.status !== 'pending' || account.activation_expires <= Date.now() ||
        typeof activationCode !== 'string' || !tokenFormat.test(activationCode) ||
        digestToken(activationCode) !== account.activation_hash) return rejected(req, res, login);
    if (activeHashes >= 2) return tooMany(res);
    activeHashes++;
    try {
      const salt = randomBytes(16);
      const hash = await hashPassword(password, salt);
      const secret = generateSecret();
      const challenge = createChallenge(account, {
        kind: 'activate', activationHash: account.activation_hash, secret,
        passwordHash: `${salt.toString('base64url')}:${hash.toString('base64url')}`,
      });
      return res.json({ challenge, secret, qrCode: authenticatorQr(account.login, secret) });
    } catch (error) {
      return next(error);
    } finally {
      activeHashes--;
    }
  });

  router.post('/activate/verify', (req, res) => {
    const challenge = readChallenge(req, 'activate');
    if (!attempt(req, res, challenge?.login)) return;
    const account = challenge && byId.get(challenge.accountId);
    const { code } = req.body || {};
    if (!account || account.status !== 'pending' || account.activation_expires <= Date.now() ||
        account.activation_hash !== challenge.activationHash || typeof code !== 'string' || !/^\d{6}$/.test(code)) {
      return rejected(req, res, challenge?.login);
    }
    const result = verifySync({ secret: challenge.secret, token: code, epochTolerance: [30, 0] });
    if (!result.valid) return rejected(req, res, account.login);
    const recoveryCodes = db.transaction(() => {
      const current = byId.get(account.id);
      if (current?.status !== 'pending' || current.activation_hash !== challenge.activationHash ||
          current.activation_expires <= Date.now()) return null;
      if (account.role === 'user') provisionFinance(account);
      db.prepare(`UPDATE accounts SET status = 'active', password_hash = ?, totp_secret = ?, last_totp_step = ?,
        activation_hash = NULL, activation_expires = NULL WHERE id = ?`)
        .run(challenge.passwordHash, encryptText(challenge.secret), result.timeStep, account.id);
      markLogin.run(Date.now(), account.id);
      recordEvent('ACCOUNT_ACTIVATED', account.id);
      return writeRecoveryCodes(account.id);
    }).immediate();
    if (!recoveryCodes) return rejected(req, res, account.login);
    challenges.delete(challenge.id);
    accountLimits.onSuccess(account.login);
    cookieLogin(res, account);
    res.json({ id: account.id, role: account.role, login: account.login, recoveryCodes });
  });

  const availableRecovery = db.prepare(`SELECT * FROM account_recovery_requests
    WHERE account_id = ? AND code_hash = ? AND mode = ? AND access_version = ? AND expires_at > ?`);
  const consumeRecovery = db.prepare('DELETE FROM account_recovery_requests WHERE account_id = ?');

  router.post('/recover', async (req, res, next) => {
    const { login: input, recoveryCode, mode, password } = req.body || {};
    const login = normalizeLogin(input);
    if (!attempt(req, res, login)) return;
    if (!login || !['mfa', 'password', 'full'].includes(mode) || typeof recoveryCode !== 'string' ||
        !tokenFormat.test(recoveryCode) || !(mode === 'mfa' ? validPassword(password) : passwordPolicy(password, login))) {
      return res.status(400).json({ error: 'INVALID_RECOVERY_DETAILS',
        message: 'Enter the login, recovery mode, one-time code and required password. New passwords need at least 15 characters.' });
    }
    const account = byLogin.get(login);
    const codeHash = digestToken(recoveryCode);
    if (account?.status !== 'active' || !availableRecovery.get(account.id, codeHash, mode, account.access_version, Date.now())) {
      return rejected(req, res, login);
    }
    if (activeHashes >= 2) return tooMany(res);
    activeHashes++;
    try {
      let passwordHash;
      if (mode === 'mfa') {
        if (!await checkPassword(account, password)) return rejected(req, res, login);
      } else {
        const salt = randomBytes(16);
        const hash = await hashPassword(password, salt);
        passwordHash = `${salt.toString('base64url')}:${hash.toString('base64url')}`;
      }
      const secret = mode === 'password' ? null : generateSecret();
      const challenge = createChallenge(account, { kind: 'recover', mode, codeHash, passwordHash, secret });
      return res.json({ challenge, ...(secret && { secret, qrCode: authenticatorQr(account.login, secret) }) });
    } catch (error) {
      return next(error);
    } finally {
      activeHashes--;
    }
  });

  router.post('/recover/verify', (req, res) => {
    const challenge = readChallenge(req, 'recover');
    if (!attempt(req, res, challenge?.login)) return;
    const { code } = req.body || {};
    if (!challenge || typeof code !== 'string' || !/^\d{6}$/.test(code)) return rejected(req, res, challenge?.login);

    const resetAccount = db.transaction(() => {
      const current = byId.get(challenge.accountId);
      const { mode, secret, version, codeHash, passwordHash } = challenge;
      if (current?.status !== 'active' || current.access_version !== version ||
          !availableRecovery.get(current.id, codeHash, mode, version, Date.now())) return null;
      let codes = [];
      if (secret) {
        const result = verifySync({ secret, token: code, epochTolerance: [30, 0] });
        if (!result.valid) return null;
        db.prepare('UPDATE accounts SET totp_secret = ?, last_totp_step = ? WHERE id = ?')
          .run(encryptText(secret), result.timeStep, current.id);
        codes = writeRecoveryCodes(current.id);
      } else if (!secondFactor(current, code, false)) {
        return null;
      }
      db.prepare(`UPDATE accounts SET password_hash = COALESCE(?, password_hash),
        access_version = access_version + 1 WHERE id = ?`).run(passwordHash ?? null, current.id);
      consumeRecovery.run(current.id);
      removeTrust.run(current.id);
      markLogin.run(Date.now(), current.id);
      recordEvent('ACCOUNT_RECOVERED', current.id);
      return { account: byId.get(current.id), codes };
    }).immediate();
    if (!resetAccount) return rejected(req, res, challenge.login);
    const { account, codes } = resetAccount;
    revokeAccess(account.id);
    accountLimits.onSuccess(account.login);
    networkLimits.onSuccess(req.ip || 'unknown');
    cookieLogin(res, account);
    res.json({ id: account.id, role: account.role, login: account.login, recoveryCodes: codes });
  });

  router.post('/login', async (req, res, next) => {
    const login = normalizeLogin(req.body?.login);
    if (!attempt(req, res, login)) return;
    if (!validPassword(req.body?.password)) return rejected(req, res, login);
    if (activeHashes >= 2) return tooMany(res);
    activeHashes++;
    try {
      const account = login && byLogin.get(login);
      if (!await checkPassword(account, req.body.password)) return rejected(req, res, login);
      const current = byId.get(account.id);
      if (current?.status !== 'active' || current.access_version !== account.access_version) return rejected(req, res, login);
      if (current.role === 'user' && findTrust.get(readTrustHash(req), current.id, current.access_version, Date.now())) {
        return completeLogin(req, res, current, true);
      }
      return res.json({ challenge: createChallenge(current, { kind: 'login' }), canTrustBrowser: current.role === 'user' });
    } catch (error) {
      return next(error);
    } finally {
      activeHashes--;
    }
  });

  router.post('/login/verify', (req, res) => {
    const challenge = readChallenge(req, 'login');
    if (!attempt(req, res, challenge?.login)) return;
    const account = challenge && byId.get(challenge.accountId);
    if (!account || account.status !== 'active' || account.access_version !== challenge.version || !secondFactor(account, req.body?.code)) {
      return rejected(req, res, challenge?.login);
    }
    challenges.delete(challenge.id);
    if (account.role === 'user' && req.body.trustBrowser === true && /^\d{6}$/.test(req.body.code)) {
      const token = randomBytes(32).toString('base64url');
      saveTrust.immediate(account, readTrustHash(req), digestToken(token), Date.now());
      res.cookie(trustCookie, token, { ...trustCookieOptions, maxAge: browserTrustFor });
      audit.log('ACCOUNT_BROWSER_TRUSTED', { accountId: account.id }, 'info');
    }
    const usedLastRecoveryCode = recoveryFormat.test(req.body.code) &&
      !db.prepare('SELECT 1 FROM account_recovery_codes WHERE account_id = ? LIMIT 1').get(account.id);
    return completeLogin(req, res, account, false, usedLastRecoveryCode ? Date.now() + freshFor : 0);
  });

  router.delete('/trusted-browsers', authorize, (req, res) => {
    if (req.account.role !== 'user') return res.status(403).json({ error: 'ACCESS_DENIED' });
    if (findTrust.get(readTrustHash(req), req.account.id, req.account.access_version, Date.now())) res.clearCookie(trustCookie, trustCookieOptions);
    removeTrust.run(req.account.id);
    audit.log('ACCOUNT_BROWSER_TRUST_REVOKED', { accountId: req.account.id }, 'info');
    res.json({ ok: true });
  });

  router.post('/logout', (req, res) => {
    const session = auth.authorizeRequest(req);
    // Unknown or expired cookies may be cleared, but a live session requires its tab proof.
    if ((cookieToken(req) && !session.token) ||
        (session.ok && req.get('X-Mopay-Account') !== session.session.accountId)) {
      return res.status(401).json({ error: 'AUTH_REQUIRED' });
    }
    auth.revokeSession(session.token);
    res.clearCookie(cookie, cookieOptions);
    res.json({ ok: true });
  });
  router.get('/session', authorize, (req, res) => {
    res.json({ id: req.account.id, role: req.account.role, login: req.account.login });
  });

  router.post('/reauthenticate', authorize, async (req, res, next) => {
    const { account } = req;
    if (!attempt(req, res, account.login)) return;
    const { deleteAccountId, code } = req.body || {};
    delete req.accountSession.confirmedDeletion;
    if (deleteAccountId !== undefined && (account.role !== 'admin' ||
        typeof deleteAccountId !== 'string' || byId.get(deleteAccountId)?.role !== 'user' ||
        typeof code !== 'string' || !/^\d{6}$/.test(code))) {
      return res.status(400).json({ error: 'INVALID_DELETION_CONFIRMATION', message: 'Choose a user and enter a six-digit authenticator code.' });
    }
    if (!validPassword(req.body?.password)) return rejected(req, res, account.login);
    if (activeHashes >= 2) return tooMany(res);
    activeHashes++;
    try {
      const valid = await checkPassword(account, req.body.password);
      const current = byId.get(account.id);
      if (!valid || current?.status !== 'active' || current.access_version !== account.access_version || current.totp_secret !== account.totp_secret ||
          !auth.authorizeRequest(req).ok || !secondFactor(current, req.body?.code)) {
        return rejected(req, res, account.login);
      }
      req.accountSession.verifiedAt = Date.now();
      req.accountSession.confirmedAt = req.accountSession.verifiedAt;
      req.accountSession.confirmedTotpAt = /^\d{6}$/.test(code) ? req.accountSession.confirmedAt : 0;
      if (deleteAccountId) {
        req.accountSession.confirmedDeletion = { id: deleteAccountId, at: req.accountSession.confirmedAt };
      }
      accountLimits.onSuccess(account.login);
      res.json({ ok: true });
    } catch (error) {
      return next(error);
    } finally {
      activeHashes--;
    }
  });

  router.post('/mfa', authorize, requireMfaReplacement, (req, res) => {
    const secret = generateSecret();
    const challenge = createChallenge(req.account, { kind: 'mfa', secret, session: req.accountToken });
    res.json({ challenge, secret, qrCode: authenticatorQr(req.account.login, secret) });
  });

  router.post('/password', authorize, requireConfirmation, async (req, res, next) => {
    const { account } = req;
    const password = req.body?.password;
    if (!passwordPolicy(password, account.login)) {
      return res.status(400).json({ error: 'INVALID_PASSWORD', message: 'Choose a password of 15 to 256 characters.' });
    }
    if (activeHashes >= 2) return tooMany(res);
    activeHashes++;
    try {
      const salt = randomBytes(16);
      const hash = await hashPassword(password, salt);
      const session = auth.authorizeRequest(req);
      if (!session.ok || account.access_version !== byId.get(account.id)?.access_version) {
        return res.status(401).json({ error: 'AUTH_REQUIRED' });
      }
      const changed = db.transaction(() => {
        const result = db.prepare(`UPDATE accounts SET password_hash = ?, access_version = access_version + 1
          WHERE id = ? AND access_version = ?`)
          .run(`${salt.toString('base64url')}:${hash.toString('base64url')}`, account.id, account.access_version);
        if (!result.changes) return null;
        recordEvent('ACCOUNT_PASSWORD_CHANGED', account.id);
        return byId.get(account.id);
      }).immediate();
      if (!changed) return res.status(401).json({ error: 'AUTH_REQUIRED' });
      revokeAccess(account.id);
      cookieLogin(res, changed);
      res.json({ ok: true });
    } catch (error) {
      next(error);
    } finally {
      activeHashes--;
    }
  });

  router.post('/mfa/verify', authorize, requireMfaReplacement, (req, res) => {
    const challenge = readChallenge(req, 'mfa');
    const { code } = req.body || {};
    if (!attempt(req, res, req.account.login)) return;
    if (challenge?.session !== req.accountToken || typeof code !== 'string' || !/^\d{6}$/.test(code)) {
      return rejected(req, res, req.account.login);
    }
    const result = verifySync({ secret: challenge.secret, token: code, epochTolerance: [30, 0] });
    if (!result.valid) return rejected(req, res, req.account.login);
    const changed = db.transaction(() => {
      const update = db.prepare(`UPDATE accounts SET totp_secret = ?, last_totp_step = ?, access_version = access_version + 1
        WHERE id = ? AND access_version = ?`)
        .run(encryptText(challenge.secret), result.timeStep, req.account.id, req.account.access_version);
      if (!update.changes) return null;
      recordEvent('ACCOUNT_MFA_CHANGED', req.account.id);
      return { account: byId.get(req.account.id), recoveryCodes: writeRecoveryCodes(req.account.id) };
    }).immediate();
    if (!changed) return res.status(401).json({ error: 'AUTH_REQUIRED' });
    revokeAccess(req.account.id);
    cookieLogin(res, changed.account);
    res.json({ recoveryCodes: changed.recoveryCodes });
  });

  function revokeAccess(id) {
    removeTrust.run(id);
    auth.revokeAccountSessions(id);
    for (const [token, challenge] of challenges) {
      if (challenge.accountId === id) challenges.delete(token);
    }
  }

  const legacyAvailable = () => db.prepare(`SELECT EXISTS (
    SELECT 1 FROM ledger_owners WHERE id = 'legacy'
    AND NOT EXISTS (SELECT 1 FROM account_settings WHERE name = 'legacy_claimed')
  ) AS available`);
  const ledgerHasData = () => db.prepare(`SELECT (
    EXISTS (SELECT 1 FROM years WHERE owner_id = @id) OR
    EXISTS (SELECT 1 FROM savings_goals WHERE owner_id = @id) OR
    EXISTS (SELECT 1 FROM subscriptions WHERE owner_id = @id)
  ) AS hasData`);

  router.post('/users/:id/claim-legacy', authorize, requireAdmin, requireConfirmation, (req, res) => {
    const claim = db.transaction(() => {
      const account = byId.get(req.params.id);
      if (account?.role !== 'user' || !['active', 'pending'].includes(account.status)) return 'invalid';
      if (!legacyAvailable().get().available) return 'unavailable';
      if (ledgerHasData().get({ id: account.id }).hasData) return 'occupied';
      // Switch the account to the imported ledger without rewriting financial rows.
      db.prepare("DELETE FROM ledger_owners WHERE id = ?").run(account.id);
      db.prepare('UPDATE accounts SET legacy = 1, access_version = access_version + 1 WHERE id = ?').run(account.id);
      db.prepare("INSERT INTO account_settings VALUES ('legacy_claimed', '1')").run();
      recordEvent('ACCOUNT_LEGACY_ASSIGNED', account.id, req.account.id);
      return 'ok';
    }).immediate();
    if (claim === 'invalid') return res.status(404).json({ error: 'ACCOUNT_NOT_FOUND', message: 'Choose an active or pending user.' });
    if (claim !== 'ok') return res.status(409).json({
      error: 'LEGACY_ASSIGNMENT_UNAVAILABLE',
      message: claim === 'occupied' ? 'The user already has financial data.' : 'The previous ledger is no longer available.',
    });
    revokeAccess(req.params.id);
    res.json({ ok: true });
  });

  router.get('/users', authorize, requireAdmin, (_req, res) => {
    const users = db.prepare("SELECT id, login, status, last_login_at AS lastLoginAt FROM accounts WHERE role = 'user' ORDER BY login").all();
    const events = db.prepare(`SELECT e.id, e.event, e.recorded_at AS recordedAt, a.login
      FROM account_events e LEFT JOIN accounts a ON a.id = e.account_id
      ORDER BY e.id DESC LIMIT 20`).all();
    res.json({ users, events, legacyAvailable: Boolean(legacyAvailable().get().available) });
  });
  router.post('/users', authorize, requireAdmin, (req, res) => {
    const login = normalizeLogin(req.body?.login);
    if (!login) return res.status(400).json({ error: 'INVALID_LOGIN', message: 'Use 3 to 64 letters, digits, dots, underscores or hyphens.' });
    const result = createAccount(db, login, 'user');
    if (!result) return res.status(409).json({ error: 'LOGIN_ALREADY_USED' });
    recordEvent('ACCOUNT_CREATED', result.id, req.account.id);
    res.status(201).json({ login, activationCode: result.code });
  });
  router.post('/users/:id/activation', authorize, requireAdmin, (req, res) => {
    const account = byId.get(req.params.id);
    const result = account?.role === 'user' && renewActivation(db, account);
    if (!result) return res.status(404).json({ error: 'PENDING_ACCOUNT_NOT_FOUND' });
    revokeAccess(account.id);
    recordEvent('ACCOUNT_ACTIVATION_RENEWED', account.id, req.account.id);
    res.json({ login: result.login, activationCode: result.code });
  });
  router.post('/users/:id/recovery', authorize, requireAdmin, requireConfirmation, (req, res) => {
    if (Date.now() - (req.accountSession.confirmedTotpAt ?? 0) > freshFor) {
      return res.status(403).json({ error: 'REAUTH_REQUIRED', message: 'Confirm with your password and authenticator code.' });
    }
    const { mode } = req.body || {};
    if (!['mfa', 'password'].includes(mode)) return res.status(400).json({ error: 'INVALID_RECOVERY_MODE' });
    const recovery = issueRecovery(db, req.params.id, mode, { actorId: req.account.id });
    if (!recovery) return res.status(404).json({ error: 'ACCOUNT_NOT_FOUND', message: 'Choose an active user.' });
    revokeAccess(req.params.id);
    audit.log('ACCOUNT_RECOVERY_ISSUED', { accountId: req.params.id, actor: req.account.id }, 'info');
    res.status(201).json(recovery);
  });

  router.post('/users/:id/access', authorize, requireAdmin, (req, res) => {
    const account = byId.get(req.params.id);
    const { action } = req.body || {};
    if (account?.role !== 'user' || !['active', 'blocked'].includes(account.status)) {
      return res.status(404).json({ error: 'ACCOUNT_NOT_FOUND' });
    }
    if (!['block', 'unblock', 'revoke'].includes(action)) return res.status(400).json({ error: 'INVALID_ACTION' });
    const status = action === 'revoke' ? account.status : action === 'block' ? 'blocked' : 'active';
    db.prepare('UPDATE accounts SET status = ?, access_version = access_version + 1 WHERE id = ?').run(status, account.id);
    revokeAccess(account.id);
    recordEvent(`ACCOUNT_${action.toUpperCase()}`, account.id, req.account.id);
    res.json({ ok: true });
  });

  const deleteAccount = db.transaction((account, actor) => {
    removeFinance(account);
    db.prepare('DELETE FROM accounts WHERE id = ?').run(account.id);
    recordEvent('ACCOUNT_DELETED', account.id, actor);
  });

  router.delete('/users/:id', authorize, requireAdmin, (req, res) => {
    const account = byId.get(req.params.id);
    if (account?.role !== 'user') return res.status(404).json({ error: 'ACCOUNT_NOT_FOUND' });
    const confirmation = req.accountSession.confirmedDeletion;
    if (confirmation?.id !== account.id || Date.now() - confirmation.at > freshFor) {
      return res.status(403).json({ error: 'REAUTH_REQUIRED', message: 'Confirm deletion with your password and authenticator code.' });
    }
    delete req.accountSession.confirmedDeletion;
    deleteAccount.immediate(account, req.account.id);
    revokeAccess(account.id);
    res.json({ ok: true });
  });

  router.delete('/session', authorize, requireConfirmation, (req, res) => {
    if (req.account.role !== 'user' || req.body?.confirm !== req.account.login) {
      return res.status(400).json({ error: 'CONFIRMATION_REQUIRED' });
    }
    deleteAccount.immediate(req.account, null);
    revokeAccess(req.account.id);
    res.clearCookie(cookie, cookieOptions);
    res.json({ ok: true });
  });

  return { router, csrf, authorize, requireFresh, keyMatches, isAuthorized: req => {
    const result = auth.authorizeRequest(req);
    const account = result.ok && byId.get(result.session.accountId);
    return account?.status === 'active' && account.access_version === result.session.version;
  } };
}
