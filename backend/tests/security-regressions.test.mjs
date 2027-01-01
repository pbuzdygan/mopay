import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { spawn, execFileSync } from 'node:child_process';
import { generateSync } from 'otplib';
import { once } from 'node:events';
import { gzipSync } from 'node:zlib';
import { createSessionAuth } from '../auth.js';
import { createHash, randomBytes, randomInt } from 'node:crypto';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const backend = fileURLToPath(new URL('../', import.meta.url));
const require = createRequire(new URL('../package.json', import.meta.url));
const Database = require('better-sqlite3');
const ExcelJS = require('exceljs');
const JSZip = require('jszip');
let root, child, db, origin, token, tabProof, accountId, accountEnv;
let logs = '';
let entryId, targetGroupId, incomeGroupId, otherYearGroupId, goalId;
const delay = (ms) => new Promise(resolve => setTimeout(resolve, ms));

async function request(endpoint, { method = 'GET', body, raw, auth = true } = {}) {
  const headers = { 'X-Mopay-Request': '1' };
  if (auth && token) {
    headers.Cookie = token;
    headers['X-Mopay-Tab'] = tabProof;
    headers['X-Mopay-Account'] = accountId;
  }
  if (body !== undefined || raw !== undefined) headers['Content-Type'] = 'application/json';
  return fetch(origin + endpoint, {
    method, headers,
    body: raw ?? (body === undefined ? undefined : JSON.stringify(body)),
    signal: AbortSignal.timeout(5000),
  });
}

async function json(endpoint, options) {
  const response = await request(endpoint, options);
  return { status: response.status, body: await response.json() };
}

async function create(endpoint, body) {
  const result = await json(endpoint, { method: 'POST', body });
  assert.equal(result.status, 200);
  return result.body.id;
}

const entrySnapshot = () => db.prepare('SELECT * FROM entries ORDER BY id').all();
const savingsSnapshot = () => db.prepare('SELECT * FROM savings_items ORDER BY id').all();

async function assertAlive() {
  assert.equal(child.exitCode, null, 'Backend process remains alive');
  const response = await request('/health', { auth: false });
  assert.equal(response.status, 200);
  await response.arrayBuffer();
  assert.equal((await json('/api/years')).status, 200);
}

before(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'mopay-regression-'));
  for (const file of await fs.readdir(backend)) {
    if (/\.(js|sql)$/.test(file) || file === 'package.json') {
      await fs.copyFile(path.join(backend, file), path.join(root, file));
    }
  }
  await fs.symlink(path.join(backend, 'node_modules'), path.join(root, 'node_modules'));
  // Only the disposable copy's binding changes; real route/middleware code runs.
  const source = await fs.readFile(path.join(root, 'server.js'), 'utf8');
  assert.equal(source.split('app.listen(PORT,').length, 2);
  await fs.writeFile(path.join(root, 'server.js'), source.replace('app.listen(PORT,', "app.listen(PORT, '127.0.0.1',"));
  const workerSource = await fs.readFile(path.join(root, 'importWorker.js'), 'utf8');
  await fs.writeFile(path.join(root, 'importWorker.js'), `
import { existsSync, writeFileSync } from 'node:fs';
if (existsSync('./parse-timeout.flag')) await new Promise(resolve => setTimeout(resolve, 1000));
if (existsSync('./parse-delay.flag')) {
  writeFileSync('./parse-started.flag', 'started');
  await new Promise(resolve => setTimeout(resolve, 1000));
}
` + workerSource);
  const parserSource = await fs.readFile(path.join(root, 'importParser.js'), 'utf8');
  await fs.writeFile(path.join(root, 'importParser.js'),
    "import { existsSync as fixtureTimeout } from 'node:fs';\n" +
    parserSource.replace('timeoutMs = limits.timeoutMs', "timeoutMs = fixtureTimeout('./parse-timeout.flag') ? 50 : limits.timeoutMs"));

  // Inject dependency faults only in this fixture, retaining the real exporter
  // for successful downloads. The production server is never patched for faults.
  await fs.rename(path.join(root, 'export.js'), path.join(root, 'original-export.js'));
  await fs.writeFile(path.join(root, 'export.js'), `
import { readFileSync, existsSync } from 'node:fs';
import * as original from './original-export.js';
function fault(kind) {
  if (!existsSync('./download-fault.json')) return null;
  const value = JSON.parse(readFileSync('./download-fault.json', 'utf8'));
  return value.kind === kind ? value.mode : null;
}
async function workbook(kind, args) {
  const mode = fault(kind);
  if (mode === 'build') throw new Error('Synthetic workbook build failure');
  if (mode === 'busy') throw Object.assign(new Error('Synthetic lock'), { code: 'SQLITE_BUSY' });
  const wb = await original[kind](...args);
  if (mode === 'write' || mode === 'partial') {
    wb.xlsx.write = async (response) => {
      if (mode === 'partial') response.write('synthetic partial XLSX');
      throw new Error('Synthetic workbook write failure');
    };
  }
  return wb;
}
export const exportYearsToWorkbook = (...args) => workbook('exportYearsToWorkbook', args);
export const exportImportTemplateWorkbook = (...args) => workbook('exportImportTemplateWorkbook', args);
`);

  const listener = net.createServer();
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const port = listener.address().port;
  await new Promise(resolve => listener.close(resolve));
  origin = `http://127.0.0.1:${port}`;
  accountEnv = {
    PATH: process.env.PATH, NODE_ENV: 'production', PORT: String(port),
    APP_ACCOUNT_RATE_LIMIT_BURST: '32', APP_ACCOUNT_RATE_LIMIT_PER_MIN: '60',
    DB_FILE: path.join(root, 'fixture.sqlite'),
    APP_ENC_KEY: randomBytes(32).toString('base64'),
  };
  const existing = new Database(accountEnv.DB_FILE);
  existing.exec(await fs.readFile(path.join(root, 'schema.sql'), 'utf8'));
  existing.prepare('INSERT INTO years(year) VALUES (?)').run(1999);
  existing.close();
  const claim = execFileSync(process.execPath, ['account-admin.js', 'claim-legacy', 'fixture'], {
    cwd: root, env: accountEnv, encoding: 'utf8',
  });
  const activationCode = claim.match(/hours\): (\S+)/)[1];
  child = spawn(process.execPath, ['server.js'], {
    cwd: root,
    env: accountEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', data => { logs += data; });
  child.stderr.on('data', data => { logs += data; });
  let ready = false;
  for (let i = 0; i < 100; i++) {
    assert.equal(child.exitCode, null, 'Fixture starts without exiting');
    try {
      const response = await request('/health', { auth: false });
      ready = response.ok;
      await response.arrayBuffer();
    } catch (error) {
      if (error.cause?.code !== 'ECONNREFUSED') throw error;
    }
    if (ready) break;
    await delay(50);
  }
  assert.ok(ready, 'Loopback fixture becomes ready');
  const activation = await json('/api/account/activate', {
    method: 'POST', auth: false,
    body: { login: 'fixture', activationCode, password: randomBytes(24).toString('base64url') },
  });
  assert.equal(activation.status, 200);
  const verified = await request('/api/account/activate/verify', {
    method: 'POST', auth: false, body: {
      challenge: activation.body.challenge, code: generateSync({ secret: activation.body.secret }),
    },
  });
  assert.equal(verified.status, 200);
  token = verified.headers.get('set-cookie').split(';')[0];
  tabProof = verified.headers.get('x-mopay-tab');
  accountId = (await verified.json()).id;
  assert.ok(token);
  db = new Database(accountEnv.DB_FILE);
  assert.deepEqual((await json('/api/years')).body.years, [1999]);
  await create('/api/years', { year: 2026 });
  await create('/api/years', { year: 2027 });
  const sourceGroupId = await create('/api/entry-groups', { year: 2026, type: 'expense', name: 'Source' });
  targetGroupId = await create('/api/entry-groups', { year: 2026, type: 'expense', name: 'Target' });
  incomeGroupId = await create('/api/entry-groups', { year: 2026, type: 'income', name: 'Income' });
  otherYearGroupId = await create('/api/entry-groups', { year: 2027, type: 'expense', name: 'Other year' });
  entryId = await create('/api/entries', { year: 2026, type: 'expense', name: 'Synthetic entry', groupId: sourceGroupId });
  await create('/api/entries', { year: 2026, type: 'expense', name: 'Source neighbour', groupId: sourceGroupId });
  await create('/api/entries', { year: 2026, type: 'expense', name: 'Target neighbour', groupId: targetGroupId });
  goalId = await create('/api/savings', { year: 2026, name: 'Synthetic goal', targetValue: 100 });
}, { timeout: 15000 });

after(async () => {
  db?.close();
  if (child && child.exitCode === null && child.signalCode === null) {
    const exited = once(child, 'exit');
    child.kill('SIGTERM');
    await exited;
  }
  if (root) await fs.rm(root, { recursive: true, force: true });
  if (tabProof) assert.ok(!logs.includes(tabProof), 'Tab proofs are absent from server logs');
  if (token) assert.ok(!logs.includes(token), 'Session tokens are absent from server logs');
});

