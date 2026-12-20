const assert = require('node:assert/strict');
const { mkdtemp, rm } = require('node:fs/promises');
const http = require('node:http');
const { tmpdir } = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { chromium } = require('playwright-core');

// All .test domains resolve to this fixture, even for the unblocked requests.
// If a blocked document reaches the server, the test can detect the leak.
const extension = path.resolve(__dirname, '../extension');

async function launch(profile) {
  return chromium.launchPersistentContext(profile, {
    channel: 'chromium',
    headless: true,
    colorScheme: 'light',
    viewport: { width: 1280, height: 800 },
    args: [
      '--load-extension=' + extension,
      '--disable-extensions-except=' + extension,
      '--host-resolver-rules=MAP *.test 127.0.0.1',
      '--no-proxy-server'
    ]
  });
}

async function assertDarkPage(page) {
  const theme = await page.evaluate(() => {
    const swatch = document.createElement('canvas').getContext('2d');
    for (const element of [document.documentElement, document.body]) {
      swatch.fillStyle = getComputedStyle(element).backgroundColor;
      swatch.fillRect(0, 0, 1, 1);
    }
    return {
      prefersLight: matchMedia('(prefers-color-scheme: light)').matches,
      scheme: getComputedStyle(document.documentElement).colorScheme,
      background: Array.from(swatch.getImageData(0, 0, 1, 1).data)
    };
  });
  assert.equal(theme.prefersLight, true);
  assert.deepEqual(theme.scheme.split(/\s+/).filter(token => token !== 'only'), ['dark']);
  const [red, green, blue, alpha] = theme.background;
  assert.equal(alpha, 255);
  assert.ok(0.2126 * red + 0.7152 * green + 0.0722 * blue < 128, 'the page must have a dark background');
}

async function getManager(context, base) {
  const page = await context.newPage();
  await page.goto(base + '/popup.html?view=manage');
  await page.getByLabel('Add a website').waitFor();
  return page;
}

async function add(manager, value) {
  const input = manager.getByLabel('Add a website');
  await input.fill(value);
  await input.press('Enter');
}

// Read the equations a person sees, including a minus sign or an implicit 1.
function parseEquation(text) {
  const line = text.replace(/\s/g, '').replaceAll('−', '-');
  const parts = /^([+-]?\d*)x([+-]\d*)y([+-]\d*)z=([+-]?\d+)$/.exec(line);
  assert.ok(parts, 'Expected a readable x, y, z equation: ' + text);
  const coefficient = term => Number(term + (/\d$/.test(term) ? '' : '1'));
  return [...parts.slice(1, 4).map(coefficient), Number(parts[4])];
}

function determinant([[a, b, c], [d, e, f], [g, h, i]]) {
  return a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g);
}

async function solveDialog(dialog) {
  const rows = dialog.getByRole('listitem');
  await rows.nth(2).waitFor();
  const equations = (await rows.allInnerTexts()).map(parseEquation);
  assert.equal(equations.length, 3);
  const denominator = determinant(equations);
  assert.notEqual(denominator, 0, 'The printed equations must have a unique solution');
  // Cramer's rule substitutes the printed totals for each variable's column.
  return [0, 1, 2].map(column => {
    const matrix = equations.map(row => row.slice(0, 3).map((value, index) => index === column ? row[3] : value));
    const solution = determinant(matrix) / denominator;
    assert.ok(Number.isSafeInteger(solution), 'The printed equations must have integer answers');
    return solution;
  });
}

async function submitAnswers(dialog, answers) {
  for (const [index, variable] of ['x', 'y', 'z'].entries()) {
    await dialog.getByLabel(variable, { exact: true }).fill(String(answers[index]));
  }
  await dialog.locator('button[type="submit"]').click();
}

