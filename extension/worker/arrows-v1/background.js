import {
  blockedPage, buildRules, InputError, matchingSite, normalizeSite, readPreferences
} from './site-rules.js';
import {
  beginChallenge, cancelChallenge, ChallengeError, CHALLENGES_KEY, remainingChallengesAfterSolve, staleChallenge
} from './challenge.js';

const SETTINGS_KEY = 'seatkeeper';
const extensionUrl = chrome.runtime.getURL('/');
const dnr = chrome.declarativeNetRequest;
let preferences;
let queue = Promise.resolve();

// A restored Seatkeeper tab can keep the old worker active during an unpacked update.
self.addEventListener('install', event => event.waitUntil(self.skipWaiting()));
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));

// The popup and options tab can submit at the same time. Each operation reads
// the state committed by its predecessor, including after a failed operation.
function enqueue(operation) {
  const result = queue.then(operation);
  queue = result.catch(() => {});
  return result;
}

function sameRule(existing, desired) {
  const condition = existing?.condition;
  const domains = condition?.requestDomains || [];
  return existing?.priority === desired.priority
    && existing.action?.type === 'redirect'
    && existing.action.redirect?.url === desired.action.redirect.url
    && condition?.urlFilter === desired.condition.urlFilter
    && condition.resourceTypes?.length === 1
    && condition.resourceTypes[0] === 'main_frame'
    && domains.length === desired.condition.requestDomains.length
    && desired.condition.requestDomains.every(domain => domains.includes(domain));
}

async function applyRules(state) {
  const installed = await dnr.getDynamicRules();
  const byId = new Map(installed.map(rule => [rule.id, rule]));
  const addRules = [];
  for (const desired of buildRules(state, extensionUrl)) {
    if (sameRule(byId.get(desired.id), desired)) byId.delete(desired.id);
    else addRules.push(desired);
  }
  const removeRuleIds = [...byId.keys()];
  if (removeRuleIds.length || addRules.length) {
    // Chrome validates and applies both halves as one atomic ruleset update.
    await dnr.updateDynamicRules({ removeRuleIds, addRules });
  }
}

async function loadPreferences() {
  if (preferences) return preferences;
  const saved = (await chrome.storage.local.get(SETTINGS_KEY))[SETTINGS_KEY];
  const restored = readPreferences(saved);
  await applyRules(restored);
  const alreadySaved = saved?.enabled === restored.enabled && Array.isArray(saved.sites)
    && saved.sites.length === restored.sites.length
    && saved.sites.every((site, index) => site === restored.sites[index]);
  if (!alreadySaved) {
    await chrome.storage.local.set({ [SETTINGS_KEY]: restored });
  }
  preferences = restored;
  return restored;
}

async function savePreferences(previous, next, remainingChallenges) {
  await applyRules(next);
  try {
    const changes = { [SETTINGS_KEY]: next };
    if (remainingChallenges) changes[CHALLENGES_KEY] = remainingChallenges;
    await chrome.storage.local.set(changes);
  } catch (error) {
    // On a write failure, restore the live rules from the saved preferences.
    // Clearing the cache also forces another repair at the next request.
    preferences = undefined;
    await applyRules(previous);
    throw error;
  }
  preferences = next;
}

async function redirectIfBlocked(tab, sites) {
  const site = matchingSite(tab?.pendingUrl || tab?.url, sites);
  if (site && tab.active && Number.isInteger(tab.id)) {
    await chrome.tabs.update(tab.id, { url: blockedPage(extensionUrl, site) });
  }
}

async function activeTab(windowQuery) {
  const [tab] = await chrome.tabs.query({ active: true, ...windowQuery });
  return tab;
}

function recheckTab(getTab) {
  if (preferences && (!preferences.enabled || !preferences.sites.length)) return;
  enqueue(async () => {
    const state = await loadPreferences();
    if (state.enabled && state.sites.length) await redirectIfBlocked(await getTab(), state.sites);
  }).catch(() => {}); // The tab or window may already have closed.
}