test('account sessions require the matching tab proof and session cookie', async () => {
  const headers = { 'X-Mopay-Request': '1', 'X-Mopay-Account': accountId };
  const withoutProof = { ...headers, Cookie: token };
  const wrongProof = { ...withoutProof, 'X-Mopay-Tab': randomBytes(32).toString('base64url') };
  const withoutCookie = { ...headers, 'X-Mopay-Tab': tabProof };
  for (const candidate of [withoutProof, wrongProof, withoutCookie]) {
    for (const endpoint of ['/api/account/session', '/api/years']) {
      const response = await fetch(origin + endpoint, { headers: candidate });
      assert.equal(response.status, 401);
      assert.equal(response.headers.get('x-mopay-tab'), null);
      await response.json();
    }
  }
  const logout = await fetch(origin + '/api/account/logout', { method: 'POST', headers: withoutProof });
  assert.equal(logout.status, 401);
  assert.equal(logout.headers.get('set-cookie'), null);
  await logout.json();
  assert.equal((await json('/api/account/session')).status, 200);

  const staleLogout = await fetch(origin + '/api/account/logout', {
    method: 'POST', headers: { ...headers, Cookie: token.replace(/=.*/, '=stale') },
  });
  assert.equal(staleLogout.status, 200);
  assert.match(staleLogout.headers.get('set-cookie'), /Expires=Thu, 01 Jan 1970/);
  await staleLogout.json();
});

test('protected changed routes deny anonymous requests before parsing', async () => {
  const beforeEntries = entrySnapshot();
  const beforeSavings = savingsSnapshot();
  for (const [endpoint, method] of [
    ['/api/export', 'POST'], ['/api/import/template', 'GET'],
    ['/api/import', 'POST'], ['/api/import/validate', 'POST'],
    [`/api/entries/${entryId}`, 'PATCH'], [`/api/savings/${goalId}/items`, 'POST'],
  ]) {
    const result = await json(endpoint, { method, auth: false, ...(method === 'GET' ? {} : { raw: '{' }) });
    assert.equal(result.status, 401);
  }
  assert.deepEqual(entrySnapshot(), beforeEntries);
  assert.deepEqual(savingsSnapshot(), beforeSavings);
});

test('active sessions expire at the absolute deadline and can all be revoked', (context) => {
  context.mock.timers.enable({ apis: ['Date'], now: 0 });
  const auth = createSessionAuth();
  const request = (sessionToken) => ({ get: (name) => name === 'x-mopay-session' ? sessionToken : undefined });
  const old = auth.createSession();
  context.mock.timers.tick(6 * 60 * 60_000);
  assert.equal(auth.authorizeRequest(request(old)).ok, true);
  const recent = auth.createSession();
  context.mock.timers.tick(6 * 60 * 60_000);
  assert.equal(auth.authorizeRequest(request(old)).ok, false);
  assert.equal(auth.authorizeRequest(request(recent)).ok, true);
  auth.revokeAllSessions();
  assert.equal(auth.authorizeRequest(request(recent)).ok, false);
});

test('account login rejects compressed request bodies and stays healthy', async () => {
  const response = await fetch(origin + '/api/account/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip', 'X-Mopay-Request': '1' },
    body: gzipSync(JSON.stringify({ login: 'fixture' })),
    signal: AbortSignal.timeout(5000),
  });
  assert.equal(response.status, 415);
  assert.equal((await response.json()).error, 'UNSUPPORTED_ENCODING');
  assert.equal((await request('/health', { auth: false })).status, 200);
});

test('account sign-in rejects an insecure LAN browser origin before processing credentials', async () => {
  const response = await fetch(origin + '/api/account/login', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json', 'X-Mopay-Request': '1',
      Origin: 'http://192.0.2.1:8010',
    },
    body: '{',
  });
  assert.equal(response.status, 403);
  assert.equal((await response.json()).error, 'HTTPS_REQUIRED');
  assert.equal(response.headers.get('set-cookie'), null);
});

test('malformed and bounded export inputs return 400 without terminating backend', async () => {
  for (const body of [undefined, {}, { years: [], savings: false, subscriptions: false }, { years: '2026' }, { years: [2026], savings: 'no' },
    ...[{}, null, '2026', true, 2026.5, 999, 10000].map(year => ({ years: [year] })),
    { years: Array(101).fill(2026) },
  ]) {
    assert.equal((await json('/api/export', { method: 'POST', body })).status, 400);
  }
  assert.deepEqual(await json('/api/export', { method: 'POST', raw: '{' }), {
    status: 400, body: { ok: false, error: 'INVALID_JSON' },
  });
  await assertAlive();
});

test('oversized ledger and Savings exports return 413 and release the export slot', async () => {
  const year = 2048;
  await create('/api/years', { year });
  const { id: budgetYear } = db.prepare('SELECT id FROM years WHERE year = ?').get(year);
  const budgetGoal = await create('/api/savings', { name: 'Synthetic export budget' });
  db.transaction(() => {
    db.prepare(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<3000)
                INSERT INTO entries(owner_id,type,name,year_id) SELECT 'legacy', 'income', 'Synthetic entry ' || i, ? FROM n`).run(budgetYear);
    db.prepare(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<7000)
                INSERT INTO savings_items(owner_id,goal_id,value) SELECT 'legacy', ?, 0 FROM n`).run(budgetGoal);
  })();
  try {
    for (const body of [
      { years: [year], savings: false, subscriptions: false },
      { years: [], savings: true, subscriptions: false },
    ]) {
      const response = await request('/api/export', { method: 'POST', body });
      assert.equal(response.status, 413);
      assert.equal(response.headers.get('content-disposition'), null);
      assert.equal((await response.json()).error, 'EXPORT_LIMIT_EXCEEDED');
    }
    const smaller = await request('/api/export', {
      method: 'POST', body: { years: [2026], savings: false, subscriptions: false },
    });
    assert.equal(smaller.status, 200);
    assert.match(smaller.headers.get('content-disposition'), /mopay_export.xlsx/);
    await smaller.arrayBuffer();
    await assertAlive();
  } finally {
    assert.equal((await json('/api/savings/' + budgetGoal, { method: 'DELETE' })).status, 200);
    assert.equal((await json('/api/years', { method: 'DELETE', body: { years: [year] } })).status, 200);
  }
});

test('export deduplicates valid years and the XLSX template leaves sample amounts blank', async () => {
  const response = await request('/api/export', { method: 'POST', body: { years: Array(100).fill(2026) } });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-disposition'), /mopay_export.xlsx/);
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(Buffer.from(await response.arrayBuffer()));
  assert.deepEqual(workbook.worksheets.map(sheet => sheet.name), ['2026', 'Savings', 'Subscriptions']);
  const template = await request('/api/import/template');
  assert.equal(template.status, 200);
  assert.match(template.headers.get('content-disposition'), /mopay_import_template.xlsx/);
  const templateWorkbook = new ExcelJS.Workbook();
  await templateWorkbook.xlsx.load(Buffer.from(await template.arrayBuffer()));
  assert.deepEqual(templateWorkbook.worksheets.map(sheet => sheet.name), ['YYYY', 'Savings', 'Subscriptions']);
  for (const file of [workbook, templateWorkbook]) {
    const savings = file.getWorksheet('Savings');
    assert.equal(savings.getCell('D3').value, 'Target');
    assert.equal(savings.getCell('F3').value, 'Amount');
  }
  const yearSheet = templateWorkbook.worksheets[0];
  const examples = yearSheet.getRows(1, yearSheet.rowCount)
    .filter(row => /^Example (Ungrouped )?(Income|Expense)$/.test(row.getCell(1).text));
  assert.equal(examples.length, 4);
  for (const row of examples) {
    const months = Array.from({ length: 12 }, (_, index) => row.getCell(index + 2).value);
    assert.deepEqual(months, Array(12).fill(null), row.getCell(1).text);
  }
  yearSheet.name = '2028';
  const data = Buffer.from(await templateWorkbook.xlsx.writeBuffer()).toString('base64');
  const validated = await json('/api/import/validate', {
    method: 'POST', body: { name: 'mopay_import_template.xlsx', data },
  });
  assert.equal(validated.status, 200);
  assert.deepEqual(validated.body.years, [{ year: 2028, exists: false, incomes: 2, expenses: 2, groups: 2 }]);
  assert.match(validated.body.warnings[0].message, /template example rows will be imported/);
});

