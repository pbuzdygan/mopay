import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { generateSync } from 'otplib';
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { createServer } from 'node:http';
import { runtimeConfig } from '../runtimeConfig.js';
import { readState, writeState, reserveGeneration, completeStartup } from '../demoState.js';

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3');
const backend = path.resolve(import.meta.dirname, '..');
const key = randomBytes(32).toString('base64');
process.env.APP_ENC_KEY = key;
const { seedDemo } = await import('../demoSeed.js');
const { decryptToNumber, encryptNumber } = await import('../encryption.js');
const { subscriptionToday } = await import('../subscriptions.js');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

test('subscription dates use Warsaw midnight before and after the spring clock change', () => {
  for (const [instant, day] of [
    ['2026-03-28T22:59:59Z', '2026-03-28'],
    ['2026-03-28T23:00:00Z', '2026-03-29'],
    ['2026-03-29T21:59:59Z', '2026-03-29'],
    ['2026-03-29T22:00:00Z', '2026-03-30'],
  ]) assert.equal(subscriptionToday(new Date(instant)), day);
});

async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mopay-demo-'));
  for (const name of await fs.readdir(backend)) {
    if (/\.(js|sql)$/.test(name) || name === 'package.json') await fs.copyFile(path.join(backend, name), path.join(root, name));
  }
  await fs.symlink(path.join(backend, 'node_modules'), path.join(root, 'node_modules'));
  const server = await fs.readFile(path.join(root, 'server.js'), 'utf8');
  await fs.writeFile(path.join(root, 'server.js'), server.replace('app.listen(PORT,', "app.listen(PORT, '127.0.0.1',"));
  return { root, config: runtimeConfig({ DB_FILE: path.join(root, 'mopay.sqlite'), APP_DEMO: 'true' }) };
}

async function start(root, demo, extra = {}) {
  const child = spawn(process.execPath, ['server.js'], { cwd: root, env: { ...process.env, DB_FILE: path.join(root, 'mopay.sqlite'), APP_DEMO: demo, APP_ENC_KEY: key, PORT: '0', SECURITY_WEBHOOK_URL: '', ...extra }, stdio: ['ignore', 'pipe', 'pipe'] });
  // PORT=0 is accepted; report the ephemeral address in the isolated copy only.
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { output += chunk; });
  const stop = async () => { if (child.exitCode === null && child.signalCode === null) { child.kill('SIGTERM'); await once(child, 'exit'); } };
  // Startup takes about 0.4 s locally, but a shared CI runner once needed more
  // than the former 3 s budget. Expected startup failures exit at once, so a
  // longer wait only matters for a slow successful start.
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline && child.exitCode === null) {
    const match = output.match(/Mopay app listening on :(\d+)/);
    if (match) return { child, stop, origin: `http://127.0.0.1:${match[1]}`, output: () => output };
    await delay(20);
  }
  await stop();
  throw new Error(`Fixture startup failed: ${output}`);
}

const accountHeaders = { 'Content-Type': 'application/json', 'X-Mopay-Request': '1' };

async function activateLegacy(root, app) {
  const output = execFileSync(process.execPath, ['account-admin.js', 'claim-legacy', 'fixture'], {
    cwd: root, env: { ...process.env, DB_FILE: path.join(root, 'mopay.sqlite'), APP_DEMO: 'false' }, encoding: 'utf8',
  });
  const activationCode = output.match(/hours\): (\S+)/)[1];
  const password = randomBytes(24).toString('base64url');
  const response = await fetch(app.origin + '/api/account/activate', {
    method: 'POST', headers: accountHeaders, body: JSON.stringify({ login: 'fixture', activationCode, password }),
  });
  assert.equal(response.status, 200);
  const { challenge, secret } = await response.json();
  const verified = await fetch(app.origin + '/api/account/activate/verify', {
    method: 'POST', headers: accountHeaders, body: JSON.stringify({ challenge, code: generateSync({ secret }) }),
  });
  assert.equal(verified.status, 200);
  const account = await verified.json();
  return {
    ...account, password,
    headers: {
      ...accountHeaders,
      Cookie: verified.headers.get('set-cookie').split(';')[0],
      'X-Mopay-Tab': verified.headers.get('x-mopay-tab'),
      'X-Mopay-Account': account.id,
    },
  };
}

async function recoverSession(app, account) {
  const response = await fetch(app.origin + '/api/account/login', {
    method: 'POST', headers: accountHeaders, body: JSON.stringify({ login: account.login, password: account.password }),
  });
  assert.equal(response.status, 200);
  const { challenge } = await response.json();
  const verify = await fetch(app.origin + '/api/account/login/verify', {
    method: 'POST', headers: accountHeaders, body: JSON.stringify({ challenge, code: account.recoveryCodes.shift() }),
  });
  assert.equal(verify.status, 200);
  return {
    ...accountHeaders,
    Cookie: verify.headers.get('set-cookie').split(';')[0],
    'X-Mopay-Tab': verify.headers.get('x-mopay-tab'),
    'X-Mopay-Account': account.id,
  };
}

