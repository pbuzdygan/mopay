// Executed only in a disposable --network none container with /data on tmpfs.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
const require = createRequire('/app/package.json');
const Database = require('better-sqlite3');
const key = randomBytes(32).toString('base64');
const { generateSync } = require('otplib');
const password = randomBytes(24).toString('base64url');
const accountHeaders = { 'X-Mopay-Request': '1' };
let child;
const stop = async () => { if (child && child.exitCode === null && child.signalCode === null) { child.kill('SIGTERM'); await once(child, 'exit'); } };
async function start(demo) {
  await stop();
  child = spawn('/usr/local/bin/docker-entrypoint.sh', ['node', 'server.js'], { cwd: '/app', env: { ...process.env, APP_DEMO: demo, APP_ENC_KEY: key, PORT: '8010', SECURITY_WEBHOOK_URL: '' }, stdio: ['ignore', 'pipe', 'pipe'] });
  let logs = '';
  child.stdout.on('data', chunk => { logs += chunk; });
  child.stderr.on('data', chunk => { logs += chunk; });
  for (let i = 0; i < 150 && child.exitCode === null; i++) {
    if (logs.includes('Mopay app listening')) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error('Disposable image app failed to start: ' + logs);
}
const call = async (route, token, method = 'GET', body, extra = {}) => fetch('http://127.0.0.1:8010' + route, { method, headers: { 'Content-Type': 'application/json', ...extra, ...(token ? { 'X-Mopay-Session': token } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
const login = async value => (await (await call('/api/pin/verify', null, 'POST', { pin: value })).json()).sessionToken;
const normalSnapshot = () => {
  const db = new Database('/data/mopay.sqlite', { readonly: true });
  try { return { years: db.prepare('SELECT * FROM years').all(), accounts: db.prepare('SELECT id, login, status FROM accounts').all() }; }
  finally { db.close(); }
};
try {
  assert.notEqual(process.getuid(), 0);
  const legacy = new Database('/data/mopay.sqlite');
  legacy.exec(fs.readFileSync('/app/schema.sql', 'utf8'));
  legacy.prepare('INSERT INTO years(year) VALUES (?)').run(2020);
  legacy.close();
  await start('false');
  const activationCode = execFileSync(process.execPath, ['/app/account-admin.js', 'claim-legacy', 'fixture'], {
    env: { ...process.env, DB_FILE: '/data/mopay.sqlite', APP_DEMO: 'false' }, encoding: 'utf8',
  }).match(/hours\): (\S+)/)[1];
  const activation = await call('/api/account/activate', null, 'POST',
    { login: 'fixture', activationCode, password }, accountHeaders);
  assert.equal(activation.status, 200);
  const { challenge, secret } = await activation.json();
  const verified = await call('/api/account/activate/verify', null, 'POST',
    { challenge, code: generateSync({ secret }) }, accountHeaders);
  assert.equal(verified.status, 200);
  const account = await verified.json();
  const normalHeaders = {
    ...accountHeaders,
    'X-Mopay-Account': account.id,
    Cookie: verified.headers.get('set-cookie').split(';')[0],
    'X-Mopay-Tab': verified.headers.get('x-mopay-tab'),
  };
  assert.deepEqual((await (await call('/api/years', null, 'GET', undefined, normalHeaders)).json()).years, [2020]);
  await stop();
  const before = normalSnapshot();
  // Demo must start even when the inactive normal database is not writable.
  fs.chmodSync('/data/mopay.sqlite', 0o400);
  await start('true');
  const demoToken = await login('1234');
  assert.ok(demoToken);
  const years = (await (await call('/api/years', demoToken)).json()).years;
  assert.equal(years.length, 2);
  assert.equal((await call('/api/years', demoToken, 'POST', { year: 2020 })).status, 403);
  assert.equal((await call('/api/years', null, 'GET', undefined, normalHeaders)).status, 401);
  assert.equal((await (await call('/api/meta')).json()).demo, true);
  const first = JSON.parse(fs.readFileSync('/data/mopay.demo.state.json')).generation;
  for (const file of ['/data/mopay.demo.sqlite', '/data/mopay.demo.state.json']) assert.equal(fs.statSync(file).uid, process.getuid());
  assert.deepEqual(normalSnapshot(), before);
  await start('true');
  assert.equal(JSON.parse(fs.readFileSync('/data/mopay.demo.state.json')).generation, first);
  fs.chmodSync('/data/mopay.sqlite', 0o600);
  await start('false');
  const signedIn = await call('/api/account/login', null, 'POST', { login: 'fixture', password }, accountHeaders);
  assert.equal(signedIn.status, 200);
  const next = await signedIn.json();
  const restored = await call('/api/account/login/verify', null, 'POST',
    { challenge: next.challenge, code: account.recoveryCodes[0] }, accountHeaders);
  assert.equal(restored.status, 200);
  assert.deepEqual(normalSnapshot(), before);
  assert.equal(JSON.parse(fs.readFileSync('/data/mopay.demo.state.json')).phase, 'inactive');
  await start('true');
  assert.notEqual(JSON.parse(fs.readFileSync('/data/mopay.demo.state.json')).generation, first);
  assert.deepEqual(normalSnapshot(), before);
  console.log('PASS');
} finally { await stop(); }
