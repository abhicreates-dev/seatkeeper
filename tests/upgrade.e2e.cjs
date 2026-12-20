const assert = require('node:assert/strict');
const { cp, mkdir, mkdtemp, readFile, rm, writeFile } = require('node:fs/promises');
const http = require('node:http');
const { tmpdir } = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const { chromium } = require('playwright-core');

const release = path.resolve(__dirname, '../extension');
const removedSite = 'remove.test';
const retainedSite = 'retain.test';

// Pin the old module URLs and message/storage shapes independently of the
// release under test. Its running worker serves equations until Chrome reloads it.
async function installMathFixture(directory) {
  const manifest = {
    manifest_version: 3, name: 'Seatkeeper', version: '1.2.0',
    background: { service_worker: 'background.js', type: 'module' },
    action: { default_popup: 'popup.html' },
    permissions: ['storage', 'declarativeNetRequestWithHostAccess'],
    host_permissions: ['http://*/*', 'https://*/*'],
    web_accessible_resources: [{ resources: ['blocked.html'], matches: ['http://*/*', 'https://*/*'] }]
  };
  const mathModule = `
    export async function begin(action, site = null) {
      const equations = [
        { x: 2, y: 3, z: 4, total: 20 }, { x: 5, y: 2, z: 3, total: 18 },
        { x: 4, y: 5, z: 2, total: 20 }
      ];
      const challenge = { id: 'math-' + action, equations };
      const { seatkeeperChallenges = [] } = await chrome.storage.local.get('seatkeeperChallenges');
      await chrome.storage.local.set({
        seatkeeperChallenges: [...seatkeeperChallenges.filter(item => item.id !== challenge.id), { ...challenge, action, site }]
      });
      return challenge;
    }
  `;
  const background = `
    import { begin } from './challenge.js';
    async function handle(message) {
      const { seatkeeper: state = { enabled: true, sites: [] } } = await chrome.storage.local.get('seatkeeper');
      if (message.type === 'getState') return { state };
      if (message.type === 'addSite') {
        state.sites.push(message.site);
        await chrome.storage.local.set({ seatkeeper: state });
        await chrome.declarativeNetRequest.updateDynamicRules({ addRules: [{
          id: state.sites.length, priority: 1,
          action: { type: 'redirect', redirect: { extensionPath: '/blocked.html' } },
          condition: { requestDomains: [message.site], resourceTypes: ['main_frame'] }
        }] });
        return { state };
      }
      if (message.type === 'beginChallenge') return { challenge: await begin(message.action, message.site) };
      if (message.type === 'cancelChallenge') {
        const { seatkeeperChallenges = [] } = await chrome.storage.local.get('seatkeeperChallenges');
        await chrome.storage.local.set({ seatkeeperChallenges: seatkeeperChallenges.filter(item => item.id !== message.challengeId) });
        return {};
      }
      throw new Error('Unknown Seatkeeper request.');
    }
    chrome.runtime.onMessage.addListener((message, sender, reply) => {
      handle(message).then(result => reply({ ok: true, ...result }), error => reply({ ok: false, error: error.message }));
      return true;
    });
  `;
  const files = {
    'manifest.json': JSON.stringify(manifest),
    'background.js': background,
    'challenge.js': mathModule,
    'popup.html': '<!doctype html><title>Seatkeeper math fixture</title>',
    'blocked.html': '<!doctype html><title>Blocked by math fixture</title>'
  };
  await mkdir(directory);
  await Promise.all(Object.entries(files).map(([name, source]) => writeFile(path.join(directory, name), source)));
}

function send(page, message) {
  return page.evaluate(message => chrome.runtime.sendMessage(message), message);
}

// The old worker exits before the new action URL becomes available to navigate.
async function reopenAction(page, url) {
  const deadline = Date.now() + 10000;
  while (true) {
    try {
      await page.goto(url);
      return;
    } catch (error) {
      if (!error.message.includes('net::ERR_BLOCKED_BY_CLIENT') || Date.now() >= deadline) throw error;
      await delay(100);
    }
  }
}

