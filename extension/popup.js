const byId = id => document.getElementById(id);
const input = byId("site");
const list = byId("site-list");
const power = byId("power");
const suggestionButtons = [...document.querySelectorAll(".suggestion")];
const dialog = byId("challenge-dialog");
const arrowButtons = [...document.querySelectorAll("#arrow-pad button")];
const arrows = { up: "↑", right: "→", down: "↓", left: "←" };
const keyDirections = { ArrowUp: "up", ArrowRight: "right", ArrowDown: "down", ArrowLeft: "left" };
const CUE_DURATION_MS = 1050;
const CUE_GAP_MS = 160;

// Chrome sizes an action popup to its document. The same page can fill a tab.
const forceManage = new URLSearchParams(location.search).get("view") === "manage";
const popupViews = globalThis.chrome?.extension?.getViews?.({ type: "popup" });
document.documentElement.classList.toggle("management", forceManage || !popupViews?.includes(window));

let state = null;
let saving = false;
let refreshNeeded = false;
let readVersion = 0;
let previousSites = null;
let undoSite = null;
let openChallenge = null;

async function request(message) {
  let result;
  try {
    result = await chrome.runtime.sendMessage(message);
  } catch {
    throw new Error("Couldn’t reach Seatkeeper. Try again.");
  }
  if (!result?.ok) {
    const error = new Error(result?.error || "Couldn’t save this change. Try again.");
    error.code = result?.code;
    throw error;
  }
  return result;
}

// On an in-place update Chrome may drop the first settings read while it
// switches workers. A late reply is harmless because this only reads settings.
async function readState() {
  const deadlines = state ? [4000] : [1000, 2000, 4000];
  for (const [index, deadline] of deadlines.entries()) {
    let timer;
    try {
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("Couldn’t reach Seatkeeper. Try again.")), deadline);
      });
      return await Promise.race([request({ type: "getState" }), timeout]);
    } catch (error) {
      if (index === deadlines.length - 1) throw error;
    } finally {
      clearTimeout(timer);
    }
    await new Promise(resolve => setTimeout(resolve, 250));
  }
}

function makeRow(site) {
  const row = document.createElement("li");
  row.className = "site-row";

  const initial = document.createElement("span");
  initial.className = "site-initial";
  initial.setAttribute("aria-hidden", "true");
  initial.textContent = site.charAt(0);

  const domain = document.createElement("span");
  domain.className = "domain";
  domain.translate = false;
  domain.textContent = site;

  const remove = document.createElement("button");
  remove.className = "remove";
  remove.type = "button";
  remove.dataset.remove = site;
  remove.setAttribute("aria-label", "Remove " + site);
  remove.title = "Remove " + site;
  const icon = document.createElement("span");
  icon.className = "symbol close";
  icon.setAttribute("aria-hidden", "true");
  remove.append(icon);
  row.append(initial, domain, remove);
  return row;
}

function render() {
  power.disabled = !state || saving;
  input.disabled = !state;
  input.readOnly = saving;
  byId("add").disabled = !state || saving;
  byId("undo").disabled = !state || saving;
  if (!state) return;

  power.setAttribute("aria-checked", String(state.enabled));
  byId("power-label").textContent = state.enabled ? "Blocking on" : "Paused";
  byId("count").textContent = String(state.sites.length);
  byId("count").setAttribute("aria-label", state.sites.length + " sites");
  byId("list-message").hidden = state.sites.length > 0;
  byId("list-text").textContent = "No sites added yet.";
  byId("retry").hidden = true;
  list.hidden = !state.sites.length;

  const signature = JSON.stringify(state.sites);
  if (signature !== previousSites) {
    const focused = document.activeElement?.dataset.remove;
    list.replaceChildren(...state.sites.map(makeRow));
    if (focused) {
      const sameRow = [...list.querySelectorAll("button")].find(button => button.dataset.remove === focused);
      (sameRow || input).focus();
    }
    previousSites = signature;
  }
  for (const button of list.querySelectorAll("button")) button.disabled = saving;
  for (const button of suggestionButtons) {
    const site = button.dataset.site;
    button.hidden = state.sites.some(domain => site === domain || site.endsWith("." + domain));
    button.disabled = saving;
  }
  byId("suggestions").hidden = suggestionButtons.every(button => button.hidden);
}

