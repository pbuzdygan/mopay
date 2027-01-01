import Database from '../../backend/node_modules/better-sqlite3/lib/index.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import { once } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import { chromium, dist, serveAsset, ui } from './ui-helpers.mjs';
import { generateSync } from '../../backend/node_modules/otplib/dist/index.js';
import { randomBytes } from 'node:crypto';

test('desktop admin and mobile user activate, sign in with MFA and manage access', { timeout: 60_000 }, async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mopay-accounts-ui-'));
  const backend = path.resolve(import.meta.dirname, '../../backend');
  let child;
  let browser;
  try {
    for (const file of await fs.readdir(backend)) {
      if (/\.(js|sql)$/.test(file) || file === 'package.json') {
        await fs.copyFile(path.join(backend, file), path.join(root, file));
      }
    }
    await fs.symlink(path.join(backend, 'node_modules'), path.join(root, 'node_modules'));
    await fs.symlink(dist, path.join(root, 'public'));
    const source = await fs.readFile(path.join(root, 'server.js'), 'utf8');
    await fs.writeFile(path.join(root, 'server.js'), source.replace('app.listen(PORT,', "app.listen(PORT, '127.0.0.1',"));
    const env = {
      PATH: process.env.PATH, NODE_ENV: 'production', APP_DEMO: 'false', PORT: '0',
      APP_ACCOUNT_RATE_LIMIT_BURST: '40', APP_ACCOUNT_RATE_LIMIT_PER_MIN: '60',
      DB_FILE: path.join(root, 'mopay.sqlite'), APP_ENC_KEY: randomBytes(32).toString('base64'),
    };
    const previous = new Database(env.DB_FILE);
    previous.exec(await fs.readFile(path.join(backend, 'schema.sql'), 'utf8'));
    previous.prepare('INSERT INTO years(year) VALUES (?)').run(2024);
    previous.close();
    const bootstrap = execFileSync(process.execPath, ['account-admin.js', 'bootstrap', 'fixture-admin'], {
      env, cwd: root, encoding: 'utf8',
    }).match(/hours\): (\S+)/)[1];
    let logs = '';
    child = spawn(process.execPath, ['server.js'], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.on('data', chunk => { logs += chunk; });
    child.stderr.on('data', chunk => { logs += chunk; });
    for (let i = 0; i < 250 && child.exitCode === null && !logs.includes('Mopay app listening on :'); i++) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    const port = logs.match(/Mopay app listening on :(\d+)/)?.[1];
    assert.ok(port, 'Disposable startup succeeds');
    const origin = `http://127.0.0.1:${port}`;
    browser = await chromium.launch();
    const admin = await browser.newPage({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });
    const userContext = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, serviceWorkers: 'block' });
    let user = await userContext.newPage();
    const errors = [];
    async function monitor(page) {
      await page.route('**/*', route => route.request().url().startsWith(origin + '/') ? route.continue() : route.abort());
      page.on('pageerror', error => errors.push(error.message));
    }
    await Promise.all([monitor(admin), monitor(user)]);

    async function tabHeaders(page) {
      const proof = await page.evaluate(() => sessionStorage.getItem('mopay-tab'));
      assert.match(proof, /^[A-Za-z0-9_-]{43}$/);
      return { 'X-Mopay-Request': '1', 'X-Mopay-Tab': proof };
    }

    async function activate(page, login, code) {
      const password = randomBytes(24).toString('base64url');
      await page.goto(origin);
      const banner = page.locator('.account-brand');
      await banner.waitFor();
      assert.ok(await banner.evaluate(async image => {
        await image.decode();
        return image.getBoundingClientRect().width >= 136;
      }));
      const title = page.getByRole('heading', { name: 'Sign in to MoPay' });
      assert.ok(await title.evaluate(node => node.getBoundingClientRect().height <= 1));
      await page.getByRole('button', { name: 'I have an activation code' }).click();
      await page.getByLabel('Login', { exact: true }).fill(login);
      await page.getByLabel('Activation code', { exact: true }).fill(code);
      await page.getByLabel('Choose a password').fill(password);
      await page.getByRole('button', { name: 'Continue', exact: true }).click();
      await page.getByRole('heading', { name: 'Set up your authenticator' }).waitFor();
      const qr = page.getByRole('img', { name: 'MoPay authenticator setup QR code' });
      await qr.waitFor();
      assert.match(await qr.getAttribute('src'), /^data:image\/gif;base64,/);
      assert.ok(await qr.evaluate(async image => { await image.decode(); return image.naturalWidth >= 200; }));
      await page.getByText('Enter the setup key manually').click();
      const secret = await page.locator('.account-key code').innerText();
      await page.getByLabel('Authenticator code', { exact: true }).fill(generateSync({ secret, epoch: Math.floor(Date.now() / 1000) - 30 }));
      await page.getByRole('button', { name: 'Verify and continue' }).click();
      await page.getByRole('heading', { name: 'Recovery codes' }).waitFor();
      assert.equal(await page.locator('.account-brand').count(), 0);
      const recovery = await page.locator('.account-recovery code').allTextContents();
      assert.equal(recovery.length, 10);
      await page.getByRole('button', { name: 'I saved my codes' }).click();
      return { password, recovery, secret };
    }

    const operator = await activate(admin, 'fixture-admin', bootstrap);
    await admin.getByRole('heading', { name: 'User accounts' }).waitFor();
    assert.equal(await admin.getByRole('navigation', { name: 'Primary', exact: true }).count(), 0);
    await admin.reload();
    await admin.getByRole('heading', { name: 'User accounts' }).waitFor();
    await admin.getByRole('button', { name: 'Sign out', exact: true }).click();
    await admin.getByRole('heading', { name: 'Sign in to MoPay' }).waitFor();

    await admin.route('**/api/account/login/verify', async route => {
      const request = route.request();
      const response = await fetch(request.url(), {
        method: request.method(),
        headers: request.headers(),
        body: request.postData(),
      });
      assert.equal(response.status, 200);
      await route.fulfill({ json: await response.json() });
    }, { times: 1 });
    async function signInOperator(recoveryCode) {
      await admin.getByLabel('Login', { exact: true }).fill('fixture-admin');
      await admin.getByLabel('Password', { exact: true }).fill(operator.password);
      await admin.getByRole('button', { name: 'Continue', exact: true }).click();
      await admin.getByLabel('Authenticator or recovery code').fill(recoveryCode);
      assert.equal(await admin.getByRole('checkbox', { name: /Trust this browser/ }).count(), 0);
      await admin.getByRole('button', { name: 'Verify and continue' }).click();
    }
    await signInOperator(operator.recovery[0]);
    await admin.getByRole('alert').getByText('The browser did not keep your session.', { exact: false }).waitFor();
    assert.equal(await admin.getByRole('heading', { name: 'User accounts' }).count(), 0);
    await signInOperator(operator.recovery[1]);
    await admin.getByRole('heading', { name: 'User accounts' }).waitFor();

    await admin.getByLabel('New user login').fill('fixture-user');
    await admin.getByRole('button', { name: 'Create account' }).click();
    const code = await admin.getByText('Activation for fixture-user').locator('..').locator('code').innerText();
    const { password, recovery, secret } = await activate(user, 'fixture-user', code);
    await ui.section(user, 'Overview').waitFor();
    await ui.openSettings(user);
    const accountTab = ui.settingsMenu(user).getByRole('button', { name: 'Account', exact: true });
    assert.equal(await accountTab.locator('.ui-icon').count(), 0);
    await accountTab.click();
    await user.getByRole('button', { name: 'Delete account', exact: true }).waitFor();
    assert.equal(await user.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);

    await user.getByRole('button', { name: 'Lock now' }).waitFor();
    await admin.getByRole('button', { name: 'Assign previous ledger' }).click();
    await admin.getByLabel('Password', { exact: true }).fill(operator.password);
    await admin.getByLabel('Authenticator or recovery code').fill(operator.recovery[2]);
    await admin.getByRole('button', { name: 'Confirm identity' }).click();
    await admin.getByRole('status').getByText('Previous ledger assigned to fixture-user.').waitFor();
    assert.equal(await admin.getByRole('button', { name: 'Assign previous ledger' }).count(), 0);
    async function enterPassword() {
      await user.getByRole('heading', { name: 'Sign in to MoPay' }).waitFor();
      await user.getByLabel('Login', { exact: true }).fill('fixture-user');
      await user.getByLabel('Password', { exact: true }).fill(password);
      await user.getByRole('button', { name: 'Continue', exact: true }).click();
    }

    async function openUserAccount() {
      await ui.openSettings(user);
      await ui.settingsMenu(user).getByRole('button', { name: 'Account', exact: true }).click();
    }

    await user.reload();
    await enterPassword();
    await user.getByLabel('Authenticator or recovery code').fill(generateSync({ secret }));
    await user.getByRole('checkbox', { name: /Trust this browser/ }).check();
    await user.getByRole('button', { name: 'Verify and continue' }).click();
    await ui.section(user, 'Overview').waitFor();
    const [trusted] = (await user.context().cookies()).filter(cookie => cookie.name === '__Host-mopay-trusted');
    assert.ok(trusted.httpOnly && trusted.secure && trusted.sameSite === 'Strict');
    assert.ok(Math.abs(trusted.expires - Date.now() / 1000 - 7 * 86400) < 10);

    await user.reload();
    await ui.section(user, 'Overview').waitFor();
    await user.close();
    user = await userContext.newPage();
    await monitor(user);
    await user.goto(origin);
    await user.getByRole('heading', { name: 'Sign in to MoPay' }).waitFor();
    assert.equal(await ui.section(user, 'Overview').count(), 0);
    assert.ok((await userContext.cookies()).some(cookie => cookie.name === '__Host-mopay-session'));
    assert.equal((await user.request.get(origin + '/api/account/session')).status(), 401);

    await enterPassword();
    await ui.section(user, 'Overview').waitFor();
    assert.equal(await user.getByLabel('Authenticator or recovery code').count(), 0);
    const [sameTrust] = (await user.context().cookies()).filter(cookie => cookie.name === '__Host-mopay-trusted');
    assert.equal(sameTrust.expires, trusted.expires);
    const userHeaders = await tabHeaders(user);
    const session = await (await user.request.get(origin + '/api/account/session', { headers: userHeaders })).json();
    userHeaders['X-Mopay-Account'] = session.id;
    const exportAttempt = await user.request.post(origin + '/api/export', { headers: userHeaders, data: { years: [2024] } });
    assert.equal(exportAttempt.status(), 403);
    assert.equal((await exportAttempt.json()).error, 'REAUTH_REQUIRED');

    const fixtureDb = new Database(env.DB_FILE);
    try {
      const expiration = fixtureDb.prepare('SELECT expires_at FROM account_trusted_browsers WHERE account_id = ?').get(session.id).expires_at;
      const expire = fixtureDb.prepare('UPDATE account_trusted_browsers SET expires_at = ? WHERE account_id = ?');
      expire.run(Date.now() - 1, session.id);
      const expired = await user.request.post(origin + '/api/account/login', {
        headers: { 'X-Mopay-Request': '1' }, data: { login: 'fixture-user', password },
      });
      assert.equal(expired.status(), 200);
      assert.equal(typeof (await expired.json()).challenge, 'string', 'An expired server record requires MFA even with the browser cookie');
      expire.run(expiration, session.id);
    } finally {
      fixtureDb.close();
    }

    await openUserAccount();
    await user.getByRole('button', { name: 'Forget trusted browsers' }).click();
    await user.getByText('Trusted browsers forgotten.', { exact: false }).waitFor();
    await user.getByRole('button', { name: 'Lock now' }).click();
    await enterPassword();
    await user.getByLabel('Authenticator or recovery code').fill(recovery[0]);
    await user.getByRole('button', { name: 'Verify and continue' }).click();
    await ui.section(user, 'Overview').waitFor();

    await openUserAccount();
    assert.equal(await ui.workingYear(user), 'Working year 2024');
    await user.getByRole('button', { name: 'Replace authenticator', exact: true }).click();
    await user.getByLabel('Password', { exact: true }).fill(password);
    await user.getByLabel('Authenticator or recovery code').fill(recovery[1]);
    await user.getByRole('button', { name: 'Confirm identity', exact: true }).click();
    await user.getByRole('img', { name: 'MoPay authenticator setup QR code' }).waitFor();
    await user.getByText('Enter the setup key manually').click();
    const replacementKey = await user.locator('.account-key code').innerText();
    await user.getByLabel('New authenticator code').fill(generateSync({ secret: replacementKey }));
    await user.getByRole('button', { name: 'Save authenticator', exact: true }).click();
    await user.locator('.account-recovery code').last().waitFor();
    assert.equal(await user.locator('.account-recovery code').count(), 10);
    await user.getByRole('button', { name: 'I saved my codes', exact: true }).click();

    await admin.getByRole('button', { name: 'Refresh', exact: true }).click();
    await admin.getByRole('button', { name: 'Block', exact: true }).click();
    await admin.getByRole('button', { name: 'Unblock', exact: true }).waitFor();
    await user.reload();
    await user.getByRole('heading', { name: 'Sign in to MoPay' }).waitFor();
    assert.equal(await user.locator('.app-shell').count(), 0);
    const adminSettings = admin.getByRole('navigation', { name: 'Administrator settings' });
    await adminSettings.getByRole('button', { name: 'Account', exact: true }).click();
    await admin.getByRole('button', { name: 'Change password', exact: true }).waitFor();
    await adminSettings.getByRole('button', { name: 'Activity', exact: true }).click();
    await admin.getByRole('heading', { name: 'Recent account activity' }).waitFor();
    await adminSettings.getByRole('button', { name: 'User management', exact: true }).click();
    const row = admin.locator('.account-list-row').filter({ hasText: 'fixture-user' });
    assert.ok(Date.parse(await row.locator('time').getAttribute('datetime')));
    const headers = await tabHeaders(admin);
    const adminSession = await (await admin.request.get(origin + '/api/account/session', { headers })).json();
    headers['X-Mopay-Account'] = adminSession.id;
    const users = await (await admin.request.get(origin + '/api/account/users', { headers })).json();
    const target = users.users.find(account => account.login === 'fixture-user');
    assert.equal((await admin.request.delete(origin + '/api/account/users/' + target.id, { headers })).status(), 403);
    await row.getByRole('button', { name: 'Unblock', exact: true }).click();
    await row.getByRole('button', { name: 'Recover account', exact: true }).click();
    const recoveryDialog = admin.getByRole('dialog', { name: 'Recover fixture-user' });
    await recoveryDialog.getByLabel('Password', { exact: true }).fill(operator.password);
    await recoveryDialog.getByLabel('Authenticator code', { exact: true }).fill(generateSync({ secret: operator.secret }));
    await recoveryDialog.getByRole('button', { name: 'Confirm identity' }).click();
    const issued = await admin.getByText('Recovery for fixture-user', { exact: true }).locator('..').locator('code').innerText();

    async function recover(page, login, resetCode, mode, password, previousStep = false) {
      await page.getByRole('button', { name: 'I have an account recovery code' }).click();
      await page.getByLabel('Login', { exact: true }).fill(login);
      await page.getByLabel('What are you recovering?').selectOption(mode);
      await page.getByLabel('One-time recovery code').fill(resetCode);
      await page.getByLabel(mode === 'mfa' ? 'Password' : 'Choose a password', { exact: true }).fill(password);
      await page.getByRole('button', { name: 'Continue', exact: true }).click();
      await page.getByText('Enter the setup key manually').click();
      const secret = await page.locator('.account-key code').innerText();
      await page.getByLabel('Authenticator code', { exact: true })
        .fill(generateSync({ secret, epoch: Math.floor(Date.now() / 1000) - (previousStep ? 30 : 0) }));
      await page.getByRole('button', { name: 'Verify and continue' }).click();
      await page.getByRole('heading', { name: 'Recovery codes' }).waitFor();
      await page.getByRole('button', { name: 'I saved my codes' }).click();
      return secret;
    }

    await recover(user, 'fixture-user', issued, 'mfa', password);
    await ui.section(user, 'Overview').waitFor();
    assert.equal(await ui.workingYear(user), 'Working year 2024');

    const hostCode = execFileSync(process.execPath, ['account-admin.js', 'recover-account', 'fixture-admin'], {
      env, cwd: root, encoding: 'utf8',
    }).match(/minutes\): (\S+)/)[1];
    await admin.reload();
    const adminPassword = randomBytes(24).toString('base64url');
    const adminSecret = await recover(admin, 'fixture-admin', hostCode, 'full', adminPassword, true);
    await admin.getByRole('heading', { name: 'User accounts' }).waitFor();
    await row.getByRole('button', { name: 'Delete user', exact: true }).click();
    await admin.getByLabel('Password', { exact: true }).fill(adminPassword);
    await admin.getByLabel('Authenticator code', { exact: true }).fill(generateSync({ secret: adminSecret }));
    await admin.getByRole('button', { name: 'Confirm identity', exact: true }).click();
    await admin.getByText('Deleted fixture-user.', { exact: true }).waitFor();
    await row.waitFor({ state: 'detached' });
    assert.deepEqual(errors, []);
  } finally {
    await browser?.close();
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill('SIGTERM');
      await exited;
    }
    await fs.rm(root, { force: true, recursive: true });
  }
});

test('HTTP on a LAN-style hostname displays the HTTPS requirement before asking for credentials', async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ serviceWorkers: 'block' });
    await page.route('**/*', route => {
      const url = new URL(route.request().url());
      if (url.hostname !== 'mopay.test') return route.abort();
      if (url.pathname === '/api/meta') return route.fulfill({ json: { demo: false } });
      if (url.pathname === '/api/account/session') return route.fulfill({ status: 401, json: { error: 'AUTH_REQUIRED' } });
      return serveAsset(route, url);
    });
    await page.goto('http://mopay.test/');
    await page.getByRole('alert').getByText('Open MoPay over HTTPS to sign in.', { exact: false }).waitFor();
    assert.equal(await page.getByLabel('Password', { exact: true }).count(), 0);
    assert.equal(await page.getByRole('button', { name: 'I have an activation code' }).count(), 0);
  } finally {
    await browser.close();
  }
});