test('template without example group imports ungrouped rows; structure errors name the cell', async () => {
  const template = await request('/api/import/template');
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(Buffer.from(await template.arrayBuffer()));
  const sheet = workbook.worksheets[0];
  const rowOf = (text, from = 1) => {
    for (let row = from; row <= sheet.rowCount; row++) if (sheet.getCell(row, 1).value === text) return row;
    throw new Error(text);
  };
  // Delete "Group: Example name" with its example entry in both sections, as a user would.
  sheet.spliceRows(rowOf('Group: Example name'), 2);
  sheet.spliceRows(rowOf('Group: Example name'), 2);
  const income = sheet.getRow(rowOf('Example Ungrouped Income'));
  income.getCell(1).value = 'Salary';
  income.getCell(2).value = 4200;
  income.getCell(4).value = 0;
  const expense = sheet.getRow(rowOf('Example Ungrouped Expense'));
  expense.getCell(1).value = 'Rent';
  expense.getCell(3).value = '1 250,50';
  const encode = async () => Buffer.from(await workbook.xlsx.writeBuffer()).toString('base64');

  // Unrenamed sheet: a precise, bounded issue instead of a generic failure.
  const unrenamed = await json('/api/import/validate', { method: 'POST', body: { name: 'mopay_import_template.xlsx', data: await encode() } });
  assert.equal(unrenamed.status, 400);
  assert.equal(unrenamed.body.error, 'INVALID_TEMPLATE');
  assert.deepEqual(unrenamed.body.issues, [{ sheet: 'YYYY', message: 'rename sheet "YYYY" to the year it contains, for example 2026' }]);

  sheet.name = '2031';
  const body = { name: 'mopay_import_template (1).xlsx', data: await encode(), importYears: [2031], overwriteYears: [] };
  const validated = await json('/api/import/validate', { method: 'POST', body });
  assert.equal(validated.status, 200);
  assert.deepEqual(validated.body.years, [{ year: 2031, exists: false, incomes: 1, expenses: 1, groups: 0 }]);
  const imported = await json('/api/import', { method: 'POST', body });
  assert.equal(imported.status, 200);
  assert.deepEqual(imported.body.imported, [2031]);
  const incomes = (await json('/api/entries?type=income&year=2031')).body.entries;
  assert.deepEqual(incomes.map(entry => [entry.name, entry.groupId, entry.Jan, entry.Feb, entry.Mar]), [['Salary', null, 4200, null, 0]]);
  const expenses = (await json('/api/entries?type=expense&year=2031')).body.entries;
  assert.deepEqual(expenses.map(entry => [entry.name, entry.groupId, entry.Feb]), [['Rent', null, 1250.5]]);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM entry_groups g JOIN years y ON y.id=g.year_id WHERE y.year=2031").get().n, 0);

  // Invalid amount: rejected before any write, with the offending cell.
  sheet.name = '2032';
  expense.getCell(4).value = '12 zł';
  const rejected = await json('/api/import', { method: 'POST', body: { ...body, data: await encode(), importYears: [2032] } });
  assert.equal(rejected.status, 400);
  assert.equal(rejected.body.issues[0].cell, `D${expense.number}`);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM years WHERE year=2032').get().n, 0);
  assert.equal((await json('/api/import/validate', { method: 'POST', body: { ...body, name: 'budget.csv' } })).body.error, 'INVALID_NAME');
});

test('download build/write failures return safe errors; partial streams abort without crashing', async () => {
  for (const [kind, endpoint, options] of [
    ['exportYearsToWorkbook', '/api/export', { method: 'POST', body: { years: [2026] } }],
    ['exportImportTemplateWorkbook', '/api/import/template', {}],
  ]) {
    for (const mode of ['build', 'write', 'busy', 'partial']) {
      await fs.writeFile(path.join(root, 'download-fault.json'), JSON.stringify({ kind, mode }));
      try {
        if (mode === 'partial') {
          await assert.rejects(async () => {
            const response = await request(endpoint, options);
            await response.arrayBuffer();
          }, /terminated|fetch failed/);
        } else {
          const result = await json(endpoint, options);
          assert.equal(result.status, mode === 'busy' ? 503 : 500);
          if (mode !== 'busy') assert.deepEqual(result.body, { ok: false, error: 'INTERNAL_ERROR' });
          assert.ok(!JSON.stringify(result.body).includes('Synthetic'));
        }
        await assertAlive();
      } finally {
        await fs.unlink(path.join(root, 'download-fault.json'));
      }
    }
  }
});

test('invalid entry fields and incompatible groups leave all rows and order unchanged', async () => {
  for (const fields of [{ name: 123 }, { name: ' ' }, { comment: {} }, { sort_index: -1 }, { Jan: 'Infinity' }]) {
    const before = entrySnapshot();
    const result = await json(`/api/entries/${entryId}`, { method: 'PATCH', body: { groupId: targetGroupId, ...fields } });
    assert.equal(result.status, 400);
    assert.deepEqual(entrySnapshot(), before);
  }
  for (const groupId of [incomeGroupId, otherYearGroupId, 999999]) {
    const before = entrySnapshot();
    assert.equal((await json(`/api/entries/${entryId}`, { method: 'PATCH', body: { groupId, name: 'Changed' } })).status, 404);
    assert.deepEqual(entrySnapshot(), before);
  }
});

test('database failure rolls back group, normalized neighbour order and fields', async () => {
  // Leave intentional gaps so group normalization would visibly alter neighbours.
  db.prepare('UPDATE entries SET sort_index=id * 10').run();
  const before = entrySnapshot();
  db.exec(`CREATE TRIGGER fixture_reject_name BEFORE UPDATE OF name ON entries
    WHEN NEW.name='Synthetic database failure'
    BEGIN SELECT RAISE(ABORT, 'Synthetic transaction failure'); END`);
  try {
    const result = await json(`/api/entries/${entryId}`, {
      method: 'PATCH', body: { groupId: targetGroupId, name: 'Synthetic database failure', Jan: 10 },
    });
    assert.deepEqual(result, { status: 500, body: { ok: false, error: 'INTERNAL_ERROR' } });
    assert.deepEqual(entrySnapshot(), before);
    await assertAlive();
  } finally {
    db.exec('DROP TRIGGER fixture_reject_name');
  }
});

test('valid entry patch moves, normalizes, saves encrypted amount and can ungroup', async () => {
  const result = await json(`/api/entries/${entryId}`, {
    method: 'PATCH', body: { groupId: targetGroupId, name: ' Renamed ', comment: ' Note ', Jan: 123.45 },
  });
  assert.deepEqual(result, { status: 200, body: { ok: true, updated: 1 } });
  const entries = (await json('/api/entries?type=expense&year=2026')).body.entries;
  const entry = entries.find(row => row.id === entryId);
  assert.equal(entry.groupId, targetGroupId);
  assert.equal(entry.name, 'Renamed');
  assert.equal(entry.comment, 'Note');
  assert.equal(entry.Jan, 123.45);
  assert.match(String(db.prepare('SELECT Jan FROM entries WHERE id=?').get(entryId).Jan), /^enc:/);
  const targetOrder = db.prepare('SELECT sort_index FROM entries WHERE group_id=? ORDER BY sort_index').all(targetGroupId);
  assert.deepEqual(targetOrder.map(row => row.sort_index), [1, 2]);
  const ungroup = await json(`/api/entries/${entryId}`, { method: 'PATCH', body: { group_id: null } });
  assert.deepEqual(ungroup, { status: 200, body: { ok: true, updated: 1 } });
  assert.equal(db.prepare('SELECT group_id FROM entries WHERE id=?').get(entryId).group_id, null);
  assert.equal((await json(`/api/entries/${entryId}`, { method: 'PATCH', body: {} })).status, 400);
  assert.equal((await json(`/api/entries/${entryId}`, { method: 'PATCH', body: { groupId: null } })).status, 400);
});

test('non-finite savings creation/update cannot write; finite amounts retain their values', async () => {
  for (const value of ['Infinity', '-Infinity', '1e309', 'NaN', 'invalid']) {
    const before = savingsSnapshot();
    assert.equal((await json(`/api/savings/${goalId}/items`, { method: 'POST', body: { name: 'Invalid', value } })).status, 400);
    assert.deepEqual(savingsSnapshot(), before);
  }
  // A JSON numeric exponent can also decode to Infinity on the server.
  const before = savingsSnapshot();
  assert.equal((await json(`/api/savings/${goalId}/items`, { method: 'POST', raw: '{"value":1e309}' })).status, 400);
  assert.deepEqual(savingsSnapshot(), before);
  for (const value of [0, -12.5, 125.75, '25.5']) {
    const id = await create(`/api/savings/${goalId}/items`, { name: 'Valid', value });
    const goals = (await json('/api/savings?year=2026')).body.goals;
    assert.equal(goals.find(goal => goal.id === goalId).items.find(item => item.id === id).value, Number(value));
    assert.match(String(db.prepare('SELECT value FROM savings_items WHERE id=?').get(id).value), /^enc:/);
    const unchanged = savingsSnapshot();
    assert.equal((await json(`/api/savings/items/${id}`, { method: 'PATCH', body: { name: 'Invalid update', value: 'Infinity' } })).status, 400);
    assert.deepEqual(savingsSnapshot(), unchanged);
    assert.equal((await json(`/api/savings/items/${id}`, { method: 'PATCH', body: { value: -3.5 } })).status, 200);
    const updated = (await json('/api/savings?year=2026')).body.goals.find(goal => goal.id === goalId);
    assert.equal(updated.items.find(item => item.id === id).value, -3.5);
  }
});

