// Run after the frontend build. Use an existing Playwright installation via
// MOPAY_PLAYWRIGHT_MODULE, or install Playwright separately for local checks.
// No backend, real session, financial data or outbound requests are used.
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { test } from 'node:test';
import { randomInt, randomBytes } from 'node:crypto';
import { chromium, hooks, sectionControlsSelector, serveAsset, ui } from './ui-helpers.mjs';

const layouts = {};
const fixtureAccount = { id: 'fixture-user', login: 'fixture', role: 'user' };

async function fixture(route) {
  const url = new URL(route.request().url());
  if (url.hostname !== 'mopay.test') return route.fulfill({ json: [] });
  if (url.pathname.startsWith('/api/')) {
    const income = url.searchParams.get('type') === 'income';
    const responses = {
      '/api/years': { years: [2025, 2026] },
      '/api/account/session': fixtureAccount,
      '/api/meta': { version: '1.6.3', channel: 'main', demo: false },
      '/api/encryption/status': { encryptionEnabled: false, keyMismatch: false },
      '/api/entries': { entries: [{ id: income ? 2 : 1, name: income ? 'Test salary' : 'Test groceries', groupId: 10, sort_index: 0, Jan: 100, comment: 'Synthetic fixture' }] },
      '/api/entry-groups': { groups: [{ id: 10, name: 'Test group', sortIndex: 0 }] },
      '/api/tags': { tags: [] },
      '/api/subscriptions': { subscriptions: [], events: [], today: '2026-10-09', month: '2026-10' },
      '/api/savings': { goals: [{ id: 200, name: 'Synthetic savings', targetValue: 1000, sortIndex: 1, items: [{ id: 201, name: 'Synthetic contribution', value: 100, sortIndex: 1 }] }] },
    };
    assert.ok(url.pathname in responses, `Unexpected API call: ${url.pathname}`);
    return route.fulfill({ json: responses[url.pathname] });
  }
  return serveAsset(route, url);
}