async function seedLegacy(root, config) {
  const database = new Database(config.normalFile);
  database.exec(await fs.readFile(path.join(root, 'schema.sql'), 'utf8'));
  database.prepare('INSERT INTO years(year) VALUES (?)').run(2020);
  database.close();
}

async function login(app, pin) {
  const res = await fetch(app.origin + '/api/pin/verify', { method: 'POST', headers: accountHeaders, body: JSON.stringify({ pin }) });
  return { status: res.status, ...(await res.json()) };
}
const snapshot = file => {
  const db = new Database(file, { readonly: true });
  try { return Object.fromEntries(['years', 'entries', 'entry_groups', 'savings_goals', 'savings_items', 'entry_tags', 'subscriptions', 'meta'].map(table => [table, db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()])); }
  finally { db.close(); }
};

test('demo configuration defaults, filenames and invalid inputs', () => {
  for (const value of [undefined, '', 'false', ' false ']) assert.equal(runtimeConfig({ APP_DEMO: value }).demo, false);
  assert.equal(runtimeConfig({ APP_DEMO: ' true ' }).demo, true);
  for (const value of ['yes', '1', 'TRUE']) assert.throws(() => runtimeConfig({ APP_DEMO: value }), /APP_DEMO/);
  for (const [file, expected] of [['finanse.sqlite', 'finanse.demo.sqlite'], ['finanse.db', 'finanse.demo.db'], ['finanse', 'finanse.demo.sqlite']]) {
    assert.equal(path.basename(runtimeConfig({ DB_FILE: file }).demoFile), expected);
  }
});