async function importFixture() {
  const response = await request('/api/import/template');
  assert.equal(response.status, 200);
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(Buffer.from(await response.arrayBuffer()));
  workbook.worksheets[0].name = '2028';
  return Buffer.from(await workbook.xlsx.writeBuffer());
}

test('both import endpoints reject excess expanded data without changing existing rows', async () => {
  const zip = await JSZip.loadAsync(await importFixture());
  zip.file('xl/media/padding.bin', Buffer.alloc(4 * 1024 * 1024 + 1, 65));
  const buffer = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
  const before = entrySnapshot();
  const years = db.prepare('SELECT * FROM years ORDER BY id').all();
  for (const endpoint of ['/api/import/validate', '/api/import']) {
    const result = await json(endpoint, {
      method: 'POST', body: { name: 'mopay_import_template.xlsx', data: buffer.toString('base64'), overwriteYears: [2026] },
    });
    assert.equal(result.status, 413);
    assert.equal(result.body.error, 'IMPORT_LIMIT_EXCEEDED');
    assert.deepEqual(entrySnapshot(), before);
    assert.deepEqual(db.prepare('SELECT * FROM years ORDER BY id').all(), years);
  }
  await assertAlive();
});

test('validation and import share admission; health remains responsive and slot recovers', async () => {
  const data = (await importFixture()).toString('base64');
  const body = { name: 'mopay_import_template.xlsx', data };
  await fs.writeFile(path.join(root, 'parse-delay.flag'), 'delay');
  let first;
  try {
    first = json('/api/import/validate', { method: 'POST', body });
    let started = false;
    for (let i = 0; i < 100; i++) {
      try {
        await fs.access(path.join(root, 'parse-started.flag'));
        started = true;
        break;
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
      await delay(10);
    }
    assert.ok(started, 'Fixture signals that worker has started');
    for (const endpoint of ['/api/import/validate', '/api/import']) {
      const response = await request(endpoint, { method: 'POST', body });
      assert.equal(response.status, 429);
      assert.equal(response.headers.get('retry-after'), '1');
      assert.equal((await response.json()).error, 'IMPORT_BUSY');
    }
    await assertAlive();
    assert.equal((await first).status, 200);
  } finally {
    if (first) await first;
    await fs.unlink(path.join(root, 'parse-delay.flag'));
  }
  assert.equal((await json('/api/import/validate', { method: 'POST', body })).status, 200);
});

test('import deadlines return controlled errors without writes and allow a later import', async () => {
  const data = (await importFixture()).toString('base64');
  const body = { name: 'mopay_import_template.xlsx', data, importYears: [2028] };
  const before = entrySnapshot();
  await fs.writeFile(path.join(root, 'parse-timeout.flag'), 'short fixture deadline');
  try {
    for (const endpoint of ['/api/import/validate', '/api/import']) {
      const result = await json(endpoint, { method: 'POST', body });
      assert.equal(result.status, 408);
      assert.equal(result.body.error, 'IMPORT_TIMEOUT');
      assert.deepEqual(entrySnapshot(), before);
      await assertAlive();
    }
  } finally {
    await fs.unlink(path.join(root, 'parse-timeout.flag'));
  }
  assert.equal((await json('/api/import/validate', { method: 'POST', body })).status, 200);
});

test('normal import, duplicate handling, selection and explicit overwrite remain compatible', async () => {
  const data = (await importFixture()).toString('base64');
  const body = { name: 'mopay_import_template.xlsx', data, importYears: [2028] };
  const imported = await json('/api/import', { method: 'POST', body });
  assert.equal(imported.status, 200);
  assert.deepEqual(imported.body.imported, [2028]);
  const semanticEntries = async () => {
    const rows = [];
    for (const type of ['income', 'expense']) {
      const response = await json(`/api/entries?year=2028&type=${type}`);
      rows.push(...response.body.entries.map(({ id, groupId, ...fields }) => fields));
    }
    return rows;
  };
  const originalValues = await semanticEntries();
  const before = entrySnapshot();
  const duplicate = await json('/api/import', { method: 'POST', body });
  assert.equal(duplicate.status, 400);
  assert.equal(duplicate.body.error, 'OVERWRITE_REQUIRED');
  assert.deepEqual(entrySnapshot(), before);
  const replacement = { ...body, overwriteYears: [2028] };
  const preview = await json('/api/import/validate', { method: 'POST', body });
  assert.equal(preview.status, 200);
  assert.match(preview.body.replacementRevisions[2028], /^[a-f0-9]{64}$/);
  const missingPreview = await json('/api/import', { method: 'POST', body: replacement });
  assert.equal(missingPreview.status, 409);
  assert.equal(missingPreview.body.error, 'IMPORT_PREVIEW_STALE');
  assert.deepEqual(entrySnapshot(), before);
  const yearId = db.prepare('SELECT id FROM years WHERE year = 2028').get().id;
  const importedId = before.find(row => row.year_id === yearId).id;
  assert.equal((await json(`/api/entries/${importedId}`, {
    method: 'PATCH', body: { name: 'Synthetic local edit', Jan: 999 },
  })).status, 200);
  const edited = entrySnapshot();
  const stale = await json('/api/import', { method: 'POST', body: { ...replacement, replacementRevisions: preview.body.replacementRevisions } });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.error, 'IMPORT_PREVIEW_STALE');
  assert.deepEqual(entrySnapshot(), edited);
  const refreshed = await json('/api/import/validate', { method: 'POST', body });
  const overwritten = await json('/api/import', { method: 'POST', body: { ...replacement, replacementRevisions: refreshed.body.replacementRevisions } });
  assert.equal(overwritten.status, 200);
  assert.deepEqual(overwritten.body.overwritten, [2028]);
  assert.deepEqual(await semanticEntries(), originalValues);
  assert.deepEqual(entrySnapshot().filter(row => row.year_id === 1), before.filter(row => row.year_id === 1));
  const afterOverwrite = entrySnapshot();
  const skipped = await json('/api/import', { method: 'POST', body: { ...body, importYears: [] } });
  assert.equal(skipped.status, 200);
  assert.deepEqual(skipped.body.skipped, [2028]);
  assert.deepEqual(entrySnapshot(), afterOverwrite);
});

test('subscriptions validate input, encrypt prices, project dates and survive working-year operations', async () => {
  const trial = {
    name: 'Synthetic trial', kind: 'trial', cycleMonths: 1, priceMinor: null, startOn: '2040-01-02',
    trialEndsOn: '2040-01-15', firstChargeOn: '2040-01-16', cancelBy: '2040-01-14', manageUrl: 'https://example.test/account', notes: 'Synthetic note',
  };
  const paid = {
    name: 'Synthetic paid plan', kind: 'paid', cycleMonths: 1, priceMinor: 0, startOn: '2039-01-31', firstChargeOn: '2039-01-31',
  };
  const post = (body, auth = true) => json('/api/subscriptions', { method: 'POST', body, auth });
  const list = (month) => json(`/api/subscriptions?month=${month}`);
  assert.equal((await json('/api/subscriptions', { auth: false })).status, 401);
  assert.equal((await post(trial, false)).status, 401);
  assert.equal((await list('2040-13')).status, 400);
  for (const fields of [
    { name: ' ' }, { name: 'a\nb' }, { cycleMonths: '1' }, { priceMinor: -1 }, { priceMinor: 0.1 }, { priceMinor: '0' },
    { currency: 'XYZ' }, { currency: null }, { currency: 'JPY', priceMinor: 1000001 },
    { manageUrl: 'javascript:example' }, { manageUrl: 'https://user@example.test' }, { cancelBy: null },
    { cancelBy: '2040-01-17' }, { startOn: '2039-02-29' }, { trialEndsOn: '2040-01-17' },
  ]) assert.equal((await post({ ...trial, ...fields })).status, 400);
  assert.equal((await post({ ...paid, priceMinor: null })).status, 400);
  assert.equal((await list('2040-01')).body.subscriptions.length, 0);

  const paidResult = await post(paid);
  const trialResult = await post({ ...trial, currency: 'EUR' });
  assert.equal(paidResult.status, 201);
  assert.equal(trialResult.status, 201);
  const paidId = paidResult.body.id;
  const trialId = trialResult.body.id;
  assert.match(db.prepare('SELECT price_minor FROM subscriptions WHERE id=?').get(paidId).price_minor, /^enc:/);
  const january = (await list('2040-01')).body;
  assert.equal(january.subscriptions.find(item => item.id === paidId).priceMinor, 0);
  assert.equal(january.subscriptions.find(item => item.id === paidId).currency, 'PLN');
  assert.equal(january.subscriptions.find(item => item.id === trialId).priceMinor, null);
  assert.equal(january.subscriptions.find(item => item.id === trialId).currency, 'EUR');
  assert.deepEqual(january.events.filter(event => event.subscriptionId === trialId).map(({ date, kind }) => [date, kind]), [
    ['2040-01-14', 'cancel'], ['2040-01-15', 'trial-end'], ['2040-01-16', 'possible-charge'],
  ]);
  for (const [month, date] of [['2039-02', '2039-02-28'], ['2040-02', '2040-02-29'], ['2040-03', '2040-03-31']]) {
    assert.deepEqual((await list(month)).body.events, [{ subscriptionId: paidId, kind: 'charge', date }]);
  }
  const patch = (id, body) => json(`/api/subscriptions/${id}`, { method: 'PATCH', body });
  assert.equal((await patch('1.5', paid)).status, 400);
  assert.equal((await patch(90000, paid)).status, 404);
  assert.equal((await patch(trialId, { ...trial, kind: 'paid', priceMinor: 1299, trialEndsOn: null, cancelBy: null })).status, 200);
  const february = (await list('2040-02')).body;
  assert.equal(february.subscriptions.find(item => item.id === trialId).currency, 'EUR');
  assert.ok(february.events.some(event =>
    event.subscriptionId === trialId && event.kind === 'charge' && event.date === '2040-02-16'));

  await create('/api/years', { year: 2045, basedOnYear: 2026 });
  assert.equal((await json('/api/years', { method: 'DELETE', body: { years: [2045] } })).status, 200);
  assert.equal((await list('2040-02')).body.subscriptions.length, 2);
  const archive = () => json(`/api/subscriptions/${trialId}/archive`, { method: 'POST' });
  assert.equal((await archive()).status, 200);
  assert.equal((await archive()).status, 200);
  const archived = (await list('2099-02')).body;
  assert.equal(archived.subscriptions.find(item => item.id === trialId).cancelledOn, archived.today);
  assert.ok(!archived.events.some(event => event.subscriptionId === trialId));
  assert.equal((await patch(trialId, paid)).status, 409);

  const expired = await post({ ...trial, startOn: '2000-01-02', firstChargeOn: '2000-01-16', cancelBy: '2000-01-14', trialEndsOn: null });
  assert.deepEqual((await list('2040-02')).body.subscriptions.find(item => item.id === expired.body.id).nextAction,
    { kind: 'review', date: '2000-01-14' });
});