function setFieldError(message = "") {
  const error = byId("form-error");
  error.hidden = !message;
  error.textContent = message;
  if (message) input.setAttribute("aria-invalid", "true");
  else input.removeAttribute("aria-invalid");
}

function setNotice(message = "", siteToRestore = null) {
  undoSite = siteToRestore;
  byId("notice").hidden = !message;
  byId("notice-text").textContent = message;
  byId("undo").hidden = !siteToRestore;
}

async function refresh() {
  if (saving) { refreshNeeded = true; return; }
  const version = ++readVersion;
  if (!state) {
    byId("retry").hidden = true;
    byId("list-text").textContent = "Loading sites…";
  }
  try {
    const { state: current } = await readState();
    if (version !== readVersion) return;
    state = current;
    render();
    if (openChallenge?.action === "removeSite" && !state.sites.includes(openChallenge.site)) {
      closeChallenge();
      setNotice("That site was already removed.");
    } else if (openChallenge?.action === "pause" && !state.enabled) {
      closeChallenge();
      setNotice("Blocking is already paused.");
    }
  } catch (error) {
    if (version !== readVersion) return;
    if (state) setNotice(error.message);
    else {
      byId("list-text").textContent = error.message;
      byId("power-label").textContent = "Unavailable";
      byId("retry").hidden = false;
    }
  }
}

async function save(message, { fieldError = false, after, onError } = {}) {
  if (saving || !state) return;
  saving = true;
  ++readVersion;
  const wasUndo = Boolean(undoSite && message.site === undoSite && message.type === "addSite");
  setNotice();
  setFieldError();
  render();
  byId("add-form").setAttribute("aria-busy", "true");
  try {
    const { state: updated } = await request(message);
    const previous = state;
    state = updated;
    saving = false;
    render();
    after?.(previous, updated);
  } catch (error) {
    saving = false;
    render();
    if (onError) onError(error);
    else if (fieldError) { setFieldError(error.message); input.focus(); }
    else setNotice(error.message, wasUndo ? message.site : null);
  } finally {
    byId("add-form").removeAttribute("aria-busy");
    if (refreshNeeded) {
      refreshNeeded = false;
      void refresh();
    }
  }
}

function addSite(site, fromInput = false) {
  if (!site.trim()) {
    setFieldError("Enter a website, such as reddit.com.");
    input.focus();
    return;
  }
  if (saving) return;
  if (fromInput) byId("add-label").textContent = "Adding…";
  void save({ type: "addSite", site }, {
    fieldError: fromInput,
    after(previous, updated) {
      if (fromInput) input.value = "";
      const added = updated.sites.find(domain => !previous.sites.includes(domain)) || site;
      byId("announce").textContent = "Added " + added + " to your blocklist.";
      input.focus();
    }
  }).finally(() => { byId("add-label").textContent = "Add"; });
}

function challengeError(message = "") {
  const error = byId("challenge-error");
  error.hidden = !message;
  error.textContent = message;
}

function setRoundPhase(view, phase) {
  view.phase = phase;
  const watching = phase === "watching";
  const answering = phase === "answering";
  const checking = phase === "checking";
  byId("challenge-stage").hidden = !(watching || answering || checking);
  byId("sequence-cue").hidden = !watching;
  byId("arrow-pad").hidden = !(answering || checking);
  for (const button of arrowButtons) button.disabled = !answering;
  byId("challenge-loading").hidden = phase !== "loading";
  byId("challenge-retry").hidden = phase !== "failed";
  byId("challenge-reload").hidden = phase !== "incompatible";
  byId("challenge-reload").disabled = false;
  byId("challenge-replay").hidden = !view.id;
  byId("challenge-replay").disabled = checking;
  byId("challenge-cancel").disabled = checking;
}

function clearCue() {
  byId("cue-arrow").textContent = "";
  byId("cue-direction").textContent = "";
}

function clearRound(view) {
  clearTimeout(view.timer);
  view.id = null;
  view.sequence = [];
  view.entered = [];
  clearCue();
  byId("sequence-position").textContent = "";
  setRoundPhase(view, "idle");
}

function showEntryCount(view) {
  byId("sequence-position").textContent = "Your turn · " + view.entered.length + " of " + view.sequence.length + " entered";
}