async function openRemoval(page, site) {
  await page.getByRole('button', { name: 'Remove ' + site, exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Unblock ' + site, exact: true });
  await dialog.waitFor();
  return dialog;
}

test('the installed extension blocks and manages sites across browser restarts', { timeout: 90000 }, async t => {
  const hits = [];
  const server = http.createServer((request, response) => {
    hits.push({ host: request.headers.host.split(':')[0], path: request.url });
    response.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' });
    response.end('<html lang="en"><title>Fixture</title><body>Local test site</body></html>');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const site = host => 'http://' + host + ':' + server.address().port;
  const profile = await mkdtemp(path.join(tmpdir(), 'seatkeeper-e2e-'));
  let context;
  t.after(async () => {
    try {
      await context?.close();
    } finally {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
      await rm(profile, { recursive: true, force: true });
    }
  });

  context = await launch(profile);
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker');
  const base = worker.url().split('/').slice(0, 3).join('/');
  let manager = await getManager(context, base);
  await assertDarkPage(manager);
  let tab = await context.newPage();
  const getState = () => manager.evaluate(async () => {
    const reply = await chrome.runtime.sendMessage({ type: 'getState' });
    return reply.state;
  });

  assert.deepEqual(await getState(), { enabled: true, sites: [] });
  await add(manager, 'chrome://extensions');
  await manager.locator('[aria-invalid="true"]').waitFor();
  assert.deepEqual((await getState()).sites, []);
  await add(manager, site('DISTRACTION.test') + '/feed?secret=never-store-me');
  const remove = () => manager.getByRole('button', { name: /remove distraction\.test/i });
  await remove().waitFor();
  assert.deepEqual((await getState()).sites, ['distraction.test']);

  const checkBlock = async (host, blockedSite = host) => {
    await tab.goto(site(host) + '/feed?secret=never-store-me');
    await tab.waitForURL(base + '/blocked.html?site=' + blockedSite);
    assert.equal(await tab.locator('#blocked-site').textContent(), blockedSite);
    assert.ok((await tab.getByRole('heading', { level: 1 }).textContent()).trim());
    assert.equal(hits.some(hit => hit.host === host && hit.path === '/feed?secret=never-store-me'), false,
      'A blocked document must never reach the fixture server');
  };
  await checkBlock('distraction.test');
  await checkBlock('videos.distraction.test', 'distraction.test');
  const messages = new Set();
  for (let index = 0; index < 8; index += 1) {
    await tab.reload();
    messages.add(await tab.getByRole('heading', { level: 1 }).textContent());
  }
  assert.equal(messages.size, 8, 'eight consecutive visits should give eight different lines');

  await tab.goto(site('alsodistraction.test'));
  assert.equal(await tab.title(), 'Fixture');
  // A blocked domain can supply embeds. The blocking rule applies to top-level sites.
  const framePromise = tab.waitForEvent('framenavigated', frame => frame.url().endsWith('/embed'));
  await tab.evaluate(src => {
    const frame = document.createElement('iframe');
    frame.src = src;
    document.body.append(frame);
  }, site('distraction.test') + '/embed');
  await framePromise;
  assert.ok(hits.some(hit => hit.host === 'distraction.test' && hit.path === '/embed'));

  await manager.getByRole('switch').click();
  const pause = manager.getByRole('dialog', { name: 'Pause blocking', exact: true });
  await pause.waitFor();
  assert.equal((await getState()).enabled, true);
  await checkBlock('distraction.test');
  await submitAnswers(pause, await solveDialog(pause));
  await manager.getByRole('switch', { checked: false }).waitFor();
  await tab.goto(site('distraction.test'));
  assert.equal(await tab.title(), 'Fixture');
  await context.close();
  context = await launch(profile);
  manager = await getManager(context, base);
  assert.deepEqual(await getState(), { enabled: false, sites: ['distraction.test'] });
  await remove().waitFor();
  await manager.getByRole('switch').click();
  await manager.getByRole('switch', { checked: true }).waitFor();
  assert.equal(await manager.getByRole('dialog').count(), 0, 'Resuming should be immediate');
  tab = await context.newPage();
  await checkBlock('distraction.test');

  await assertDarkPage(tab);
  assert.equal(await tab.locator('header, [role="banner"], .masthead').count(), 0);
  assert.equal(await tab.getByRole('link', { name: /manage blocklist/i, includeHidden: true }).count(), 0);
  assert.equal(await tab.locator('a[href*="popup.html"]').count(), 0);
  const closed = tab.waitForEvent('close');
  await tab.getByRole('button', { name: /back to work/i }).click();
  await closed;

  tab = await context.newPage();
  await add(manager, 'another.test');
  await manager.getByRole('button', { name: 'Remove another.test' }).waitFor();
  const bothSites = ['distraction.test', 'another.test'];
  let challenge = await openRemoval(manager, 'distraction.test');
  await checkBlock('distraction.test');
  await challenge.getByRole('button', { name: 'Keep blocking' }).click();
  await challenge.waitFor({ state: 'hidden' });
  assert.deepEqual((await getState()).sites, bothSites);
  await checkBlock('distraction.test');

  challenge = await openRemoval(manager, 'distraction.test');
  const wrong = await solveDialog(challenge);
  wrong[0] = wrong[0] === 0 ? 1 : 0;
  await submitAnswers(challenge, wrong);
  await challenge.locator('#challenge-error').waitFor();
  assert.deepEqual((await getState()).sites, bothSites);
  await checkBlock('distraction.test');

  await submitAnswers(challenge, await solveDialog(challenge));
  await challenge.waitFor({ state: 'hidden' });
  await remove().waitFor({ state: 'hidden' });
  await tab.goto(site('distraction.test'));
  assert.equal(await tab.title(), 'Fixture');
  await checkBlock('another.test');
  assert.deepEqual(await getState(), { enabled: true, sites: ['another.test'] });

  await manager.getByRole('button', { name: 'Undo' }).click();
  await remove().waitFor();
  await checkBlock('distraction.test');
  await add(manager, 'distraction.test');
  await manager.locator('[aria-invalid="true"]').waitFor();
  assert.deepEqual((await getState()).sites, ['another.test', 'distraction.test']);

  const actionUrl = await manager.evaluate(() => chrome.action.getPopup({}));
  const actionPage = await context.newPage();
  await actionPage.goto(actionUrl);
  await manager.getByRole('button', { name: 'Add reddit.com' }).click();
  const actionChallenge = await openRemoval(actionPage, 'reddit.com');
  await submitAnswers(actionChallenge, await solveDialog(actionChallenge));
  await actionChallenge.waitFor({ state: 'hidden' });
  await manager.getByRole('button', { name: 'Remove reddit.com' }).waitFor({ state: 'hidden' });
  // Visit before opening the popup. Chrome must have restored the redirect on its own.
  await context.close();
  context = await launch(profile);
  tab = await context.newPage();
  await checkBlock('distraction.test');
  for (const other of context.pages()) {
    if (other !== tab) await other.close();
  }
  await tab.getByRole('button', { name: /back to work/i }).click();
  await tab.waitForURL(url => !url.href.startsWith(base), { waitUntil: 'commit' });
  assert.match(tab.url(), /^chrome:\/\/(newtab|new-tab-page)\//);
});