// Sample actual computed opacity on animation frames, including ancestors.
async function sample(page, selector, action, ancestorOpacity = false) {
  await page.evaluate(({ selector, ancestorOpacity }) => {
    window.opacityFrames = [];
    const sampleId = window.opacitySampleId = (window.opacitySampleId || 0) + 1;
    const frame = () => {
      if (window.opacitySampleId !== sampleId) return;
      let node = document.querySelector(selector);
      let opacity = node ? 1 : 0;
      while (node) {
        opacity *= Number(getComputedStyle(node).opacity);
        node = ancestorOpacity ? node.parentElement : null;
      }
      window.opacityFrames.push(opacity);
      requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
  }, { selector, ancestorOpacity });
  await action();
  // Include a stable ending even on throttled headless rendering; retain the
  // minimum frame count and every opacity/reversal assertion.
  await page.waitForTimeout(650);
  return page.evaluate(() => {
    window.opacitySampleId++;
    return window.opacityFrames;
  });
}

function monotonic(frames, direction) {
  assert.ok(frames.length > 5, `Enough animation frames were sampled (received ${frames.length})`);
  for (let i = 1; i < frames.length; i++) {
    assert.ok(direction * (frames[i] - frames[i - 1]) >= -0.04,
      `Opacity reversed direction: ${frames[i - 1]} -> ${frames[i]}`);
  }
  assert.ok(Math.abs(frames.at(-1) - (direction === 1 ? 1 : 0)) < 0.01);
}

async function capture(page, name) {
  const smallInputs = await page.evaluate(() => {
    if (!matchMedia('(max-width: 767px), (hover: none) and (pointer: coarse)').matches) return [];
    return [...document.querySelectorAll('input, textarea, select, [contenteditable="true"]')]
      .filter(node => node.getClientRects().length && !['checkbox', 'radio', 'range', 'color', 'file', 'hidden', 'button', 'submit', 'reset'].includes(node.type))
      .filter(node => parseFloat(getComputedStyle(node).fontSize) < 16)
      .map(node => node.id || node.className);
  });
  assert.deepEqual(smallInputs, [], 'Mobile editable fields use at least 16px text');
  if (process.env.MOPAY_SCREENSHOTS) {
    await page.screenshot({ path: `${process.env.MOPAY_SCREENSHOTS}/${name}.png` });
  }
  if (process.env.MOPAY_UI_METRICS) {
    // Deliberately class-based: these metrics compare the old design during migration.
    layouts[name] = await page.evaluate(() => [...document.querySelectorAll(
      '.app-container, .mainbar-shell, .table-content, .table-row-premium, .reports-story-hero, .savings-table, .modal-card-premium, .table-context-panel, .pin-guard-card, .btn, .input',
    )].filter(node => node.getBoundingClientRect().width && node.getBoundingClientRect().height).map(node => {
      const style = getComputedStyle(node);
      const rect = node.getBoundingClientRect();
      return {
        selector: node.className,
        rect: ['x', 'y', 'width', 'height'].map(key => Number(rect[key].toFixed(2))),
        color: style.color, background: style.backgroundColor, font: style.fontSize,
        radius: style.borderRadius, padding: style.padding, border: style.borderWidth,
      };
    }));
    await writeFile(process.env.MOPAY_UI_METRICS, JSON.stringify(layouts, null, 2) + '\n');
  }
}

for (const mobile of [false, true]) {
  for (const theme of ['light', 'dark']) {
    test(`${mobile ? 'mobile' : 'desktop'} ${theme}: demo PIN denial, monotonic unlock and reload`, async () => {
      const browser = await chromium.launch();
      try {
        const page = await browser.newPage({
          viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 1000 },
          serviceWorkers: 'block',
          isMobile: mobile,
          hasTouch: mobile,
        });
        const errors = [];
        page.on('pageerror', error => errors.push(error.message));
        await page.addInitScript(() => {
          window.cspViolations = [];
          window.bootUi = { shell: false, pin: false };
          new MutationObserver(() => {
            window.bootUi.shell ||= Boolean(document.querySelector('.app-shell'));
            window.bootUi.pin ||= Boolean(document.querySelector('[data-testid="pin-card"]'));
          }).observe(document, { childList: true, subtree: true });
          document.addEventListener('securitypolicyviolation', event => {
            window.cspViolations.push(`${event.effectiveDirective}: ${event.blockedURI}`);
          });
        });
        const pin = String(randomInt(10000000, 99999999));
        const token = randomBytes(32).toString('base64url');
        let restoreGate;
        let expired = false;
        await page.route('**/*', async route => {
          const url = new URL(route.request().url());
          if (url.hostname === 'mopay.test' && url.pathname === '/api/meta') {
            return route.fulfill({ json: { version: '2.2.0', demo: true, demoPin: '1234' } });
          }
          if (url.hostname === 'mopay.test' && url.pathname === '/api/pin/verify') {
            const valid = route.request().postDataJSON().pin === pin;
            return route.fulfill({ status: valid ? 200 : 401, json: valid ? { ok: true, sessionToken: token } : { ok: false } });
          }
          if (url.hostname === 'mopay.test' && url.pathname === '/api/years') {
            if (restoreGate) {
              assert.equal(route.request().headers()['x-mopay-session'], token);
              await restoreGate;
            }
            if (expired) return route.fulfill({ status: 401, json: { error: 'INVALID_SESSION' } });
          }
          return fixture(route);
        });
        await page.addInitScript(({ theme }) => {
          localStorage.setItem('account:fixture-user:year', '2026');
          localStorage.setItem('theme', JSON.stringify(theme));
        }, { theme });
        await page.goto('https://mopay.test/');
        await ui.pinInput(page).waitFor();
        await page.reload();
        await ui.pinInput(page).waitFor();
        assert.deepEqual(await page.evaluate(() => window.bootUi), { shell: false, pin: true });
        assert.equal(await ui.pinDialog(page).evaluate(node => getComputedStyle(node).opacity), '1');
        await page.waitForTimeout(600);
        const card = await page.locator(hooks.pinCard).boundingBox();
        assert.ok(card.x >= 0 && card.y >= 0 && card.x + card.width <= (mobile ? 390 : 1440), 'PIN card stays inside viewport');
        await capture(page, `${mobile ? 'mobile' : 'desktop'}-${theme}-pin`);
        await page.getByRole('button', { name: 'Enter', exact: true }).focus();
        await page.keyboard.press('Control+k');
        assert.equal(await page.locator('input[type="search"]:focus').count(), 0, 'Shortcut cannot focus the app behind PIN');
        await ui.unlock(page, '0000');
        await page.getByText('Wrong PIN', { exact: true }).waitFor();
        assert.equal(await ui.pinDialog(page).count(), 1);
        await ui.pinInput(page).waitFor({ state: 'visible' });
        await page.waitForTimeout(1900);
        await ui.pinInput(page).fill(pin);
        monotonic(await sample(page, hooks.pinCard, () => page.getByRole('button', { name: 'Enter', exact: true }).click(), true), -1);
        await ui.pinDialog(page).waitFor({ state: 'detached' });
        await page.waitForTimeout(400);
        assert.equal(await ui.pinDialog(page).count(), 0, 'Successful login does not reinsert PIN overlay');
        // Unlocking always opens Overview (plan D1).
        await ui.annualTotals(page).waitFor();
        assert.equal(await ui.currentSection(page), 'Overview');
        await ui.openSection(page, 'Expenses');
        await page.getByText('Test groceries', { exact: true }).waitFor();

        const { promise, resolve } = Promise.withResolvers();
        restoreGate = promise;
        await page.reload();
        try {
          await page.getByText('Loading Mopay…', { exact: true }).waitFor();
          assert.deepEqual(await page.evaluate(() => window.bootUi), { shell: false, pin: false });
        } finally {
          restoreGate = undefined;
          resolve();
        }
        await ui.annualTotals(page).waitFor();
        assert.deepEqual(await page.evaluate(() => window.bootUi), { shell: true, pin: false });
        assert.equal(await ui.currentSection(page), 'Overview');

        expired = true;
        await page.reload();
        await ui.pinInput(page).waitFor();
        assert.deepEqual(await page.evaluate(() => window.bootUi), { shell: false, pin: true });
        assert.equal(await page.evaluate(() => sessionStorage.getItem('pin-token')), null);
        assert.deepEqual(errors, []);
        assert.deepEqual(await page.evaluate(() => window.cspViolations), [], 'Existing UI produces no CSP violations');
      } finally {
        await browser.close();
      }
    });
  }
}