function startAnswering(view) {
  clearCue();
  view.entered = [];
  setRoundPhase(view, "answering");
  showEntryCount(view);
  if (document.activeElement === byId("challenge-title") || !dialog.contains(document.activeElement)) {
    arrowButtons[0].focus();
  }
}

function playSequence(view, note = "") {
  clearTimeout(view.timer);
  view.entered = [];
  challengeError(note);
  clearCue();
  setRoundPhase(view, "watching");
  byId("sequence-position").textContent = "Get ready…";

  function showCue(index) {
    if (openChallenge !== view || view.phase !== "watching") return;
    const direction = view.sequence[index];
    byId("sequence-position").textContent = "Arrow " + (index + 1) + " of " + view.sequence.length;
    byId("cue-arrow").textContent = arrows[direction];
    byId("cue-direction").textContent = direction[0].toUpperCase() + direction.slice(1);
    view.timer = setTimeout(() => {
      if (openChallenge !== view || view.phase !== "watching") return;
      if (index + 1 === view.sequence.length) {
        startAnswering(view);
      } else {
        clearCue();
        view.timer = setTimeout(() => showCue(index + 1), CUE_GAP_MS);
      }
    }, CUE_DURATION_MS);
  }
  view.timer = setTimeout(() => showCue(0), 350);
}

function revokeChallenge(id) {
  if (id) void request({ type: "cancelChallenge", challengeId: id }).catch(() => {});
}

function showReloadRecovery(view) {
  setRoundPhase(view, "incompatible");
  const manager = document.documentElement.classList.contains("management");
  challengeError(manager
    ? "The arrow game needs a reload. After reloading, reopen Seatkeeper from the toolbar to continue."
    : "Reloading closes this popup. Reopen Seatkeeper from the toolbar to start the arrow game.");
  byId("challenge-reload").focus();
}

async function loadChallenge(view, note = "") {
  clearRound(view);
  challengeError(note);
  setRoundPhase(view, "loading");
  try {
    const { challenge } = await request({
      type: "beginChallenge", action: view.action, ...(view.site && { site: view.site })
    });
    // Canceling and reopening while the worker responds starts a separate dialog.
    if (openChallenge !== view) {
      revokeChallenge(challenge?.id);
      return;
    }
    if (!challenge?.id || !Array.isArray(challenge.sequence) || challenge.sequence.length !== 4
      || !Array.from(challenge.sequence).every(direction => typeof direction === "string" && Object.hasOwn(arrows, direction))) {
      revokeChallenge(challenge?.id);
      showReloadRecovery(view);
      return;
    }
    view.id = challenge.id;
    view.sequence = challenge.sequence;
    playSequence(view, note);
  } catch (error) {
    if (openChallenge !== view) return;
    if (error.message === "Unknown Seatkeeper request.") {
      showReloadRecovery(view);
      return;
    }
    setRoundPhase(view, "failed");
    challengeError(error.message);
    byId("challenge-retry").focus();
  }
}

function showChallenge(action, trigger, site = "") {
  if (saving || openChallenge) return;
  openChallenge = { action, site, trigger, id: null, sequence: [], entered: [], phase: "idle", timer: null };
  byId("challenge-title").textContent = action === "pause" ? "Pause blocking" : "Unblock " + site;
  void loadChallenge(openChallenge);
  dialog.showModal();
  byId("challenge-title").focus();
}

function closeChallenge({ revoke = true, restoreFocus = true } = {}) {
  const previous = openChallenge;
  if (!previous) return;
  const id = previous.id;
  openChallenge = null;
  clearRound(previous);
  challengeError();
  dialog.close();
  if (revoke) revokeChallenge(id);
  if (!restoreFocus) return;
  const trigger = previous?.trigger;
  const replacement = !trigger?.isConnected && previous?.site
    ? [...list.querySelectorAll("button")].find(button => button.dataset.remove === previous.site)
    : null;
  (trigger?.isConnected ? trigger : replacement || input).focus();
}

function discardOnLeave() {
  if (!openChallenge) return;
  closeChallenge({ restoreFocus: false });
  setNotice("Round discarded. Open a new challenge to try again.");
}