test('deleting active and archived subscriptions needs a session and removes only the selected records', async () => {
  const created = await json('/api/subscriptions', { method: 'POST', body: {
    name: 'Temporary subscription', kind: 'paid', cycleMonths: 1, priceMinor: 750,
    startOn: '2040-08-03', firstChargeOn: '2040-08-03',
  } });
  assert.equal(created.status, 201);
  const id = created.body.id;
  const remove = (value, auth = true) => json(`/api/subscriptions/${value}`, { method: 'DELETE', auth });
  const calendar = () => json('/api/subscriptions?month=2040-08');
  const before = (await calendar()).body;
  assert.ok(before.events.some(event => event.subscriptionId === id));
  assert.equal((await remove(id, false)).status, 401);
  assert.equal((await remove('1.5')).status, 400);
  assert.equal((await remove('9007199254740992')).status, 400);
  assert.deepEqual((await calendar()).body, before);

  assert.equal((await remove(id)).status, 200);
  assert.equal((await remove(id)).status, 404);
  const after = (await calendar()).body;
  assert.deepEqual(after.subscriptions, before.subscriptions.filter(item => item.id !== id));
  assert.deepEqual(after.events, before.events.filter(event => event.subscriptionId !== id));

  const archived = before.subscriptions.find(item => item.cancelledOn);
  assert.ok(archived);
  assert.equal((await remove(archived.id)).status, 200);
  assert.deepEqual((await calendar()).body.subscriptions, after.subscriptions.filter(item => item.id !== archived.id));
});

test('year creation can copy ledger structure atomically with blank months and fresh IDs', async () => {
  const addYear = (body, options) => json('/api/years', { method: 'POST', body, ...options });
  const ledger = async (year, type) => ({
    groups: (await json(`/api/entry-groups?year=${year}&type=${type}`)).body.groups,
    entries: (await json(`/api/entries?year=${year}&type=${type}`)).body.entries,
  });
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Decm'];
  await create('/api/years', { year: 2040 });
  for (const type of ['expense', 'income']) {
    assert.deepEqual(await ledger(2040, type), { groups: [], entries: [] });
    const groupId = await create('/api/entry-groups', { year: 2040, type, name: 'Monthly' });
    await create('/api/entry-groups', { year: 2040, type, name: 'Occasional' });
    const id = await create('/api/entries', { year: 2040, type, name: 'Regular', groupId });
    const [newEntry] = (await ledger(2040, type)).entries;
    assert.deepEqual(months.map(month => newEntry[month]), months.map(() => null));
    assert.equal((await json(`/api/entries/${id}`, {
      method: 'PATCH', body: { Jan: 123, Feb: 0, Dec: -456, comment: 'Synthetic comment' },
    })).status, 200);
    await create('/api/tags', { entryId: id, month: 'Jan', color: 'green', text: 'Synthetic tag note' });
    await create('/api/entries', { year: 2040, type, name: 'Miscellaneous' });
  }
  const savingsId = await create('/api/savings', { name: 'Synthetic goal', targetValue: 100 });

  const payload = { year: 2041, basedOnYear: 2040 };
  assert.equal((await addYear(payload, { auth: false })).status, 401);
  for (const basedOnYear of [null, '2040', 2040.5, {}, 10000]) {
    assert.equal((await addYear({ ...payload, basedOnYear })).status, 400);
  }
  assert.equal((await addYear({ ...payload, basedOnYear: 2099 })).status, 404);
  const snapshot = () => ({
    years: db.prepare('SELECT * FROM years ORDER BY id').all(),
    groups: db.prepare('SELECT * FROM entry_groups ORDER BY id').all(),
    entries: entrySnapshot(),
  });
  const before = snapshot();
  db.exec(`CREATE TRIGGER reject_blank_fixture_entry BEFORE INSERT ON entries
           WHEN NEW.Jan IS NULL AND NEW.name = 'Miscellaneous'
           BEGIN SELECT RAISE(ABORT, 'Synthetic copy failure'); END`);
  try {
    assert.equal((await addYear(payload)).status, 500);
    assert.deepEqual(snapshot(), before, 'A partial copy rolls back the year, groups and entries');
  } finally {
    db.exec('DROP TRIGGER reject_blank_fixture_entry');
  }

  assert.equal((await addYear(payload)).status, 200);
  const copied = snapshot();
  assert.equal((await addYear(payload)).status, 409);
  assert.deepEqual(snapshot(), copied);
  for (const type of ['expense', 'income']) {
    const source = await ledger(2040, type);
    const target = await ledger(2041, type);
    assert.deepEqual(target.groups.map(({ id, ...fields }) => fields), source.groups.map(({ id, ...fields }) => fields));
    const groupIds = new Map(source.groups.map((group, index) => {
      assert.notEqual(group.id, target.groups[index].id);
      return [group.id, target.groups[index].id];
    }));
    assert.equal(source.entries[0].Jan, 123);
    assert.equal(source.entries[0].Feb, 0);
    assert.equal(source.entries[0].Decm, -456);
    assert.equal(source.entries[0].comment, 'Synthetic comment');
    assert.deepEqual(target.entries.map(({ id, ...fields }) => fields), source.entries.map(({ id, groupId, ...fields }, index) => {
      assert.notEqual(id, target.entries[index].id);
      return { ...fields, groupId: groupIds.get(groupId) ?? null, ...Object.fromEntries(months.map(month => [month, null])) };
    }));
  }
  assert.equal((await json('/api/tags?year=2040')).body.tags.length, 2);
  assert.deepEqual((await json('/api/tags?year=2041')).body.tags, []);
  const globalSavings = (await json('/api/savings')).body.goals;
  assert.ok(globalSavings.some(goal => goal.id === savingsId));
  assert.deepEqual((await json('/api/savings?year=2041')).body.goals, globalSavings);
});

test('browser security headers cover healthy, denied, malformed and static responses', async () => {
  const { browserSecurityHeaders } = await import('../browserSecurity.js');
  await fs.mkdir(path.join(root, 'public'), { recursive: true });
  await fs.writeFile(path.join(root, 'public', 'index.html'), '<!doctype html><title>Synthetic UI</title>');
  await fs.writeFile(path.join(root, 'public', 'fixture.js'), '/* synthetic asset */');
  for (const [endpoint, options, status] of [
    ['/health', { auth: false }, 200],
    ['/api/meta', { auth: false }, 200],
    ['/api/years', { auth: false }, 401],
    ['/api/account/login', { auth: false, method: 'POST', raw: '{' }, 400],
    ['/', { auth: false }, 200],
    ['/fixture.js', { auth: false }, 200],
    ['/client-side-route', { auth: false }, 200],
  ]) {
    const response = await request(endpoint, options);
    assert.equal(response.status, status, endpoint);
    for (const [name, value] of Object.entries(browserSecurityHeaders)) {
      assert.equal(response.headers.get(name), value, `${endpoint}: ${name}`);
    }
    if (endpoint.startsWith('/api/')) assert.equal(response.headers.get('cache-control'), 'no-store');
    await response.arrayBuffer();
  }
});