for (const mobile of [false, true]) {
  for (const theme of ['light', 'dark']) {
    const viewMode = theme === 'dark' ? 'compact' : 'normal';
    test(`${mobile ? 'mobile' : 'desktop'} ${theme} ${viewMode}: stable tables and overlays`, async () => {
      const browser = await chromium.launch();
      try {
        const page = await browser.newPage({
          viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 1000 },
          serviceWorkers: 'block',
          isMobile: mobile,
          hasTouch: mobile,
        });
        const errors = [];
        page.on('pageerror', error => errors.push(error.message));
        await page.addInitScript(() => {
          window.cspViolations = [];
          document.addEventListener('securitypolicyviolation', event => {
            window.cspViolations.push(`${event.effectiveDirective}: ${event.blockedURI}`);
          });
        });
        await page.route('**/*', fixture);
        await page.addInitScript(({ theme, viewMode }) => {
          localStorage.setItem('account:fixture-user:year', '2026');
          localStorage.setItem('theme', JSON.stringify(theme));
          localStorage.setItem('viewMode', JSON.stringify(viewMode));
        }, { theme, viewMode });
        await page.goto('https://mopay.test/');
        await ui.annualTotals(page).waitFor();
        assert.equal(await ui.currentSection(page), 'Overview', 'App starts on Overview (plan D1)');
        await ui.openSection(page, 'Expenses');
        await page.getByText('Test groceries', { exact: true }).waitFor();
        await page.waitForTimeout(500);

        for (const tab of ['Incomes', 'Expenses', 'Incomes', 'Expenses']) {
          const frames = await sample(page, hooks.table, () =>
            ui.openSection(page, tab), true);
          assert.ok(frames.every(value => value === 1), 'Table must stay fully opaque');
          await page.getByText(tab === 'Incomes' ? 'Test salary' : 'Test groceries', { exact: true }).waitFor();
        }
        const rapidFrames = await sample(page, hooks.table, () => page.evaluate(async (selector) => {
          for (const label of ['Incomes', 'Expenses', 'Incomes', 'Expenses']) {
            [...document.querySelectorAll(selector)].find(node => node.getClientRects().length && node.textContent.trim().startsWith(label)).click();
            await new Promise(resolve => setTimeout(resolve, 30));
          }
        }, sectionControlsSelector), true);
        assert.ok(rapidFrames.every(value => value === 1), 'Rapid switches must not dim the table');

        // Persist both tables as collapsed, then sample what the browser actually paints.
        for (const tab of ['Incomes', 'Expenses']) {
          await ui.openSection(page, tab);
          await ui.collapseGroup(page).click();
        }
        for (const tab of ['Incomes', 'Expenses', 'Savings', 'Expenses']) {
          const frames = await sample(page, hooks.expandedGroup, () => ui.openSection(page, tab));
          assert.ok(frames.length > 5 && frames.every(value => value === 0),
            'Saved collapsed groups must never paint expanded during menu switches');
        }
        await page.evaluate(() => {
          // An empty uncached table also renders the Ungrouped placeholder.
          localStorage.setItem('fixture-user-group-collapsed:expense:2025', JSON.stringify({ 'g:10': true, ungrouped: true }));
        });
        for (const year of ['2025', '2026']) {
          await ui.openYearSwitch(page);
          const frames = await sample(page, hooks.expandedGroup, () =>
            page.getByRole('option', { name: year, exact: true }).click());
          assert.ok(frames.length > 5 && frames.every(value => value === 0),
            'Saved collapsed groups must never paint expanded during year switches');
          await ui.expandGroup(page).waitFor();
        }
        for (const tab of ['Incomes', 'Expenses']) {
          await ui.openSection(page, tab);
          await ui.expandGroup(page).click();
          await page.getByText(tab === 'Incomes' ? 'Test salary' : 'Test groceries', { exact: true }).waitFor();
        }

        for (const [section, item] of [['Expenses', 'Test groceries'], ['Incomes', 'Test salary'], ['Savings', 'Synthetic savings']]) {
          await ui.openSection(page, section);
          await ui.viewItem(page, section, item).waitFor();
          const search = ui.search(page);
          // Below 960 px the field is behind an icon (D13); the first shortcut opens it.
          if (mobile) {
            assert.equal(await search.count(), 0);
            await page.keyboard.press('/');
          }
          assert.equal(await search.count(), 1);
          for (const key of ['/', 'Control+k', 'Meta+k']) {
            await search.evaluate(node => node.blur());
            await page.keyboard.press(key);
            assert.equal(await search.evaluate(node => node === document.activeElement), true);
          }
          await search.fill('No matching synthetic fixture');
          await ui.viewItem(page, section, item).waitFor({ state: 'hidden' });
          await search.fill(item);
          await ui.viewItem(page, section, item).waitFor();
          await search.press('/');
          assert.equal(await search.inputValue(), item + '/');
          await search.press('Escape');
          if (mobile) {
            // Escape clears the search and closes the field.
            await search.waitFor({ state: 'detached' });
            await ui.viewItem(page, section, item).waitFor();
          } else {
            assert.equal(await search.inputValue(), '');
            assert.equal(await search.evaluate(node => node === document.activeElement), false);
          }
          await capture(page, `${mobile ? 'mobile' : 'desktop'}-${theme}-search-${section.toLowerCase()}`);
        }
        await ui.openSection(page, 'Overview');
        // Overview has no search on either layout (plan F03).
        assert.equal(await ui.search(page).count(), 0);
        assert.equal(await page.getByRole('button', { name: 'Search', exact: true }).count(), 0);
        await page.keyboard.press('Control+k');
        assert.equal(await page.locator('input[type="search"]:focus').count(), 0);
        await ui.openSection(page, 'Expenses');
        await page.getByText('Test groceries', { exact: true }).waitFor();

        if (mobile) {
          for (const viewport of [{ width: 320, height: 844 }, { width: 390, height: 844 }, { width: 767, height: 844 }, { width: 900, height: 400 }]) {
            await page.setViewportSize(viewport);
            await page.waitForTimeout(200);
            // Mobile layout (plan Phase 8): top bar and bottom tab bar fit every
            // width, have 44 px targets and no page overflow; / opens the search.
            // (Replaces the former toolbar row check of T-013.)
            const nav = page.getByRole('navigation', { name: 'Primary' });
            const tabs = await nav.getByRole('button').evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect()).map(({ x, y, width, height }) => ({ x, y, width, height })));
            const actions = await page.getByRole('banner').getByRole('button').evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect()).map(({ x, y, width, height }) => ({ x, y, width, height })));
            const layout = JSON.stringify({ viewport, tabs, actions });
            assert.equal(tabs.length, 5, layout);
            assert.ok(tabs.every(box => box.height >= 44 && box.width >= 44 && box.y === tabs[0].y && box.x >= 0 && box.x + box.width <= viewport.width && box.y + box.height <= viewport.height), 'Tab bar fits in one row: ' + layout);
            assert.ok(actions.length >= 2 && actions.every(box => box.height >= 44 && box.x + box.width <= viewport.width && Math.abs(box.y - actions[0].y) < 2), 'Top bar actions share one row: ' + layout);
            assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth), 0, 'No horizontal page overflow');
            await capture(page, `mobile-${theme}-${viewport.width}-bars`);
            await page.keyboard.press('/');
            assert.equal(await ui.search(page).evaluate(node => node === document.activeElement), true);
            const searchBox = await ui.search(page).boundingBox();
            assert.ok(searchBox.width >= 120 && searchBox.x + searchBox.width <= viewport.width, 'Search field fits: ' + JSON.stringify(searchBox));
            await page.keyboard.press('Escape');
            await ui.search(page).waitFor({ state: 'detached' });
            await capture(page, `mobile-${theme}-${viewport.width}-search-row`);
          }
          await page.setViewportSize({ width: 390, height: 844 });
        }
        await capture(page, `${mobile ? 'mobile' : 'desktop'}-${theme}-table`);
        for (const section of ['Savings', 'Overview']) {
          await ui.openSection(page, section);
          if (section === 'Savings') await ui.goal(page, 'Synthetic savings').waitFor();
          else await ui.annualTotals(page).waitFor();
          await page.waitForTimeout(500);
          await capture(page, `${mobile ? 'mobile' : 'desktop'}-${theme}-${section.toLowerCase()}`);
        }
        await ui.openSection(page, 'Expenses');
        await page.getByText('Test groceries', { exact: true }).waitFor();
        await page.waitForTimeout(350);

        const openEntry = () => ui.openNew(page, 'Entry');
        monotonic(await sample(page, hooks.dialog, openEntry, true), 1);
        assert.equal(await page.locator(hooks.dialogBackdrop).evaluate(node => getComputedStyle(node).backdropFilter), 'none');
        await page.locator('#entry-name-input').fill('Draft');
        await page.keyboard.press('Control+k');
        assert.equal(await page.locator('#entry-name-input').evaluate(node => node === document.activeElement), true);
        await page.locator('#entry-name-input').press('/');
        assert.equal(await page.locator('#entry-name-input').inputValue(), 'Draft/');
        await capture(page, `${mobile ? 'mobile' : 'desktop'}-${theme}-modal`);
        await ui.closeDialog(page).focus();
        await page.keyboard.press('/');
        assert.equal(await page.locator('input[type="search"]:focus').count(), 0, 'Shortcut cannot steal focus from an open modal');
        monotonic(await sample(page, hooks.dialog, () => ui.closeDialog(page).click(), true), -1);
        await openEntry();
        await ui.closeDialog(page).click();
        await openEntry();
        await page.waitForTimeout(300);
        assert.equal(await page.locator(hooks.dialogBackdrop).count(), 1, 'Rapid reopen leaves one overlay');
        assert.equal(await ui.dialog(page).count(), 1, 'Rapid reopen leaves one dialog');
        await ui.closeDialog(page).click();
        await ui.dialog(page).waitFor({ state: 'detached' });

        // Inspector drawer (plan Phase 4): fades in and out monotonically, has no
        // scrim or dialog layer, and Escape closes it.
        for (const target of ['Test groceries', 'Test group']) {
          monotonic(await sample(page, hooks.inspector, () => ui.openDetails(page, target)), 1);
          assert.equal(await page.locator(`${hooks.dialog}, ${hooks.dialogBackdrop}`).count(), 0, 'Inspector is not modal');
          const box = await ui.details(page).boundingBox();
          assert.ok(box.x >= 0 && box.y >= 0, 'Details stay within the viewport');
          await capture(page, `${mobile ? 'mobile' : 'desktop'}-${theme}-${target === 'Test group' ? 'group' : 'entry'}`);
          monotonic(await sample(page, hooks.inspector, () => page.keyboard.press('Escape')), -1);
        }
        // Selecting a cell opens the inspector; Escape closes it and focus returns to the cell.
        monotonic(await sample(page, hooks.inspector, () => ui.selectCell(page, 'Test groceries', 'Jan')), 1);
        await capture(page, `${mobile ? 'mobile' : 'desktop'}-${theme}-cell`);
        monotonic(await sample(page, hooks.inspector, () => page.keyboard.press('Escape')), -1);
        assert.equal(await ui.cell(page, 'Test groceries', 'Jan').evaluate(node => node === document.activeElement), true);
        assert.deepEqual(errors, [], 'No uncaught browser errors');
      } finally {
        await browser.close();
      }
    });
  }
}