test('demo lifecycle preserves normal account data; API writes default to denied', async () => {
  const { root, config } = await fixture();
  let app;
  let webhookCalls = 0;
  const webhook = createServer((_req, res) => { webhookCalls++; res.end(); });
  webhook.listen(0, '127.0.0.1');
  await once(webhook, 'listening');
  try {
    await seedLegacy(root, config);
    app = await start(root, 'false');
    const normal = await activateLegacy(root, app);
    const { headers } = normal;
    assert.equal((await fetch(app.origin + '/api/years', { headers })).status, 200);
    await app.stop();
    const before = snapshot(config.normalFile);
    await assert.rejects(fs.access(config.stateFile));
    app = await start(root, 'true', { APP_PIN: '', SECURITY_ALERT_PIN_FAIL_THRESHOLD: '1', SECURITY_WEBHOOK_URL: `http://127.0.0.1:${webhook.address().port}/alert` });
    const meta = await (await fetch(app.origin + '/api/meta')).json();
    assert.equal(meta.demo, true); assert.equal(meta.demoPin, '1234');
    assert.equal((await fetch(app.origin + '/api/years', { headers })).status, 401, 'Previous normal session is invalid');
    const demo = await login(app, '1234'); assert.equal(demo.status, 200);
    assert.equal((await login(app, '0000')).status, 401);
    await delay(100);
    assert.equal(webhookCalls, 0, 'Demo PIN failures never call configured security webhooks');
    const demoHeaders = { 'Content-Type': 'application/json', 'X-Mopay-Session': demo.sessionToken };
    const subscriptions = await fetch(app.origin + '/api/subscriptions', { headers: demoHeaders });
    assert.equal(subscriptions.status, 200);
    assert.deepEqual((await subscriptions.json()).subscriptions, []);
    const years = (await (await fetch(app.origin + '/api/years', { headers: demoHeaders })).json()).years;
    assert.equal(years.length, 2);
    for (const type of ['expense', 'income']) {
      const entries = (await (await fetch(`${app.origin}/api/entries?type=${type}&year=${years[1]}`, { headers: demoHeaders })).json()).entries;
      assert.ok(entries.length > 6);
    }
    const source = await fs.readFile(path.join(root, 'financeRoutes.js'), 'utf8');
    const routes = [...source.matchAll(/app\.(post|patch|delete|put)\('([^']+)'/g)]
      .map(([, method, route]) => [method.toUpperCase(), route.replace(/:[a-zA-Z]+/g, '1')])
      .filter(([, route]) => !['/api/pin/verify', '/api/pin/logout', '/api/export'].includes(route));
    const seeded = snapshot(config.demoFile);
    routes.push(['POST', '/api/subscriptions'], ['PATCH', '/api/subscriptions/1'], ['POST', '/api/subscriptions/1/archive'],
      ['DELETE', '/api/subscriptions/1']);
    for (const [method, route] of routes) {
      const response = await fetch(app.origin + route, { method, headers: demoHeaders, body: '{}' });
      assert.equal(response.status, 403, `${method} ${route}`);
      assert.equal((await response.json()).error, 'DEMO_READ_ONLY');
    }
    assert.deepEqual(snapshot(config.demoFile), seeded);
    const exported = await fetch(app.origin + '/api/export', { method: 'POST', headers: demoHeaders, body: JSON.stringify({ years }) });
    assert.equal(exported.status, 200); assert.ok((await exported.arrayBuffer()).byteLength > 1000);
    assert.deepEqual(snapshot(config.normalFile), before);
    const firstGeneration = readState(config.stateFile).generation;
    await app.stop();
    app = await start(root, 'true');
    assert.equal(readState(config.stateFile).generation, firstGeneration);
    assert.deepEqual(snapshot(config.demoFile), seeded);
    await app.stop();
    app = await start(root, '');
    assert.equal(readState(config.stateFile).phase, 'inactive');
    assert.equal((await login(app, '1234')).status, 401);
    const restored = await recoverSession(app, normal);
    assert.equal((await fetch(app.origin + '/api/years', { headers: restored })).status, 200);
    assert.deepEqual(snapshot(config.normalFile), before);
    const normalMeta = await (await fetch(app.origin + '/api/meta')).json();
    assert.equal(normalMeta.demo, false); assert.equal('demoPin' in normalMeta, false);
    await app.stop();
    app = await start(root, 'true');
    assert.notEqual(readState(config.stateFile).generation, firstGeneration);
    assert.deepEqual(snapshot(config.normalFile), before);
    await app.stop();
  } finally { if (app) await app.stop(); await new Promise(resolve => webhook.close(resolve)); await fs.rm(root, { recursive: true, force: true }); }
});

test('seed retries are atomic, freeze the generation clock and reject key mismatch', async () => {
  const { root, config } = await fixture();
  let db;
  try {
    const state = reserveGeneration(config, new Date(2026, 9, 8));
    assert.deepEqual(reserveGeneration(config, new Date(2027, 0, 1)), state);
    db = new Database(config.demoFile);
    db.exec(await fs.readFile(path.join(root, 'schema.sql'), 'utf8'));
    db.exec('CREATE TABLE meta (key TEXT PRIMARY KEY,value TEXT)');
    db.prepare('INSERT INTO meta VALUES(?,?)').run('demo_owner', 'mopay-demo-v1');
    assert.equal(seedDemo(db, state), true);
    assert.equal(seedDemo(db, state), false, 'Committed seed only needs state finalization');
    completeStartup(config, state);
    assert.deepEqual(db.prepare('SELECT year FROM years ORDER BY year').all().map(r => r.year), [2025, 2026]);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM entry_groups').get().n, 20);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM savings_goals').get().n, 4);
    assert.equal(db.prepare('PRAGMA foreign_key_check').all().length, 0);
    const entry = db.prepare('SELECT e.Jan,e.Nov FROM entries e JOIN years y ON y.id=e.year_id WHERE y.year=2026 LIMIT 1').get();
    assert.ok(entry.Jan.startsWith('enc:')); assert.ok(decryptToNumber(entry.Jan) > 0); assert.equal(decryptToNumber(entry.Nov), 0);
    const old = db.prepare('SELECT * FROM entries').all();
    completeStartup({ ...config, demo: false });
    const next = reserveGeneration(config, new Date(2027, 0, 1));
    db.exec("CREATE TRIGGER synthetic_seed_failure BEFORE INSERT ON entries BEGIN SELECT RAISE(ABORT, 'Synthetic seed failure'); END");
    assert.throws(() => seedDemo(db, next), /Synthetic seed failure/);
    assert.deepEqual(db.prepare('SELECT * FROM entries').all(), old, 'Old generation survives seed failure');
    db.exec('DROP TRIGGER synthetic_seed_failure');
    seedDemo(db, next);
    assert.deepEqual(db.prepare('SELECT year FROM years ORDER BY year').all().map(r => r.year), [2026, 2027]);
    db.prepare("UPDATE meta SET value='wrong' WHERE key='enc_key_fingerprint'").run();
    assert.throws(() => seedDemo(db, next), /key mismatch/);
  } finally { if (db) db.close(); await fs.rm(root, { recursive: true, force: true }); }
});

