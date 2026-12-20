import assert from 'node:assert/strict';
import test from 'node:test';
import { buildRules, matchingSite, normalizeSite, readPreferences } from '../extension/worker/arrows-v1/site-rules.js';

const origin = 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/';

test('parses domains, ports and pasted URLs without keeping browsing details', () => {
  for (const [input, expected] of [
    [' Example.COM. ', 'example.com'],
    ['https://www.EXAMPLE.com:8080/watch?q=private#history', 'www.example.com'],
    ['sub.example.com:3000/page', 'sub.example.com'],
    ['bücher.de', 'xn--bcher-kva.de'],
    ['LOCALHOST:8080', 'localhost'],
    ['http://127.0.0.1:80', '127.0.0.1'],
    ['[0:0:0:0:0:0:0:1]:5173', '[::1]']
  ]) assert.equal(normalizeSite(input), expected);
});

test('rejects unsupported schemes, credentials and malformed domain input', () => {
  for (const input of [
    undefined, {}, '', ' ', 'some words', 'example', 'https://', 'chrome://settings/',
    'file:///tmp/test', 'ftp://example.com', 'user@example.com', 'http://u:p@example.com/',
    '*.example.com', '-test.example.com', 'test..com', 'example.com..', 'example.com:bad',
    'examp\nle.com', 'example.com\\other.com', 'a'.repeat(64) + '.com'
  ]) assert.throws(() => normalizeSite(input), /Enter a domain/);
});

test('recovers saved settings, removing malformed and duplicated entries', () => {
  assert.deepEqual(readPreferences(undefined), { sites: [], enabled: true });
  assert.deepEqual(readPreferences({ enabled: false, sites: [null, 'EXAMPLE.COM', 'example.com', '*', 'localhost'] }),
    { sites: ['example.com', 'localhost'], enabled: false });
});

test('uses exact hostname boundaries and the closest saved domain', () => {
  const sites = ['example.com', 'news.example.com'];
  assert.equal(matchingSite('http://x.news.example.com.:8090/path', sites), 'news.example.com');
  assert.equal(matchingSite('https://EXAMPLE.COM/', sites), 'example.com');
  assert.equal(matchingSite('https://www.example.com/', sites), 'example.com');
  for (const url of ['https://anotherexample.com', 'https://example.com.other.test', 'about:blank',
    'file://example.com/path', origin + 'blocked.html?site=example.com']) {
    assert.equal(matchingSite(url, sites), undefined);
  }
});

test('rules redirect only main frames and reveal only the saved site', () => {
  const state = { sites: ['example.com', 'sub.example.com', '[::1]'], enabled: true };
  const rules = buildRules(state, origin);
  for (const [index, rule] of rules.entries()) {
    const target = new URL(rule.action.redirect.url);
    assert.equal(target.pathname, '/blocked.html');
    assert.deepEqual([...target.searchParams], [['site', state.sites[index]]]);
    assert.deepEqual(rule.condition.resourceTypes, ['main_frame']);
    assert.ok(rule.condition.requestDomains.includes(state.sites[index]));
    assert.equal(rule.condition.urlFilter, '|http');
  }
  assert.ok(rules[1].priority > rules[0].priority);
  assert.deepEqual(buildRules({ ...state, enabled: false }, origin), []);
});

function event() {
  const listeners = [];
  return {
    addListener(listener) { listeners.push(listener); },
    fire(...args) { return listeners.map(listener => listener(...args)); }
  };
}