for (const mobile of [false, true]) {
  for (const theme of ['light', 'dark']) {
    test(`${mobile ? 'mobile' : 'desktop'} ${theme}: demo read-only UI and mode changes`, async () => {
      const browser = await chromium.launch();
      try {
        const page = await browser.newPage({ viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 1000 }, isMobile: mobile, hasTouch: mobile, serviceWorkers: 'block' });
        let demo = true;
        let metadataFails = true;
        let validToken = '';
        const writes = [];
        let signedIn = false;
        const errors = [];
        page.on('pageerror', error => errors.push(error.message));
        await page.addInitScript(({ theme }) => {
          localStorage.setItem('theme', JSON.stringify(theme));
          if (!localStorage.getItem('demo-fixture-initialized')) {
            localStorage.setItem('account:fixture-user:year', '2025');
            localStorage.setItem('tab', JSON.stringify('expenses'));
            localStorage.setItem('demo-fixture-initialized', 'true');
            sessionStorage.setItem('pin-token', 'expired-normal-token');
            sessionStorage.setItem('pin-ok', '1');
          }
        }, { theme });
        await page.route('**/*', async route => {
          const url = new URL(route.request().url());
          if (url.hostname !== 'mopay.test' || !url.pathname.startsWith('/api/')) return fixture(route);
          if (url.pathname === '/api/meta') {
            if (metadataFails) return route.fulfill({ status: 503, json: {} });
            return route.fulfill({ json: { version: '1.6.3', channel: 'main', demo, ...(demo ? { demoPin: '1234' } : {}) } });
          }
          if (url.pathname === '/api/pin/verify') {
            const ok = route.request().postDataJSON().pin === (demo ? '1234' : '87654321');
            if (ok) validToken = demo ? 'demo-fixture-token' : 'normal-fixture-token';
            return route.fulfill({ status: ok ? 200 : 401, json: ok ? { ok: true, sessionToken: validToken } : { ok: false } });
          }
          if (!demo && url.pathname === '/api/account/session') {
            return route.fulfill({ status: signedIn ? 200 : 401, json: signedIn ? fixtureAccount : { error: 'AUTH_REQUIRED' } });
          }
          if (!demo && url.pathname === '/api/account/login') {
            return route.fulfill({ json: { challenge: 'fixture-challenge' } });
          }
          if (!demo && url.pathname === '/api/account/login/verify') {
            signedIn = true;
            return route.fulfill({ json: fixtureAccount });
          }
          if (demo && url.pathname !== '/api/encryption/status' && route.request().headers()['x-mopay-session'] !== validToken) {
            return route.fulfill({ status: 401, json: { error: 'INVALID_SESSION' } });
          }
          if (route.request().method() !== 'GET') writes.push(url.pathname);
          if (url.pathname === '/api/entries') return route.fulfill({ json: { entries: [{ id: 1, name: demo ? 'Demo groceries' : 'Private groceries', groupId: 10, sort_index: 0, Jan: 100, comment: 'Synthetic fixture' }] } });
          return fixture(route);
        });
        await page.goto('https://mopay.test/');
        await page.getByText('Could not load application mode.', { exact: false }).waitFor();
        assert.equal(await ui.newButton(page).count(), 0);
        assert.equal(await page.getByText('Demo PIN:', { exact: false }).count(), 0);
        metadataFails = false;
        await page.getByRole('button', { name: 'Retry', exact: true }).click();
        await page.getByText('Demo PIN: 1234', { exact: false }).waitFor();
        assert.equal(await page.getByText('Private groceries', { exact: true }).count(), 0);
        await ui.unlock(page, '1234');
        await ui.pinDialog(page).waitFor({ state: 'detached' });
        await ui.openSection(page, 'Expenses');
        await page.getByText('Demo groceries', { exact: true }).waitFor();
        assert.equal(await ui.demoBanner(page).count(), 1);
        assert.equal(await ui.newButton(page).count() + await ui.editMenu(page).count(), 0);
        // Demo: the inspector opens read-only, without any input or remove action.
        await ui.selectCell(page, 'Demo groceries', 'Jan');
        await ui.details(page).getByText('Demo data is read only.', { exact: true }).waitFor();
        await ui.editCell(page, 'Demo groceries', 'Jan');
        assert.equal(await page.getByRole('textbox').count(), 0, 'Demo values cannot be edited');
        await ui.closeDetails(page).click();
        await ui.details(page).waitFor({ state: 'detached' });
        if (!mobile) {
          // Read only: Enter on a focused cell opens the inspector instead of an editor.
          await ui.editCell(page, 'Demo groceries', 'Jan');
          await ui.details(page).getByText('Demo data is read only.', { exact: true }).waitFor();
          await ui.closeDetails(page).click();
          await ui.details(page).waitFor({ state: 'detached' });
        }
        await ui.openDetails(page, 'Demo groceries');
        await ui.details(page).getByText('Demo data is read only.', { exact: true }).waitFor();
        assert.equal(await ui.details(page).getByRole('textbox').count() + await ui.details(page).getByRole('combobox').count(), 0);
        assert.equal(await ui.details(page).getByRole('button', { name: /^Remove/ }).count(), 0);
        await capture(page, `${mobile ? 'mobile' : 'desktop'}-${theme}-demo-details`);
        await ui.closeDetails(page).click();
        await ui.details(page).waitFor({ state: 'detached' });
        for (const name of ['Incomes', 'Savings', 'Overview', 'Expenses']) {
          await ui.openSection(page, name);
          if (name === 'Savings') {
            await ui.openGoal(page, 'Synthetic savings');
            await page.getByText('Synthetic contribution', { exact: true }).waitFor();
            assert.equal(await page.getByRole('button', { name: /^Edit |^Remove / }).count(), 0);
            assert.equal(await page.getByRole('button', { name: 'Goal actions', exact: true }).count(), 0);
            // Demo: no quick add form, only an explanation (previously a disabled "+ Add item").
            assert.equal(await ui.addItemForm(page).count(), 0);
            await ui.goalDetail(page, 'Synthetic savings').getByText('Demo data is read only.', { exact: true }).waitFor();
          }
        }
        await (await ui.openSearch(page)).fill('Demo groceries');
        await page.getByText('Demo groceries', { exact: true }).waitFor();
        await ui.search(page).press('Escape');
        await ui.collapseGroup(page).click();
        await page.getByText('Demo groceries', { exact: true }).waitFor({ state: 'hidden' });
        await ui.expandGroup(page).click();
        await capture(page, `${mobile ? 'mobile' : 'desktop'}-${theme}-demo-table`);
        demo = false; validToken = '';
        await page.reload();
        await page.getByRole('heading', { name: 'Sign in to MoPay' }).waitFor();
        assert.equal(await ui.demoBanner(page).count(), 0);
        assert.equal(await page.getByText('Demo groceries', { exact: true }).count(), 0);
        await ui.signIn(page);
        await ui.openSection(page, 'Expenses');
        await page.getByText('Private groceries', { exact: true }).waitFor();
        assert.equal(await ui.workingYear(page), 'Working year 2025');
        demo = true; validToken = '';
        await page.reload();
        await page.getByText('Demo PIN: 1234', { exact: false }).waitFor();
        assert.equal(await page.getByText('Private groceries', { exact: true }).count(), 0);
        assert.deepEqual(writes, []);
        assert.deepEqual(errors, []);
      } finally { await browser.close(); }
    });
  }
}