test('unowned database, aliases, corrupt state and failed normal startup fail safely', async () => {
  const { root, config } = await fixture();
  let app;
  try {
    const db = new Database(config.normalFile); db.exec('CREATE TABLE private_data(value TEXT)'); db.close();
    await fs.copyFile(config.normalFile, config.demoFile);
    reserveGeneration(config);
    await assert.rejects(start(root, 'true'), /not an owned/);
    await fs.unlink(config.demoFile);
    await fs.symlink(config.normalFile, config.demoFile);
    await assert.rejects(start(root, 'true'), /Unsafe demo/);
    await fs.unlink(config.demoFile);
    await fs.link(config.normalFile, config.demoFile);
    await assert.rejects(start(root, 'true'), /Unsafe demo/);
    await fs.unlink(config.demoFile);
    app = await start(root, 'true'); await app.stop();
    const active = readState(config.stateFile);
    await assert.rejects(start(root, 'false', { APP_ENC_KEY: '' }), /APP_ENC_KEY/);
    assert.equal(readState(config.stateFile).phase, 'active');
    await assert.rejects(start(root, 'false', { DB_FILE: config.demoFile }), /points to a demo/);
    await assert.rejects(start(root, 'true', { APP_ENC_KEY: randomBytes(32).toString('base64') }), /key mismatch/);
    await fs.writeFile(config.stateFile, '{broken');
    await assert.rejects(start(root, 'true'), /Fixture startup failed/);
    writeState(config.stateFile, active);
    await fs.unlink(config.demoFile);
    await assert.rejects(start(root, 'true'), /Active demo database is missing/);
  } finally { if (app) await app.stop(); await fs.rm(root, { recursive: true, force: true }); }
});

test('wrong encryption key blocks account login and cannot wipe existing data', async () => {
  const { root, config } = await fixture();
  let app;
  try {
    await seedLegacy(root, config);
    app = await start(root, 'false');
    const account = await activateLegacy(root, app);
    assert.equal((await fetch(app.origin + '/api/years', { headers: account.headers })).status, 200);
    const before = snapshot(config.normalFile);
    await app.stop();

    app = await start(root, 'false', { APP_ENC_KEY: randomBytes(32).toString('base64') });
    const guarded = await fetch(app.origin + '/api/account/login', {
      method: 'POST', headers: accountHeaders, body: JSON.stringify({ login: account.login, password: account.password }),
    });
    assert.equal(guarded.status, 503);
    assert.equal((await guarded.json()).error, 'ENCRYPTION_KEY_MISMATCH');
    const reset = await fetch(app.origin + '/api/encryption/reset', {
      method: 'POST', headers: account.headers, body: JSON.stringify({ confirm: true }),
    });
    assert.equal(reset.status, 401);
    assert.deepEqual(snapshot(config.normalFile), before);
    await app.stop();
    app = await start(root, 'false');
    const headers = await recoverSession(app, account);
    assert.equal((await fetch(app.origin + '/api/years', { headers })).status, 200);
    assert.deepEqual(snapshot(config.normalFile), before);
  } finally {
    if (app) await app.stop();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('startup upgrades an existing yearly Savings database and a restart retains the migrated goals', async () => {
  const { root, config } = await fixture();
  let app;
  try {
    const schema = await fs.readFile(path.join(root, 'schema.sql'), 'utf8');
    const db = new Database(config.normalFile);
    try {
      db.pragma('foreign_keys = ON');
      db.exec(schema.replace(
        'CREATE TABLE IF NOT EXISTS savings_goals (',
        'CREATE TABLE IF NOT EXISTS savings_goals (year_id INTEGER NOT NULL REFERENCES years(id),',
      ));
      db.exec('INSERT INTO years(id, year) VALUES (10, 2025), (11, 2026)');
      const addGoal = db.prepare('INSERT INTO savings_goals(id, year_id, name, target_value) VALUES (?, ?, ?, ?)');
      addGoal.run(4, 10, 'Synthetic goal', null);
      addGoal.run(8, 11, 'Synthetic goal', encryptNumber(250));
      db.prepare('INSERT INTO savings_items(id, goal_id, name, value) VALUES (?, ?, ?, ?)').run(17, 8, 'Synthetic withdrawal', encryptNumber(-25));
    } finally { db.close(); }

    let account;
    for (let startup = 0; startup < 2; startup += 1) {
      app = await start(root, 'false');
      const headers = startup === 0 ? (account = await activateLegacy(root, app)).headers : await recoverSession(app, account);
      const response = await fetch(app.origin + '/api/savings', { headers });
      assert.equal(response.status, 200);
      const { goals } = await response.json();
      assert.deepEqual(goals.map(({ id, targetValue, items }) => [id, targetValue, items.map(item => [item.id, item.value])]),
        [[4, null, []], [8, 250, [[17, -25]]]]);
      await app.stop();
      app = null;
    }
  } finally { if (app) await app.stop(); await fs.rm(root, { recursive: true, force: true }); }
});