let generation = 0;
async function startWorker(environment) {
  globalThis.self = new EventTarget();
  const runtime = {
    getURL: path => origin + path.replace(/^\//, ''),
    onInstalled: event(), onStartup: event(), onMessage: event()
  };
  const tabs = {
    onActivated: event(), onUpdated: event(),
    query: async () => environment.tab ? [structuredClone(environment.tab)] : [],
    get: async () => structuredClone(environment.tab),
    update: async (id, { url }) => { environment.tab = { ...environment.tab, id, url }; }
  };
  const windows = { WINDOW_ID_NONE: -1, onFocusChanged: event() };
  globalThis.chrome = {
    runtime, tabs, windows,
    storage: { local: {
      get: async () => structuredClone(environment.storage ?? {}),
      set: async item => {
        if (environment.failWrite) throw new Error('Simulated write failure');
        environment.storage = { ...environment.storage, ...structuredClone(item) };
      }
    } },
    declarativeNetRequest: {
      getDynamicRules: async () => structuredClone(environment.rules ?? []),
      updateDynamicRules: async ({ removeRuleIds, addRules }) => {
        if (environment.failRules) throw new Error('Simulated rule failure');
        environment.rules = [
          ...(environment.rules ?? []).filter(rule => !removeRuleIds.includes(rule.id)),
          ...structuredClone(addRules)
        ];
      }
    }
  };
  await import('../extension/worker/arrows-v1/background.js?worker=' + ++generation);
  const send = (type, fields = {}) => new Promise(resolve => {
    assert.deepEqual(runtime.onMessage.fire({ type, ...fields }, {}, resolve), [true]);
  });
  return { send, runtime, tabs, windows };
}

async function solveChallenge(send, action, site) {
  const reply = await send('beginChallenge', { action, site });
  assert.equal(reply.ok, true, reply.error);
  const { id, sequence } = reply.challenge;
  assert.deepEqual(Object.keys(reply.challenge).sort(), ['id', 'sequence']);
  assert.equal(typeof id, 'string');
  assert.equal(sequence.length, 4);
  for (const [index, direction] of sequence.entries()) {
    assert.ok(['up', 'right', 'down', 'left'].includes(direction));
    assert.notEqual(direction, sequence[index - 1]);
  }
  return { challengeId: id, sequence: [...sequence] };
}

test('concurrent popup mutations preserve all changes and disabled lists survive a restart', async () => {
  const env = {};
  let worker = await startWorker(env);
  assert.deepEqual(await worker.send('getState'), { ok: true, state: { sites: [], enabled: true } });
  const replies = await Promise.all([
    worker.send('addSite', { site: 'https://first.test/private?token=no' }),
    worker.send('addSite', { site: 'second.test' }),
    worker.send('addSite', { site: 'FIRST.test' })
  ]);
  assert.deepEqual(replies.map(reply => reply.ok), [true, true, false]);
  assert.deepEqual(env.storage.seatkeeper.sites, ['first.test', 'second.test']);
  assert.equal(env.rules.length, 2);
  await worker.send('setEnabled', { enabled: false, ...await solveChallenge(worker.send, 'pause') });
  assert.equal(env.rules.length, 0);
  worker = await startWorker(env);
  assert.deepEqual((await worker.send('getState')).state, { sites: ['first.test', 'second.test'], enabled: false });
  const solved = await solveChallenge(worker.send, 'removeSite', 'first.test');
  await Promise.all([worker.send('removeSite', { site: 'first.test', ...solved }), worker.send('setEnabled', { enabled: true })]);
  assert.deepEqual(env.rules, buildRules({ sites: ['second.test'], enabled: true }, origin));
});

test('a failed save rolls back active rules and a failed rule update preserves preferences', async t => {
  t.mock.method(console, 'error', () => {});
  const env = {};
  const { send } = await startWorker(env);
  await send('addSite', { site: 'first.test' });
  const originalRules = structuredClone(env.rules);
  env.failWrite = true;
  assert.equal((await send('addSite', { site: 'failed.test' })).ok, false);
  assert.deepEqual(env.rules, originalRules);
  env.failWrite = false;
  const solved = await solveChallenge(send, 'pause');
  env.failRules = true;
  assert.equal((await send('setEnabled', { enabled: false, ...solved })).ok, false);
  assert.deepEqual((await send('getState')).state, { sites: ['first.test'], enabled: true });
  env.failRules = false;
  assert.equal((await send('addSite', { site: 'retry.test' })).ok, true);
});

test('a restarted worker repairs rules from local preferences after an interrupted commit', async () => {
  const saved = { sites: ['saved.test'], enabled: true };
  const env = { storage: { seatkeeper: saved }, rules: buildRules({ sites: ['stale.test'], enabled: true }, origin) };
  const { runtime, send } = await startWorker(env);
  runtime.onStartup.fire();
  await send('getState');
  assert.deepEqual(env.rules, buildRules(saved, origin));
});

test('adding, switching to a tab, restoring a page, and enabling recheck the active site', async () => {
  const target = { active: true, id: 4, status: 'complete', url: 'https://sub.example.test/path?q=private' };
  const env = { tab: structuredClone(target) };
  const { tabs, windows, send } = await startWorker(env);
  const expected = origin + 'blocked.html?site=example.test';
  await send('addSite', { site: 'example.test' });
  assert.equal(env.tab.url, expected);

  for (const activate of [
    () => tabs.onActivated.fire({ tabId: target.id }),
    () => tabs.onUpdated.fire(target.id, { status: 'complete' }, target),
    () => windows.onFocusChanged.fire(1)
  ]) {
    env.tab = structuredClone(target);
    activate();
    await send('getState');
    assert.equal(env.tab.url, expected);
  }
  await send('setEnabled', { enabled: false, ...await solveChallenge(send, 'pause') });
  env.tab = structuredClone(target);
  tabs.onActivated.fire({ tabId: target.id });
  await send('getState');
  assert.equal(env.tab.url, target.url);
  await send('setEnabled', { enabled: true });
  assert.equal(env.tab.url, expected);
});

test('pausing with an empty list requires a solution and removing from a paused list also requires one', async () => {
  const env = {};
  const { send } = await startWorker(env);
  assert.equal((await send('setEnabled', { enabled: false })).code, 'challengeExpired');
  const pause = await solveChallenge(send, 'pause');
  const [first, second, third, fourth] = pause.sequence;
  for (const sequence of [
    undefined, null, {}, pause.sequence.join(','), [], [first, second, third], [...pause.sequence, first],
    [second, first, third, fourth], [first.toUpperCase(), second, third, fourth], [0, second, third, fourth]
  ]) {
    assert.equal((await send('setEnabled', { enabled: false, ...pause, sequence })).code, 'wrongAnswer');
  }
  assert.deepEqual(await send('getState'), { ok: true, state: { enabled: true, sites: [] } });
  assert.equal((await send('setEnabled', { enabled: false, ...pause })).ok, true);
  assert.equal((await send('setEnabled', { enabled: false, ...pause })).code, 'challengeExpired');
  await send('addSite', { site: 'example.test' });
  assert.equal((await send('removeSite', { site: 'example.test' })).code, 'challengeExpired');
  const remove = await solveChallenge(send, 'removeSite', 'example.test');
  assert.equal((await send('removeSite', { site: 'example.test', ...remove })).ok, true);
  assert.equal((await send('setEnabled', { enabled: true })).ok, true);
  assert.equal((await send('setEnabled', { enabled: false, ...pause })).code, 'challengeExpired');
});

test('old math challenges expire on upgrade while settings and valid arrow sessions survive', async () => {
  const saved = { enabled: true, sites: ['example.test'] };
  const legacy = { id: 'old-math', action: 'removeSite', site: 'example.test', equations: [
    { x: 2, y: 0, z: 0, total: 2 }, { x: 0, y: 3, z: 0, total: 6 }, { x: 0, y: 0, z: 4, total: 12 }
  ] };
  const valid = { id: 'arrow-game', action: 'pause', site: null, sequence: ['left', 'up', 'down', 'right'] };
  const env = { storage: { seatkeeper: saved, seatkeeperChallenges: [legacy, valid] } };
  const { send } = await startWorker(env);
  for (const submission of [{ answers: { x: '1', y: '2', z: '3' } }, { sequence: valid.sequence }]) {
    const reply = await send('removeSite', { site: 'example.test', challengeId: legacy.id, ...submission });
    assert.equal(reply.code, 'challengeExpired');
  }
  assert.deepEqual((await send('getState')).state, saved);
  assert.deepEqual(env.rules, buildRules(saved, origin));
  const replacement = await solveChallenge(send, 'removeSite', 'example.test');
  assert.ok(env.storage.seatkeeperChallenges.every(record => !('equations' in record)));
  assert.equal((await send('setEnabled', { enabled: false, challengeId: valid.id, sequence: valid.sequence })).ok, true);
  assert.equal((await send('removeSite', { site: 'example.test', ...replacement })).ok, true);
});

test('challenge is tied to its action and site, survives worker restart and cannot be replayed after undo', async () => {
  const env = { storage: { seatkeeper: { enabled: true, sites: ['one.test', 'two.test'] } } };
  let { send } = await startWorker(env);
  const superseded = await solveChallenge(send, 'removeSite', 'one.test');
  const removeOne = await solveChallenge(send, 'removeSite', 'one.test');
  const removeTwo = await solveChallenge(send, 'removeSite', 'two.test');
  const pause = await solveChallenge(send, 'pause');
  assert.notEqual(superseded.challengeId, removeOne.challengeId);
  ({ send } = await startWorker(env));
  assert.equal((await send('removeSite', { site: 'one.test', ...superseded })).code, 'challengeExpired');
  assert.equal((await send('removeSite', { site: 'two.test', ...removeOne })).code, 'challengeExpired');
  assert.equal((await send('setEnabled', { enabled: false, ...removeOne })).code, 'challengeExpired');
  assert.equal((await send('removeSite', { site: 'one.test', ...pause })).code, 'challengeExpired');
  assert.deepEqual((await send('getState')).state, { enabled: true, sites: ['one.test', 'two.test'] });
  assert.equal(env.rules.length, 2);

  const submissions = await Promise.all([
    send('removeSite', { site: 'one.test', ...removeOne }),
    send('removeSite', { site: 'one.test', ...removeOne })
  ]);
  assert.equal(submissions[0].ok, true);
  assert.equal(submissions[1].code, 'challengeExpired');
  await send('addSite', { site: 'one.test' });
  assert.equal((await send('removeSite', { site: 'one.test', ...removeOne })).code, 'challengeExpired');
  assert.equal((await send('removeSite', { site: 'two.test', ...removeTwo })).ok, true);
  assert.equal((await send('setEnabled', { enabled: false, ...pause })).ok, true);
  assert.deepEqual((await send('getState')).state, { enabled: false, sites: ['one.test'] });
});

test('failed rule or storage updates leave the solved challenge available for a retry', async t => {
  t.mock.method(console, 'error', () => {});
  const env = {};
  const { send } = await startWorker(env);
  await send('addSite', { site: 'example.test' });
  const solved = await solveChallenge(send, 'removeSite', 'example.test');
  const remove = () => send('removeSite', { site: 'example.test', ...solved });
  for (const failure of ['failRules', 'failWrite']) {
    env[failure] = true;
    assert.equal((await remove()).ok, false);
    env[failure] = false;
    assert.deepEqual((await send('getState')).state.sites, ['example.test']);
    assert.equal(env.rules.length, 1);
  }
  assert.equal((await remove()).ok, true);
  assert.deepEqual(env.storage.seatkeeperChallenges, []);
  assert.equal(env.rules.length, 0);
});

test('cancelled removal and pause challenges stay revoked after restart without changing blocking', async () => {
  const saved = { enabled: true, sites: ['one.test', 'two.test'] };
  const env = { storage: { seatkeeper: saved } };
  let { send } = await startWorker(env);
  const removeOne = await solveChallenge(send, 'removeSite', 'one.test');
  const removeTwo = await solveChallenge(send, 'removeSite', 'two.test');
  const pause = await solveChallenge(send, 'pause');
  const rules = structuredClone(env.rules);
  const replies = await Promise.all([removeOne, pause, removeOne].map(({ challengeId }) =>
    send('cancelChallenge', { challengeId })));
  assert.deepEqual(replies, [{ ok: true }, { ok: true }, { ok: true }]);

  ({ send } = await startWorker(env));
  assert.equal((await send('removeSite', { site: 'one.test', ...removeOne })).code, 'challengeExpired');
  assert.equal((await send('setEnabled', { enabled: false, ...pause })).code, 'challengeExpired');
  assert.deepEqual(env.storage.seatkeeper, saved);
  assert.deepEqual(env.rules, rules);
  assert.deepEqual(env.storage.seatkeeperChallenges.map(record => record.id), [removeTwo.challengeId]);
  assert.equal((await send('removeSite', { site: 'two.test', ...removeTwo })).ok, true);
});

test('a late cancellation of an old ID preserves the replacement, and a queued cancellation wins over submission', async () => {
  const saved = { enabled: true, sites: ['one.test'] };
  const env = { storage: { seatkeeper: saved } };
  const { send } = await startWorker(env);
  const old = await solveChallenge(send, 'removeSite', 'one.test');
  const [replacement, cancelledOld] = await Promise.all([
    solveChallenge(send, 'removeSite', 'one.test'),
    send('cancelChallenge', { challengeId: old.challengeId })
  ]);
  assert.deepEqual(cancelledOld, { ok: true });
  const pause = await solveChallenge(send, 'pause');
  const [cancelled, submission] = await Promise.all([
    send('cancelChallenge', { challengeId: pause.challengeId }),
    send('setEnabled', { enabled: false, ...pause })
  ]);
  assert.deepEqual(cancelled, { ok: true });
  assert.equal(submission.code, 'challengeExpired');
  assert.deepEqual((await send('getState')).state, saved);
  assert.deepEqual(env.rules, buildRules(saved, origin));
  assert.equal((await send('removeSite', { site: 'one.test', ...replacement })).ok, true);
});
