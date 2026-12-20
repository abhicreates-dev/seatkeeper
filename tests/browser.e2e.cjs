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

const arrowSymbols = { up: '↑', right: '→', down: '↓', left: '←' };
const directionName = direction => direction[0].toUpperCase() + direction.slice(1);

async function waitForProgress(dialog, count) {
  await dialog.locator('#sequence-position').filter({ hasText: count + ' of 4 entered' }).waitFor();
}

// Read each timed word and glyph together at its numbered position.
async function watchSequence(dialog) {
  const sequence = [];
  for (let step = 1; step <= 4; step++) {
    const cue = await dialog.page().waitForFunction(step => {
      const stage = document.querySelector('#challenge-dialog[open]');
      const position = stage?.querySelector('#sequence-position');
      const word = stage?.querySelector('#cue-direction');
      const glyph = stage?.querySelector('#cue-arrow');
      const expected = 'arrow ' + step + ' of 4';
      if (position?.innerText.trim().toLowerCase() === expected && word?.innerText && glyph?.innerText
          && word.checkVisibility() && glyph.checkVisibility()) {
        return { direction: word.innerText.trim().toLowerCase(), symbol: glyph.innerText.trim() };
      }
    }, step, { timeout: 7000 });
    const { direction, symbol } = await cue.jsonValue();
    await cue.dispose();
    assert.ok(Object.hasOwn(arrowSymbols, direction), 'The cue should name a direction');
    assert.equal(symbol, arrowSymbols[direction]);
    sequence.push(direction);
  }
  await waitForProgress(dialog, 0);
  assert.equal(await dialog.locator('#sequence-cue').isVisible(), false);
  assert.equal(await dialog.locator('#cue-direction').textContent(), '');
  return sequence;
}

async function enterArrows(dialog, directions, method) {
  for (const direction of directions) {
    const name = directionName(direction);
    if (method === 'keyboard') await dialog.page().keyboard.press('Arrow' + name);
    else await dialog.getByRole('button', { name, exact: true }).click();
  }
}

function wrongOrder([first, second, third, fourth]) {
  assert.notEqual(first, second, 'Consecutive cues should be distinguishable');
  return [second, first, third, fourth];
}

async function openRemoval(page, site) {
  await page.bringToFront();
  await page.getByRole('button', { name: 'Remove ' + site, exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Unblock ' + site, exact: true });
  await dialog.waitFor();
  return dialog;
}

// Read only the issued ID. All directions come from the visible playback.
async function challengeId(page, site) {
  const id = await page.evaluate(async site => {
    const { seatkeeperChallenges } = await chrome.storage.local.get('seatkeeperChallenges');
    return seatkeeperChallenges?.find(record => record.action === 'removeSite' && record.site === site)?.id;
  }, site);
  assert.ok(id, 'The displayed challenge should have an active ID');
  return id;
}

async function assertExpired(page, site, id, sequence) {
  const reply = await page.evaluate(message => chrome.runtime.sendMessage(message), {
    type: 'removeSite', site, challengeId: id, sequence
  });
  assert.equal(reply.ok, false, 'The correct sequence from a closed challenge must be rejected');
  assert.equal(reply.code, 'challengeExpired');
}

async function assertCleared(page) {
  const dialog = page.locator('#challenge-dialog');
  await dialog.waitFor({ state: 'hidden' });
  for (const selector of ['#cue-direction', '#cue-arrow', '#sequence-position']) {
    assert.equal(await dialog.locator(selector).textContent(), '');
  }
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
  const label = puzzleOpen ? page.locator('#sequence-position') : page.getByRole('heading', { level: 1 });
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

test('the installed extension gates unblocking and pausing with the arrow game across restarts', { timeout: 120000 }, async t => {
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
  const [pauseSequence] = await Promise.all([
    watchSequence(pause),
    (async () => {
      await pause.getByText('Arrow 1 of 4', { exact: true }).waitFor();
      assert.equal(await pause.locator('#arrow-pad').isVisible(), false);
      await manager.keyboard.press('ArrowRight');
    })()
  ]);
  assert.equal((await getState()).enabled, true);
  await checkBlock('distraction.test');
  await enterArrows(pause, wrongOrder(pauseSequence), 'keyboard');
  await pause.locator('#challenge-error').waitFor();
  await waitForProgress(pause, 0);
  assert.equal((await getState()).enabled, true);
  await checkBlock('distraction.test');

  await enterArrows(pause, pauseSequence.slice(0, 1), 'pointer');
  await waitForProgress(pause, 1);
  await pause.getByRole('button', { name: 'Replay sequence' }).click();
  assert.deepEqual(await watchSequence(pause), pauseSequence);
  await enterArrows(pause, pauseSequence, 'pointer');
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
  await challenge.getByText('Arrow 1 of 4', { exact: true }).waitFor();
  await manager.keyboard.press('Escape');
  await assertCleared(manager);
  await checkBlock('distraction.test');

  challenge = await openRemoval(manager, 'distraction.test');
  const cancelledSequence = await watchSequence(challenge);
  const cancelledId = await challengeId(manager, 'distraction.test');
  await checkBlock('distraction.test');
  await challenge.getByRole('button', { name: 'Keep blocking' }).click();
  await assertCleared(manager);
  await assertExpired(manager, 'distraction.test', cancelledId, cancelledSequence);
  assert.deepEqual((await getState()).sites, bothSites);
  await checkBlock('distraction.test');
  await checkCopyAndPrint(manager, false);

  challenge = await openRemoval(manager, 'distraction.test');
  const abandonedSequence = await watchSequence(challenge);
  const abandonedId = await challengeId(manager, 'distraction.test');
  await checkCopyAndPrint(manager, true);
  const key = 'Arrow' + directionName(abandonedSequence[0]);
  await manager.keyboard.down(key);
  await manager.keyboard.down(key);
  await manager.keyboard.up(key);
  await waitForProgress(challenge, 1);
  await challenge.getByRole('button', { name: 'Replay sequence' }).focus();
  await waitForProgress(challenge, 1);
  assert.equal(await manager.evaluate(() => document.hasFocus()), true);
  await tab.bringToFront();
  await manager.waitForFunction(() => !document.hasFocus());
  await assertCleared(manager);
  await checkBlock('distraction.test');
  await manager.bringToFront();
  await assertExpired(manager, 'distraction.test', abandonedId, abandonedSequence);
  assert.deepEqual((await getState()).sites, bothSites);

  challenge = await openRemoval(manager, 'distraction.test');
  const sequence = await watchSequence(challenge);
  assert.notEqual(await challengeId(manager, 'distraction.test'), abandonedId);
  await enterArrows(challenge, wrongOrder(sequence), 'pointer');
  await challenge.locator('#challenge-error').waitFor();
  await waitForProgress(challenge, 0);
  assert.deepEqual((await getState()).sites, bothSites);
  await checkBlock('distraction.test');

  await enterArrows(challenge, sequence, 'keyboard');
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
  await enterArrows(actionChallenge, await watchSequence(actionChallenge), 'pointer');
  await actionChallenge.waitFor({ state: 'hidden' });
  await manager.getByRole('button', { name: 'Remove reddit.com' }).waitFor({ state: 'hidden' });
  const closing = await openRemoval(actionPage, 'another.test');
  const closingSequence = await watchSequence(closing);
  const closingId = await challengeId(actionPage, 'another.test');
  await actionPage.close();
  await manager.bringToFront();
  await assertExpired(manager, 'another.test', closingId, closingSequence);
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