window.addEventListener("blur", event => {
  if (event.target === window) discardOnLeave();
});
document.addEventListener("visibilitychange", () => {
  if (document.hidden) discardOnLeave();
});
window.addEventListener("pagehide", discardOnLeave);

for (const type of ["copy", "cut", "dragstart", "contextmenu"]) {
  document.addEventListener(type, event => {
    if (openChallenge) event.preventDefault();
  }, true);
}

document.addEventListener("keydown", event => {
  const view = openChallenge;
  if (!view) return;
  if (event.ctrlKey || event.metaKey) {
    if (["p", "c", "x"].includes(event.key.toLowerCase())) event.preventDefault();
    return;
  }
  if (event.altKey || event.shiftKey) return;
  const direction = keyDirections[event.key];
  if (direction) {
    event.preventDefault();
    if (!event.repeat) enterDirection(view, direction);
  }
}, true);

for (const button of arrowButtons) {
  button.addEventListener("click", () => enterDirection(openChallenge, button.dataset.direction));
}
byId("challenge-replay").addEventListener("click", () => {
  if (openChallenge?.id && !saving) playSequence(openChallenge);
});
byId("challenge-cancel").addEventListener("click", () => closeChallenge());
dialog.addEventListener("cancel", event => {
  event.preventDefault();
  if (!saving) closeChallenge();
});
byId("challenge-retry").addEventListener("click", () => {
  if (openChallenge) void loadChallenge(openChallenge);
});
byId("challenge-reload").addEventListener("click", async event => {
  const view = openChallenge;
  if (view?.phase !== "incompatible") return;
  const button = event.currentTarget;
  button.disabled = true;
  try {
    await chrome.runtime.reload();
  } catch {
    if (openChallenge !== view) return;
    button.disabled = false;
    challengeError("Open chrome://extensions and click Reload on Seatkeeper. Then reopen it from the toolbar.");
    button.focus();
  }
});

function enterDirection(view, direction) {
  if (!view || view !== openChallenge || view.phase !== "answering" || saving) return;
  challengeError();
  view.entered.push(direction);
  if (view.entered.length < view.sequence.length) {
    showEntryCount(view);
    return;
  }
  const pause = view.action === "pause";
  const message = pause ? { type: "setEnabled", enabled: false } : { type: "removeSite", site: view.site };
  const index = state.sites.indexOf(view.site);
  byId("sequence-position").textContent = "Checking sequence…";
  setRoundPhase(view, "checking");
  void save({ ...message, challengeId: view.id, sequence: [...view.entered] }, {
    after() {
      const wasOpen = openChallenge === view;
      if (wasOpen) closeChallenge({ revoke: false });
      if (pause) {
        byId("announce").textContent = "Website blocking paused.";
      } else {
        setNotice("Removed " + view.site + ".", view.site);
        const remaining = list.querySelectorAll("button");
        if (wasOpen) (remaining[Math.min(index, remaining.length - 1)] || byId("undo")).focus();
      }
    },
    onError(error) {
      if (openChallenge !== view) return;
      if (error.code === "challengeExpired") {
        void loadChallenge(view, "That round expired. Watch the new sequence.");
        return;
      }
      startAnswering(view);
      challengeError(error.message);
    }
  });
}

byId("add-form").addEventListener("submit", event => {
  event.preventDefault();
  addSite(input.value, true);
});
input.addEventListener("input", () => setFieldError());
for (const button of suggestionButtons) {
  button.addEventListener("click", () => addSite(button.dataset.site));
}
power.addEventListener("click", () => {
  if (!state) return;
  if (state.enabled) {
    showChallenge("pause", power);
    return;
  }
  void save({ type: "setEnabled", enabled: true }, {
    after() {
      byId("announce").textContent = "Website blocking resumed.";
      power.focus();
    }
  });
});
list.addEventListener("click", event => {
  const remove = event.target.closest("button[data-remove]");
  if (!remove || !state) return;
  showChallenge("removeSite", remove, remove.dataset.remove);
});
byId("undo").addEventListener("click", () => {
  if (undoSite) addSite(undoSite);
});
byId("retry").addEventListener("click", () => void refresh());
globalThis.chrome?.storage?.onChanged?.addListener((changes, area) => {
  if (area === "local" && changes.seatkeeper) void refresh();
});
void refresh();