async function openGame(page, site) {
  await page.bringToFront();
  await page.getByRole('button', { name: 'Remove ' + site, exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Unblock ' + site, exact: true });
  await dialog.waitFor();
  return dialog;
}

async function watchArrows(dialog) {
  const arrows = [];
  for (let step = 1; step <= 4; step++) {
    await dialog.getByText('Arrow ' + step + ' of 4', { exact: true }).waitFor({ timeout: 7000 });
    const direction = dialog.locator('#cue-direction');
    await direction.filter({ hasText: /^(Up|Down|Left|Right)$/ }).waitFor();
    assert.equal(await dialog.locator('#cue-arrow').isVisible(), true);
    arrows.push(await direction.innerText());
  }
  await dialog.getByText(/0 of 4 entered/).waitFor();
  assert.equal(await dialog.getByRole('button', { name: 'Reload Seatkeeper' }).count(), 0);
  return arrows;
}

async function verifyUpgrade(t, warm) {
  const root = await mkdtemp(path.join(tmpdir(), 'seatkeeper-upgrade-'));
  const installed = path.join(root, 'extension');
  const profile = path.join(root, 'profile');
  const server = http.createServer((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' });
    response.end('<!doctype html><title>Local test site</title>');
  });
  let context;
  t.after(async () => {
    try {
      await context?.close();
    } finally {
      server.closeAllConnections();
      if (server.listening) await new Promise(resolve => server.close(resolve));
      await rm(root, { recursive: true, force: true });
    }
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const siteUrl = host => 'http://' + host + ':' + server.address().port + '/';
  const launch = (restoreTabs = false) => chromium.launchPersistentContext(profile, {
    channel: 'chromium', headless: process.env.SEATKEEPER_E2E_HEADED !== '1',
    args: [
      '--disable-extensions-except=' + installed, '--load-extension=' + installed,
      '--host-resolver-rules=MAP *.test 127.0.0.1', '--no-proxy-server',
      ...(restoreTabs ? ['--restore-last-session'] : [])
    ]
  });
  const releaseManifest = JSON.parse(await readFile(path.join(release, 'manifest.json'), 'utf8'));
  await installMathFixture(installed);
  context = await launch();
  const oldWorker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker');
  const oldWorkerUrl = oldWorker.url();
  const oldId = await oldWorker.evaluate(() => chrome.runtime.id);
  const actionUrl = await oldWorker.evaluate(() => chrome.action.getPopup({}));
  // A real Load unpacked installation already has Developer mode enabled.
  const setup = await context.newPage();
  await setup.goto('chrome://extensions');
  const developerMode = setup.locator('#devMode');
  if (!await developerMode.evaluate(toggle => toggle.checked)) await developerMode.click();
  await setup.close();
  const prior = await context.newPage();
  const managerUrl = actionUrl + '?view=manage';
  await prior.goto(managerUrl);
  for (const site of [removedSite, retainedSite]) {
    assert.equal((await send(prior, { type: 'addSite', site })).ok, true);
  }
  const oldPause = (await send(prior, { type: 'beginChallenge', action: 'pause' })).challenge;
  assert.equal(oldPause.equations.length, 3);
  if (warm) await prior.close();
  else await context.close();
  await cp(release, installed, { recursive: true, force: true });
  if (warm) {
    const mixed = await context.newPage();
    await mixed.goto(actionUrl);
    const mismatch = await openGame(mixed, removedSite);
    const repair = mismatch.getByRole('button', { name: 'Reload Seatkeeper', exact: true });
    await repair.waitFor();
    assert.deepEqual((await send(mixed, { type: 'getState' })).state, { enabled: true, sites: [removedSite, retainedSite] });
    const retired = new Promise(resolve => oldWorker.once('close', resolve));
    await repair.click().catch(error => { if (!mixed.isClosed()) throw error; });
    await retired;
  } else {
    // Leave the old manager tab open as Chrome starts the new registration.
    context = await launch(true);
    const restored = context.pages().find(page => page.url() === managerUrl)
      ?? await context.waitForEvent('page', page => page.url() === managerUrl);
    await restored.waitForURL(managerUrl);
  }
  // Immediately reopen the action. A cold upgrade must already play without repair.
  const updated = await context.newPage();
  await reopenAction(updated, actionUrl);
  await updated.getByRole('button', { name: 'Remove ' + removedSite }).waitFor();
  const expectedUrl = new URL('/' + releaseManifest.background.service_worker, oldWorkerUrl).href;
  const worker = context.serviceWorkers().find(candidate => candidate.url() === expectedUrl)
    ?? await context.waitForEvent('serviceworker', candidate => candidate.url() === expectedUrl);
  assert.equal(await worker.evaluate(() => chrome.runtime.id), oldId);
  assert.equal(await worker.evaluate(() => chrome.runtime.getManifest().version), releaseManifest.version);
  assert.equal(worker.url(), expectedUrl);
  assert.notEqual(worker.url(), oldWorkerUrl);

  const expired = await send(updated, {
    type: 'setEnabled', enabled: false, challengeId: oldPause.id, answers: { x: '1', y: '2', z: '3' }
  });
  assert.equal(expired.code, 'challengeExpired');
  assert.deepEqual((await send(updated, { type: 'getState' })).state, { enabled: true, sites: [removedSite, retainedSite] });
  const game = await openGame(updated, removedSite);
  for (const direction of await watchArrows(game)) {
    await game.getByRole('button', { name: direction, exact: true }).click();
  }
  await game.waitFor({ state: 'hidden' });
  await updated.getByRole('button', { name: 'Remove ' + retainedSite }).waitFor();
  assert.deepEqual((await send(updated, { type: 'getState' })).state, { enabled: true, sites: [retainedSite] });
  const visit = await context.newPage();
  await visit.goto(siteUrl(removedSite));
  assert.equal(await visit.title(), 'Local test site');
  await visit.goto(siteUrl(retainedSite));
  await visit.waitForURL('chrome-extension://' + oldId + '/blocked.html?site=' + retainedSite);

  if (!warm) return;
  // A later browser start must still run the arrow worker under the original ID.
  await context.close();
  context = await launch();
  const reopened = await context.newPage();
  await reopened.goto(actionUrl);
  assert.equal(await reopened.evaluate(() => chrome.runtime.id), oldId);
  assert.deepEqual((await send(reopened, { type: 'getState' })).state, { enabled: true, sites: [retainedSite] });
  const next = await openGame(reopened, retainedSite);
  await watchArrows(next);
  await next.getByRole('button', { name: 'Keep blocking' }).click();
}

test('a running math installation upgrades through its in-game reload button', { timeout: 90000 }, t => verifyUpgrade(t, true));
test('a cold math installation immediately serves the arrow game after an in-place update', { timeout: 90000 }, t => verifyUpgrade(t, false));

test('the popup automatically recovers from a disconnected and then unanswered initial state read', { timeout: 30000 }, async t => {
  const context = await chromium.launchPersistentContext('', {
    channel: 'chromium', headless: process.env.SEATKEEPER_E2E_HEADED !== '1',
    args: ['--disable-extensions-except=' + release, '--load-extension=' + release]
  });
  t.after(() => context.close());
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker');
  const actionUrl = await worker.evaluate(() => chrome.action.getPopup({}));
  const setup = await context.newPage();
  await setup.goto(actionUrl);
  const saved = await send(setup, { type: 'addSite', site: retainedSite });
  assert.deepEqual(saved.state, { enabled: true, sites: [retainedSite] });
  await setup.close();

  const page = await context.newPage();
  await page.addInitScript(() => {
    const sendMessage = chrome.runtime.sendMessage.bind(chrome.runtime);
    window.initialStateReads = [];
    chrome.runtime.sendMessage = (message, ...args) => {
      if (message?.type !== 'getState') return sendMessage(message, ...args);
      if (window.initialStateReads.length === 0) {
        window.initialStateReads.push('disconnected');
        return Promise.reject(new Error('Could not establish connection. Receiving end does not exist.'));
      }
      if (window.initialStateReads.length === 1) {
        window.initialStateReads.push('unanswered');
        return new Promise(() => {});
      }
      window.initialStateReads.push('sent to worker');
      return sendMessage(message, ...args);
    };
  });
  await page.goto(actionUrl);
  await page.getByRole('button', { name: 'Remove ' + retainedSite, exact: true }).waitFor({ timeout: 20000 });
  assert.deepEqual(await page.evaluate(() => window.initialStateReads), ['disconnected', 'unanswered', 'sent to worker']);
  assert.equal(await page.getByRole('switch', { checked: true }).isVisible(), true);
});