test('XLSX restores ledger, Savings and Subscriptions independently and rolls back a failed replacement', async () => {
  const year = 2045;
  await create('/api/years', { year });
  const groupId = await create('/api/entry-groups', { year, type: 'income', name: 'Synthetic group' });
  const id = await create('/api/entries', { year, type: 'income', name: 'Total', groupId });
  assert.equal((await json(`/api/entries/${id}`, { method: 'PATCH', body: { Jan: 0, Dec: -12.34, comment: 'Synthetic comment' } })).status, 200);
  await create('/api/tags', { entryId: id, month: 'Jan', color: 'none', text: 'Synthetic note' });

  const savingsId = await create('/api/savings', { name: 'Synthetic workbook goal', targetValue: null });
  await create('/api/savings', { name: 'Synthetic workbook goal', targetValue: 0 });
  await create(`/api/savings/${savingsId}/items`, { name: 'Withdrawal', value: -7.25 });
  await create(`/api/savings/${savingsId}/items`, { value: 0 });
  const trial = await json('/api/subscriptions', { method: 'POST', body: {
    name: 'Workbook trial', kind: 'trial', cycleMonths: 3, startOn: '2099-01-03',
    cancelBy: '2099-01-28', manageUrl: 'https://example.test/account', notes: 'Synthetic trial',
  } });
  assert.equal(trial.status, 201);
  assert.equal((await json(`/api/subscriptions/${trial.body.id}/archive`, { method: 'POST' })).status, 200);
  const paid = await json('/api/subscriptions', { method: 'POST', body: {
    name: 'Workbook paid', kind: 'paid', cycleMonths: 12, startOn: '2000-01-01',
    firstChargeOn: '2000-01-31', priceMinor: 871, currency: 'JPY',
  } });
  assert.equal(paid.status, 201);
  // Simulate a deadline which passed after it was saved.
  db.prepare("UPDATE subscriptions SET cancel_by = '2000-01-29' WHERE id = ?").run(paid.body.id);

  const getSavings = async () => (await json('/api/savings')).body.goals.map(({ id, sortIndex, items, ...goal }) => ({
    ...goal, items: items.map(({ name, value }) => ({ name, value })),
  }));
  const getSubscriptions = async () =>
    (await json('/api/subscriptions')).body.subscriptions.map(({ id, nextAction, ...subscription }) => subscription);
  const savingsBefore = await getSavings();
  const subsBefore = await getSubscriptions();
  const exportResult = await request('/api/export', { method: 'POST', body: { years: [year] } });
  assert.equal(exportResult.status, 200);
  assert.equal(exportResult.headers.get('cache-control'), 'no-store');
  const edited = new ExcelJS.Workbook();
  await edited.xlsx.load(Buffer.from(await exportResult.arrayBuffer()));
  const ledger = edited.getWorksheet(String(year));
  assert.equal(ledger.columnCount, 14);
  const rows = ledger.getRows(1, ledger.rowCount);
  for (const section of ['Incomes', 'Expenses']) {
    const title = rows.find(row => row.getCell(1).value === section);
    assert.ok(title);
    assert.ok(!title.values.some(value => typeof value === 'number'));
    assert.equal(ledger.getCell(title.number + 1, 14).value, 'Comment');
  }
  assert.equal(edited.getWorksheet('Savings').getCell('A1').value, 'Mopay Savings');
  assert.equal(edited.getWorksheet('Subscriptions').getCell('A1').value, 'Mopay Subscriptions');
  // Insert entries using only the visible ledger fields, then append one to Expenses.
  const appendedIncome = ['Expenses', 152.5, null, 0, '0', '-'];
  appendedIncome[13] = 'Added in Excel';
  const incomeRow = ledger.getRows(1, ledger.rowCount).find(row => row.getCell(1).value === 'Total');
  assert.ok(incomeRow);
  ledger.insertRow(incomeRow.number + 1, appendedIncome);
  ledger.addRow(['Group: Groceries', -9]);
  const data = Buffer.from(await edited.xlsx.writeBuffer()).toString('base64');
  const payload = { name: 'workbook.xlsx', data };
  const preview = await json('/api/import/validate', { method: 'POST', body: payload });
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  assert.deepEqual(preview.body.years, [{ year, exists: true, incomes: 2, expenses: 1, groups: 1 }]);
  assert.equal(preview.body.collections.savings.count, savingsBefore.length);
  assert.equal(preview.body.collections.subscriptions.count, subsBefore.length);

  const conflict = await json('/api/import', {
    method: 'POST', body: { ...payload, importYears: [], collections: { savings: 'add' } },
  });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body.existing.savings, savingsBefore.length);
  assert.deepEqual(await getSavings(), savingsBefore);

  const overwriteYear = await json('/api/import', {
    method: 'POST', body: { ...payload, importYears: [year], overwriteYears: [year], collections: {}, replacementRevisions: preview.body.replacementRevisions },
  });
  assert.equal(overwriteYear.status, 200, JSON.stringify(overwriteYear.body));
  const incomes = (await json(`/api/entries?type=income&year=${year}`)).body.entries;
  const income = incomes.find(entry => entry.name === 'Total');
  assert.deepEqual([income.comment, income.Jan, income.Feb, income.Decm], ['Synthetic comment', 0, null, -12.34]);
  const added = incomes.find(entry => entry.name === 'Expenses');
  assert.deepEqual([added.comment, added.Jan, added.Feb, added.Mar, added.Apr, added.May, added.groupId],
    ['Added in Excel', 152.5, null, 0, 0, null, income.groupId]);
  const [expense] = (await json(`/api/entries?type=expense&year=${year}`)).body.entries;
  assert.deepEqual([expense.name, expense.Jan, expense.groupId], ['Group: Groceries', -9, null]);
  const [tag] = (await json(`/api/tags?year=${year}`)).body.tags;
  assert.deepEqual([tag.color, tag.text], ['none', 'Synthetic note']);
  assert.deepEqual(await getSavings(), savingsBefore);
  assert.deepEqual(await getSubscriptions(), subsBefore);

  assert.equal((await json('/api/years', { method: 'DELETE', body: { years: [year] } })).status, 200);
  assert.deepEqual(await getSavings(), savingsBefore);
  assert.deepEqual(await getSubscriptions(), subsBefore);

  const mixedImport = {
    ...payload, importYears: [year], collections: { savings: 'replace', subscriptions: 'replace' },
    replacementRevisions: preview.body.replacementRevisions,
  };
  db.exec(`CREATE TRIGGER reject_workbook_paid BEFORE INSERT ON subscriptions WHEN NEW.name = 'Workbook paid'
    BEGIN SELECT RAISE(ABORT, 'Synthetic subscription insert failure'); END`);
  try {
    assert.equal((await json('/api/import', { method: 'POST', body: mixedImport })).status, 400);
    assert.deepEqual(await getSavings(), savingsBefore);
    assert.deepEqual(await getSubscriptions(), subsBefore);
    assert.ok(!(await json('/api/years')).body.years.includes(year));
  } finally {
    db.exec('DROP TRIGGER reject_workbook_paid');
  }

  const onlyGlobals = await request('/api/export', { method: 'POST', body: { years: [], savings: true, subscriptions: true } });
  assert.equal(onlyGlobals.status, 200);
  const globalsPayload = { ...payload, data: Buffer.from(await onlyGlobals.arrayBuffer()).toString('base64') };
  const globalPreview = await json('/api/import/validate', { method: 'POST', body: globalsPayload });
  assert.equal(globalPreview.status, 200);
  assert.deepEqual(globalPreview.body.years, []);
  db.transaction(() => {
    db.exec('DELETE FROM savings_items; DELETE FROM savings_goals; DELETE FROM subscriptions');
  })();
  const restored = await json('/api/import', {
    method: 'POST', body: { ...globalsPayload, importYears: [], collections: { savings: 'add', subscriptions: 'add' } },
  });
  assert.equal(restored.status, 200, JSON.stringify(restored.body));
  assert.deepEqual(restored.body.collections, { savings: savingsBefore.length, subscriptions: subsBefore.length });
  assert.deepEqual(await getSavings(), savingsBefore);
  assert.deepEqual(await getSubscriptions(), subsBefore);
  assert.ok(!(await json('/api/years')).body.years.includes(year));
  assert.ok(db.prepare('SELECT price_minor FROM subscriptions WHERE name = ?').get('Workbook paid').price_minor.startsWith('enc:'));

  const savingsRows = () => db.prepare('SELECT * FROM savings_goals ORDER BY sort_index, id').all();
  const subscriptionRows = () => db.prepare('SELECT * FROM subscriptions ORDER BY id').all();
  const replaceOrAppend = async (collections) => {
    const refreshed = await json('/api/import/validate', { method: 'POST', body: globalsPayload });
    assert.equal(refreshed.status, 200);
    return json('/api/import', {
      method: 'POST', body: { ...globalsPayload, importYears: [], collections, replacementRevisions: refreshed.body.replacementRevisions },
    });
  };
  const originalGoals = savingsRows();
  const appendSavings = await replaceOrAppend({ savings: 'append', subscriptions: 'replace' });
  assert.equal(appendSavings.status, 200, JSON.stringify(appendSavings.body));
  assert.deepEqual(savingsRows().slice(0, originalGoals.length), originalGoals);
  assert.deepEqual(await getSavings(), [...savingsBefore, ...savingsBefore]);
  assert.deepEqual(await getSubscriptions(), subsBefore);

  const originalSubscriptions = subscriptionRows();
  const appendSubscriptions = await replaceOrAppend({ savings: 'replace', subscriptions: 'append' });
  assert.equal(appendSubscriptions.status, 200, JSON.stringify(appendSubscriptions.body));
  assert.deepEqual(subscriptionRows().slice(0, originalSubscriptions.length), originalSubscriptions);
  assert.deepEqual(await getSavings(), savingsBefore);
  assert.deepEqual(await getSubscriptions(), [...subsBefore, ...subsBefore]);

  const limit = globalPreview.body.collections.subscriptions.limit;
  assert.equal(limit, 500);
  const fillSubscriptions = db.prepare(`INSERT INTO subscriptions (owner_id, name, kind, cycle_months, start_on, notes, cancelled_on)
    VALUES ('legacy', 'Archived fixture', 'trial', 1, '2026-01-01', '', '2026-01-02')`);
  db.transaction(() => {
    const remaining = limit - subscriptionRows().length;
    for (let i = 0; i < remaining; i += 1) fillSubscriptions.run();
  })();
  const beforeCapacityFailure = { savings: savingsRows(), subscriptions: subscriptionRows() };
  const atCapacity = await replaceOrAppend({ savings: 'replace', subscriptions: 'append' });
  assert.equal(atCapacity.status, 409);
  assert.equal(atCapacity.body.error, 'SUBSCRIPTION_LIMIT');
  assert.equal(atCapacity.body.existing, limit);
  assert.deepEqual(savingsRows(), beforeCapacityFailure.savings);
  assert.deepEqual(subscriptionRows(), beforeCapacityFailure.subscriptions);

  const replaceAtCapacity = await replaceOrAppend({ savings: 'skip', subscriptions: 'replace' });
  assert.equal(replaceAtCapacity.status, 200, JSON.stringify(replaceAtCapacity.body));
  assert.deepEqual(await getSubscriptions(), subsBefore);
  assert.deepEqual(savingsRows(), beforeCapacityFailure.savings);
});