async function handleMessage(message) {
  if (message?.type === 'cancelChallenge') {
    await cancelChallenge(message.challengeId);
    return {};
  }
  const state = await loadPreferences();
  let next;
  let remainingChallenges;
  let activeSites = [];
  switch (message?.type) {
    case 'getState':
      return { state };
    case 'beginChallenge': {
      if (message.action === 'removeSite') {
        const site = normalizeSite(message.site);
        if (!state.sites.includes(site)) throw staleChallenge('This site is no longer on your blocklist.');
        return { challenge: await beginChallenge('removeSite', site) };
      }
      if (message.action !== 'pause') throw new InputError('Unknown challenge action.');
      if (!state.enabled) throw staleChallenge('Blocking is already paused.');
      return { challenge: await beginChallenge('pause') };
    }
    case 'addSite': {
      const site = normalizeSite(message.site);
      if (state.sites.includes(site)) throw new InputError('This site is already on your list.');
      const maxSites = dnr.MAX_NUMBER_OF_UNSAFE_DYNAMIC_RULES ?? 5000;
      if (state.sites.length >= maxSites) throw new InputError('Your list is full. Remove a site to add another.');
      next = { ...state, sites: [...state.sites, site] };
      if (state.enabled) activeSites = [site];
      break;
    }
    case 'removeSite': {
      const site = normalizeSite(message.site);
      if (!state.sites.includes(site)) {
        if (message.challengeId) throw staleChallenge();
        return { state };
      }
      remainingChallenges = await remainingChallengesAfterSolve(message, 'removeSite', site);
      next = { ...state, sites: state.sites.filter(saved => saved !== site) };
      break;
    }
    case 'setEnabled': {
      if (typeof message.enabled !== 'boolean') throw new InputError('Choose an on or off setting.');
      if (state.enabled === message.enabled) {
        if (!message.enabled && message.challengeId) throw staleChallenge();
        return { state };
      }
      if (!message.enabled) remainingChallenges = await remainingChallengesAfterSolve(message, 'pause');
      next = { ...state, enabled: message.enabled };
      if (next.enabled) activeSites = next.sites;
      break;
    }
    default:
      throw new InputError('Unknown Seatkeeper request.');
  }
  await savePreferences(state, next, remainingChallenges);
  if (activeSites.length) {
    // A tab may close or lose host access between the query and the update.
    // Its navigation is best effort. The stored list and rules are committed.
    try {
      await redirectIfBlocked(await activeTab({ lastFocusedWindow: true }), activeSites);
    } catch { /* A closed tab has nothing to redirect. */ }
  }
  return { state: next };
}

function warmUp() {
  enqueue(loadPreferences).catch(error => console.error('Seatkeeper could not load its settings.', error));
}

chrome.runtime.onInstalled.addListener(warmUp);
chrome.runtime.onStartup.addListener(warmUp);

// Switching to an existing document or restoring it from the back/forward
// cache may issue no network request for the declarative rule to intercept.
chrome.tabs.onActivated.addListener(({ tabId }) => recheckTab(() => chrome.tabs.get(tabId)));
chrome.windows.onFocusChanged.addListener(windowId => {
  if (windowId !== chrome.windows.WINDOW_ID_NONE) recheckTab(() => activeTab({ windowId }));
});
chrome.tabs.onUpdated.addListener((tabId, change, tab) => {
  if (!tab.active || tab.status !== 'complete' || !(change.url || change.status)) return;
  if (!/^https?:\/\//i.test(tab.url || '')) return;
  if (preferences && !matchingSite(tab.url, preferences.sites)) return;
  recheckTab(() => chrome.tabs.get(tabId));
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  enqueue(() => handleMessage(message)).then(
    result => sendResponse({ ok: true, ...result }),
    error => {
      if (!(error instanceof InputError)) console.error('Seatkeeper settings error.', error);
      sendResponse({
        ok: false,
        error: error instanceof InputError ? error.message : 'Couldn’t update Seatkeeper. Please try again.',
        ...(error instanceof ChallengeError ? { code: error.code } : {})
      });
    }
  );
  return true;
});
