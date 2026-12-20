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
    headless: process.env.SEATKEEPER_E2E_HEADED !== '1',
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
  await manager.bringToFront();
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
  const row = dialog.locator('#challenge-equations > li');
  const previous = dialog.getByRole('button', { name: 'Previous equation' });
  const next = dialog.getByRole('button', { name: 'Next equation' });
  const equations = [];
  const readPage = async index => {
    await dialog.getByText('Equation ' + (index + 1) + ' of 3', { exact: true }).waitFor();
    await row.first().waitFor();
    assert.equal(await row.count(), 1, 'Only the current equation should be in the document');
    assert.equal(await previous.isEnabled(), index > 0);
    assert.equal(await next.isEnabled(), index < 2);
    return parseEquation(await row.innerText());
  };
  for (let index = 0; index < 3; index++) {
    if (index > 0) await next.click();
    equations.push(await readPage(index));
  }
  for (let index = 1; index >= 0; index--) {
    await previous.click();
    assert.deepEqual(await readPage(index), equations[index]);
  }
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
  await page.bringToFront();
  await page.getByRole('button', { name: 'Remove ' + site, exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Unblock ' + site, exact: true });
  await dialog.waitFor();
  return dialog;
}

// Read only the issued ID. All answers come from paging through the visible UI.
async function challengeId(page, site) {
  const id = await page.evaluate(async site => {
    const { seatkeeperChallenges } = await chrome.storage.local.get('seatkeeperChallenges');
    return seatkeeperChallenges?.find(record => record.action === 'removeSite' && record.site === site)?.id;
  }, site);
  assert.ok(id, 'The displayed challenge should have an active ID');
  return id;
}

async function assertExpired(page, site, id, [x, y, z]) {
  const reply = await page.evaluate(message => chrome.runtime.sendMessage(message), {
    type: 'removeSite', site, challengeId: id, answers: { x: String(x), y: String(y), z: String(z) }
  });
  assert.equal(reply.ok, false, 'Correct answers for the closed puzzle must be rejected');
  assert.equal(reply.code, 'challengeExpired');
}

async function assertCleared(page) {
  const dialog = page.locator('#challenge-dialog');
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(await dialog.locator('#challenge-equations > li').count(), 0);
  const values = await dialog.locator('.challenge-answers input').evaluateAll(fields => fields.map(field => field.value));
  assert.deepEqual(values, ['', '', '']);
}

async function selectPrintedText(page, locator) {
  const center = await locator.evaluate(element => {
    const range = document.createRange();
    range.selectNodeContents(element);
    const rect = range.getBoundingClientRect();
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  });
  await page.mouse.dblclick(center.x, center.y);
  return page.evaluate(() => window.getSelection().toString().trim());
}

async function checkCopyAndPrint(page, puzzleOpen) {
  const label = puzzleOpen ? page.locator('#challenge-equations > li') : page.getByRole('heading', { level: 1 });
  const selection = await selectPrintedText(page, label);
  assert.equal(selection.length === 0, puzzleOpen, 'Only the puzzle should suppress text selection');

  // Ask Chrome to copy and inspect its trusted event after the page handlers.
  // Suppress the final OS action to leave the user's clipboard untouched.
  const copy = await page.evaluate(() => {
    let result;
    function observe(event) {
      result = { trusted: event.isTrusted, prevented: event.defaultPrevented };
      event.preventDefault();
    }
    window.addEventListener('copy', observe);
    try {
      document.execCommand('copy');
    } finally {
      window.removeEventListener('copy', observe);
    }
    return result;
  });
  assert.deepEqual(copy, { trusted: true, prevented: puzzleOpen });

  // Capture Chrome's real print shortcut, without opening a system dialog.
  await page.evaluate(() => {
    window.printShortcut = undefined;
    window.addEventListener('keydown', function observe(event) {
      if (event.key.toLowerCase() !== 'p') return;
      window.printShortcut = { trusted: event.isTrusted, prevented: event.defaultPrevented };
      event.preventDefault();
      window.removeEventListener('keydown', observe);
    });
  });
  await page.keyboard.press('ControlOrMeta+p');
  assert.deepEqual(await page.evaluate(() => window.printShortcut), { trusted: true, prevented: puzzleOpen });
  await page.emulateMedia({ media: 'print' });
  assert.equal(await label.isVisible(), !puzzleOpen, 'Chrome print layout should hide the puzzle');
  await page.emulateMedia({ media: 'screen' });
  assert.equal(await label.isVisible(), true);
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

  await manager.bringToFront();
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
  // Playwright normally makes every tab report that it has focus.
  const session = await context.newCDPSession(manager);
  await session.send('Emulation.setFocusEmulationEnabled', { enabled: false });
  await manager.bringToFront();
  let challenge = await openRemoval(manager, 'distraction.test');
  const cancelledAnswers = await solveDialog(challenge);
  const cancelledId = await challengeId(manager, 'distraction.test');
  await checkBlock('distraction.test');
  await challenge.getByRole('button', { name: 'Keep blocking' }).click();
  await assertCleared(manager);
  await assertExpired(manager, 'distraction.test', cancelledId, cancelledAnswers);
  assert.deepEqual((await getState()).sites, bothSites);
  await checkBlock('distraction.test');
  await checkCopyAndPrint(manager, false);

  challenge = await openRemoval(manager, 'distraction.test');
  const abandonedAnswers = await solveDialog(challenge);
  const abandonedId = await challengeId(manager, 'distraction.test');
  await checkCopyAndPrint(manager, true);
  const x = challenge.getByLabel('x', { exact: true });
  await x.fill(String(abandonedAnswers[0]));
  await challenge.getByRole('button', { name: 'Next equation' }).click();
  await challenge.getByLabel('y', { exact: true }).focus();
  assert.equal(await x.inputValue(), String(abandonedAnswers[0]), 'Internal focus changes preserve progress');
  assert.equal(await manager.evaluate(() => document.hasFocus()), true);
  await tab.bringToFront();
  await manager.waitForFunction(() => !document.hasFocus());
  await assertCleared(manager);
  await checkBlock('distraction.test');
  await manager.bringToFront();
  await assertExpired(manager, 'distraction.test', abandonedId, abandonedAnswers);
  assert.deepEqual((await getState()).sites, bothSites);

  challenge = await openRemoval(manager, 'distraction.test');
  const wrong = await solveDialog(challenge);
  assert.notEqual(await challengeId(manager, 'distraction.test'), abandonedId);
  assert.equal(await challenge.getByLabel('x', { exact: true }).inputValue(), '');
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
  await manager.bringToFront();
  await manager.getByRole('button', { name: 'Add reddit.com' }).click();
  const actionChallenge = await openRemoval(actionPage, 'reddit.com');
  await submitAnswers(actionChallenge, await solveDialog(actionChallenge));
  await actionChallenge.waitFor({ state: 'hidden' });
  await manager.getByRole('button', { name: 'Remove reddit.com' }).waitFor({ state: 'hidden' });
  const closing = await openRemoval(actionPage, 'another.test');
  const closingAnswers = await solveDialog(closing);
  const closingId = await challengeId(actionPage, 'another.test');
  await actionPage.close();
  await manager.bringToFront();
  await assertExpired(manager, 'another.test', closingId, closingAnswers);
  await checkBlock('another.test');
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