test('a change to a selected XLSX replacement aborts the entire import until it is reviewed again', async () => {
  const year = 2046;
  await create('/api/years', { year });
  const entry = await create('/api/entries', { type: 'expense', year, name: 'Synthetic ledger row' });
  await create('/api/tags', { entryId: entry, month: 'Jan', color: 'none', text: 'Original tag' });
  const goal = await create('/api/savings', { name: 'Synthetic revision goal' });
  const item = await create(`/api/savings/${goal}/items`, { name: 'Original item', value: 1 });
  const workbook = await request('/api/export', { method: 'POST', body: { years: [year] } });
  assert.equal(workbook.status, 200);
  const file = { name: 'revision.xlsx', data: Buffer.from(await workbook.arrayBuffer()).toString('base64') };
  const preview = async () => {
    const response = await json('/api/import/validate', { method: 'POST', body: file });
    assert.equal(response.status, 200);
    return response.body.replacementRevisions;
  };
  const replace = (replacementRevisions, overrides = {}) => json('/api/import', { method: 'POST', body: {
    ...file, overwriteYears: [year], importYears: [year], collections: { savings: 'replace', subscriptions: 'replace' },
    replacementRevisions, ...overrides,
  } });
  const snapshot = () => ({
    entries: entrySnapshot(), items: savingsSnapshot(),
    tags: db.prepare('SELECT * FROM entry_tags ORDER BY id').all(),
    subscriptions: db.prepare('SELECT * FROM subscriptions ORDER BY id').all(),
  });
  const assertStale = async (revisions, overrides) => {
    const before = snapshot();
    const response = await replace(revisions, overrides);
    assert.equal(response.status, 409);
    assert.equal(response.body.error, 'IMPORT_PREVIEW_STALE');
    assert.deepEqual(snapshot(), before);
  };

  let revisions = await preview();
  assert.equal((await replace({ savings: 'invalid' })).status, 400);
  const edited = new ExcelJS.Workbook();
  await edited.xlsx.load(Buffer.from(file.data, 'base64'));
  const sheet = edited.getWorksheet(String(year));
  sheet.getRows(1, sheet.rowCount).find(row => row.getCell(1).value === 'Synthetic ledger row').getCell(1).value = 'Edited workbook';
  await assertStale(revisions, { data: Buffer.from(await edited.xlsx.writeBuffer()).toString('base64') });

  assert.equal((await json(`/api/savings/items/${item}`, { method: 'PATCH', body: { name: 'Changed item' } })).status, 200);
  await assertStale(revisions);
  revisions = await preview();
  await create('/api/tags', { entryId: entry, month: 'Jan', color: 'none', text: 'Changed tag' });
  await assertStale(revisions);
  revisions = await preview();
  db.prepare("UPDATE subscriptions SET notes = 'Changed notes' WHERE id = (SELECT MIN(id) FROM subscriptions)").run();
  await assertStale(revisions);
  revisions = await preview();

  await create('/api/years', { year: 2047 });
  const unrelated = await create('/api/entries', { type: 'expense', year: 2047, name: 'Unrelated edit' });
  const refreshed = await replace(revisions);
  assert.equal(refreshed.status, 200, JSON.stringify(refreshed.body));
  assert.deepEqual(refreshed.body.overwritten, [year]);
  assert.deepEqual(Object.keys(refreshed.body.collections), ['savings', 'subscriptions']);
  assert.ok(entrySnapshot().some(row => row.id === unrelated));
  await assertStale(revisions);
});

test('account activation, MFA, revocation and XLSX replacement respect the account boundary', async () => {
  const anonymous = (endpoint, body) => request(endpoint, { method: 'POST', body, auth: false });
  async function accountCall(session, endpoint, method = 'GET', body, extraHeaders = {}) {
    const response = await fetch(origin + endpoint, {
      method,
      headers: {
        'X-Mopay-Request': '1', 'X-Mopay-Account': session.id, Cookie: session.cookie, 'X-Mopay-Tab': session.tabProof,
        'Content-Type': 'application/json', ...extraHeaders,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  }
  async function activate(login, activationCode) {
    const password = randomBytes(24).toString('base64url');
    const start = await anonymous('/api/account/activate', { login, activationCode, password });
    assert.equal(start.status, 200);
    const { challenge, secret } = await start.json();
    const previousCode = generateSync({ secret, epoch: Math.floor(Date.now() / 1000) - 30 });
    const finish = await anonymous('/api/account/activate/verify', { challenge, code: previousCode });
    assert.equal(finish.status, 200);
    const setCookie = finish.headers.get('set-cookie');
    assert.match(setCookie, /HttpOnly/);
    assert.match(setCookie, /Secure/);
    assert.match(setCookie, /SameSite=Strict/);
    return { ...await finish.json(), cookie: setCookie.split(';')[0], tabProof: finish.headers.get('x-mopay-tab'), challenge, password, secret };
  }

  const bootstrap = execFileSync(process.execPath, ['account-admin.js', 'bootstrap', 'operator'], {
    cwd: root, env: accountEnv, encoding: 'utf8',
  }).match(/hours\): (\S+)/)[1];
  const admin = await activate('operator', bootstrap);
  assert.equal(admin.role, 'admin');
  assert.equal((await accountCall(admin, '/api/years')).status, 403);
  const created = await accountCall(admin, '/api/account/users', 'POST', { login: 'other-user' });
  assert.equal(created.status, 201);
  const other = await activate('other-user', created.body.activationCode);
  assert.equal(other.role, 'user');
  assert.equal((await accountCall(other, '/api/account/users')).status, 403);
  assert.equal((await accountCall(other, '/api/years', 'GET', undefined, { 'X-Mopay-Account': accountId })).status, 401);
  assert.equal((await accountCall(other, '/api/years', 'POST', { year: 2091 }, { 'Sec-Fetch-Site': 'cross-site' })).status, 403);
  assert.deepEqual((await accountCall(other, '/api/years')).body.years, []);
  assert.equal((await accountCall(other, '/api/years', 'POST', { year: 2026 })).status, 200);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM years WHERE year = 2026').get().count, 2);
  const ownYear = db.prepare('SELECT id FROM years WHERE owner_id = ? AND year = 2026').get(other.id).id;
  assert.throws(() => db.prepare(`INSERT INTO entries (owner_id, type, name, year_id, group_id)
    VALUES (?, 'expense', 'Synthetic invalid link', ?, ?)`).run(other.id, ownYear, targetGroupId), /FOREIGN KEY/);
  const firstEntries = entrySnapshot();
  const foreignUpdate = await accountCall(other, `/api/entries/${entryId}`, 'PATCH', { name: 'Cross-account' });
  assert.equal(foreignUpdate.body.updated, 0);
  assert.deepEqual(entrySnapshot(), firstEntries);
  assert.equal((await accountCall(other, '/api/savings', 'POST', { name: 'Disposable savings', targetValue: 25 })).status, 200);

  const firstSavings = (await json('/api/savings')).body.goals;
  const book = new ExcelJS.Workbook();
  const savings = book.addWorksheet('Savings');
  savings.addRow(['Mopay Savings']);
  savings.addRow([]);
  savings.addRow(['Row type', 'Goal key', 'Goal name', 'Target', 'Item name', 'Amount']);
  savings.addRow(['Goal', '1', 'Other account goal', 500]);
  const upload = { name: 'isolation.xlsx', data: Buffer.from(await book.xlsx.writeBuffer()).toString('base64') };
  const preview = await accountCall(other, '/api/import/validate', 'POST', upload);
  assert.equal(preview.status, 200);
  assert.equal(preview.body.collections.savings.existing, 1);
  const replacement = await accountCall(other, '/api/import', 'POST', {
    ...upload, collections: { savings: 'replace', subscriptions: 'skip' },
    replacementRevisions: preview.body.replacementRevisions,
  });
  assert.equal(replacement.status, 200);
  assert.equal((await accountCall(other, '/api/savings')).body.goals[0].name, 'Other account goal');
  assert.deepEqual((await json('/api/savings')).body.goals, firstSavings);
  const download = await fetch(origin + '/api/export', {
    method: 'POST',
    headers: {
      Cookie: other.cookie, 'X-Mopay-Tab': other.tabProof, 'X-Mopay-Account': other.id, 'X-Mopay-Request': '1',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ years: [], savings: true, subscriptions: false }),
  });
  assert.equal(download.status, 200);
  const output = new ExcelJS.Workbook();
  await output.xlsx.load(await download.arrayBuffer());
  const rows = output.getWorksheet('Savings').getSheetValues().flat(2);
  assert.ok(rows.includes('Other account goal'));
  assert.ok(firstSavings.every(goal => !rows.includes(goal.name)));

  const login = await anonymous('/api/account/login', { login: other.login, password: other.password });
  assert.equal(login.status, 200);
  assert.equal(login.headers.get('set-cookie'), null);
  const { challenge } = await login.json();
  assert.equal((await anonymous('/api/account/login/verify', {
    challenge, code: generateSync({ secret: other.secret, epoch: Math.floor(Date.now() / 1000) - 30 }),
  })).status, 401, 'Previously consumed TOTP time step is rejected');
  const loginFinish = await anonymous('/api/account/login/verify', { challenge, code: other.recoveryCodes[0] });
  assert.equal(loginFinish.status, 200);
  const secondSession = { ...other, cookie: loginFinish.headers.get('set-cookie').split(';')[0], tabProof: loginFinish.headers.get('x-mopay-tab') };
  assert.equal((await accountCall(admin, `/api/account/users/${other.id}/access`, 'POST', { action: 'block' })).status, 200);
  assert.equal((await accountCall(other, '/api/years')).status, 401);
  assert.equal((await accountCall(secondSession, '/api/years')).status, 401);
  assert.equal((await accountCall(admin, `/api/account/users/${other.id}/access`, 'POST', { action: 'unblock' })).status, 200);
  assert.equal((await accountCall(other, '/api/years')).status, 401);

  const next = await anonymous('/api/account/login', { login: other.login, password: other.password });
  assert.equal(next.status, 200);
  const nextChallenge = (await next.json()).challenge;
  assert.equal((await anonymous('/api/account/login/verify', {
    challenge: nextChallenge, code: other.recoveryCodes[0],
  })).status, 401, 'Consumed recovery codes cannot be reused');
  const finalLogin = await anonymous('/api/account/login/verify', { challenge: nextChallenge, code: other.recoveryCodes[1] });
  assert.equal(finalLogin.status, 200);
  const lastSession = { ...other, cookie: finalLogin.headers.get('set-cookie').split(';')[0], tabProof: finalLogin.headers.get('x-mopay-tab') };
  assert.equal((await accountCall(lastSession, '/api/account/session', 'DELETE', { confirm: other.login })).status, 403);
  assert.equal((await accountCall(lastSession, '/api/account/reauthenticate', 'POST', {
    password: other.password, code: other.recoveryCodes[2],
  })).status, 200);
  assert.equal((await accountCall(lastSession, '/api/account/session', 'DELETE', { confirm: other.login })).status, 200);
  assert.equal((await accountCall(lastSession, '/api/years')).status, 401);
  assert.equal(db.prepare('SELECT 1 FROM ledger_owners WHERE id = ?').get(other.id), undefined);
  assert.equal(db.prepare('SELECT 1 FROM accounts WHERE id = ?').get(other.id), undefined);
  assert.equal(db.prepare('SELECT 1 FROM savings_goals WHERE owner_id = ?').get(other.id), undefined);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM years WHERE year = 2026').get().count, 1);
  assert.equal((await json('/api/years')).status, 200);
});

test('host recovery preserves the account and ledger, and the last backup code grants MFA replacement only', async () => {
  const post = (path, body, session) => fetch(origin + '/api/account' + path, {
    method: 'POST',
    headers: {
      'X-Mopay-Request': '1', 'Content-Type': 'application/json',
      ...(session && { Cookie: session.cookie, 'X-Mopay-Tab': session.tabProof, 'X-Mopay-Account': session.id }),
    },
    body: JSON.stringify(body),
  });
  const issue = (login, mode) => execFileSync(process.execPath, ['account-admin.js', 'recover-account', login, mode], {
    cwd: root, env: accountEnv, encoding: 'utf8',
  }).match(/minutes\): (\S+)/)[1];
  const password = randomBytes(24).toString('base64url');
  const staleCode = issue('fixture', 'full');
  const full = issue('fixture', 'full');
  const fullInput = { login: 'fixture', mode: 'full', recoveryCode: full, password };
  assert.equal((await json('/api/years')).status, 401, 'Host recovery invalidates existing sessions in the running process');
  assert.equal((await post('/recover', { ...fullInput, recoveryCode: staleCode })).status, 401);
  const started = await post('/recover', fullInput);
  assert.equal(started.status, 200);
  const { challenge, secret } = await started.json();
  const completed = await post('/recover/verify', {
    challenge, code: generateSync({ secret, epoch: Math.floor(Date.now() / 1000) - 30 }),
  });
  assert.equal(completed.status, 200);
  const recovered = await completed.json();
  assert.equal(recovered.id, accountId);
  assert.equal(recovered.recoveryCodes.length, 10);
  const newPassword = randomBytes(24).toString('base64url');
  const expiredCode = issue('fixture', 'password');
  db.prepare('UPDATE account_recovery_requests SET expires_at = 0 WHERE account_id = ?').run(accountId);
  const reset = recoveryCode => post('/recover', { login: 'fixture', mode: 'password', recoveryCode, password: newPassword });
  assert.equal((await reset(expiredCode)).status, 401);
  const passwordCode = issue('fixture', 'password');
  const next = await reset(passwordCode);
  assert.equal(next.status, 200);
  const nextChallenge = (await next.json()).challenge;
  const changed = await post('/recover/verify', { challenge: nextChallenge, code: generateSync({ secret }) });
  assert.equal(changed.status, 200);
  assert.deepEqual((await changed.json()).recoveryCodes, []);
  const replay = await reset(passwordCode);
  assert.equal(replay.status, 401);
  const codeHash = createHash('sha256').update(recovered.recoveryCodes[0]).digest('hex');
  db.prepare('DELETE FROM account_recovery_codes WHERE account_id = ? AND code_hash != ?').run(accountId, codeHash);
  const login = await post('/login', { login: 'fixture', password: newPassword });
  assert.equal(login.status, 200);
  const signedIn = await post('/login/verify', {
    challenge: (await login.json()).challenge, code: recovered.recoveryCodes[0],
  });
  assert.equal(signedIn.status, 200);
  token = signedIn.headers.get('set-cookie').split(';')[0];
  tabProof = signedIn.headers.get('x-mopay-tab');
  const session = { id: accountId, cookie: token, tabProof };
  assert.ok((await json('/api/years')).body.years.includes(1999));
  assert.equal((await post('/password', { password }, session)).status, 403);
  const replacement = await post('/mfa', {}, session);
  assert.equal(replacement.status, 200, 'The last backup code unlocks authenticator replacement');
  const setup = await replacement.json();
  assert.equal((await post('/mfa/verify', {
    challenge: setup.challenge, code: generateSync({ secret: setup.secret }),
  }, session)).status, 200);
});
