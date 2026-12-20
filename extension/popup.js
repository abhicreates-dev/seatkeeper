const byId = id => document.getElementById(id);
const input = byId("site");
const list = byId("site-list");
const power = byId("power");
const suggestionButtons = [...document.querySelectorAll(".suggestion")];
const dialog = byId("challenge-dialog");
const answerFields = [...document.querySelectorAll(".challenge-answers input")];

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
    const { state: current } = await request({ type: "getState" });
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

function challengeControls(phase) {
  const checking = phase === "checking";
  const loading = phase === "loading";
  for (const field of answerFields) field.disabled = phase !== "ready";
  byId("challenge-form").setAttribute("aria-busy", String(loading || checking));
  byId("challenge-loading").hidden = !loading;
  byId("challenge-retry").hidden = phase !== "failed";
  byId("challenge-cancel").disabled = checking;
  const submit = byId("challenge-submit");
  submit.disabled = phase !== "ready";
  submit.textContent = checking ? "Checking…" : openChallenge.action === "pause" ? "Pause blocking" : "Unblock site";
}

function equationText(equation) {
  const terms = [];
  for (const variable of ["x", "y", "z"]) {
    const coefficient = equation[variable];
    if (!coefficient) continue;
    const sign = coefficient < 0 ? "−" : "+";
    const prefix = terms.length ? sign + " " : coefficient < 0 ? "−" : "";
    const amount = Math.abs(coefficient);
    terms.push(prefix + (amount === 1 ? "" : amount) + variable);
  }
  return terms.join(" ") + " = " + String(equation.total).replace("-", "−");
}

async function loadChallenge(view, note = "") {
  view.id = null;
  byId("challenge-form").reset();
  for (const field of answerFields) field.removeAttribute("aria-invalid");
  byId("challenge-equations").replaceChildren();
  challengeError(note);
  challengeControls("loading");
  try {
    const { challenge } = await request({
      type: "beginChallenge", action: view.action, ...(view.site && { site: view.site })
    });
    // Canceling and reopening while the worker responds starts a separate dialog.
    if (openChallenge !== view) return;
    const rows = challenge.equations.map(equation => {
      const row = document.createElement("li");
      row.textContent = equationText(equation);
      return row;
    });
    byId("challenge-equations").replaceChildren(...rows);
    view.id = challenge.id;
    challengeControls("ready");
    answerFields[0].focus();
  } catch (error) {
    if (openChallenge !== view) return;
    challengeControls("failed");
    challengeError(error.message);
    byId("challenge-retry").focus();
  }
}

function showChallenge(action, trigger, site = "") {
  if (saving || openChallenge) return;
  openChallenge = { action, site, trigger, id: null };
  byId("challenge-title").textContent = action === "pause" ? "Pause blocking" : "Unblock " + site;
  void loadChallenge(openChallenge);
  dialog.showModal();
  byId("challenge-title").focus();
}

function closeChallenge() {
  const previous = openChallenge;
  openChallenge = null;
  dialog.close();
  const trigger = previous?.trigger;
  const replacement = !trigger?.isConnected && previous?.site
    ? [...list.querySelectorAll("button")].find(button => button.dataset.remove === previous.site)
    : null;
  (trigger?.isConnected ? trigger : replacement || input).focus();
}

byId("challenge-cancel").addEventListener("click", closeChallenge);
dialog.addEventListener("cancel", event => {
  event.preventDefault();
  if (!saving) closeChallenge();
});
byId("challenge-retry").addEventListener("click", () => {
  if (openChallenge) void loadChallenge(openChallenge);
});
byId("challenge-form").addEventListener("input", event => {
  event.target.removeAttribute("aria-invalid");
  challengeError();
});
byId("challenge-form").addEventListener("submit", event => {
  event.preventDefault();
  const view = openChallenge;
  if (!view?.id || saving) return;
  const answers = {};
  for (const field of answerFields) {
    const value = field.value.trim().replace(/^−/, "-");
    if (!/^[+-]?\d+$/.test(value)) {
      field.setAttribute("aria-invalid", "true");
      challengeError("Enter an integer for " + field.name + ".");
      field.focus();
      return;
    }
    answers[field.name] = value;
  }
  const pause = view.action === "pause";
  const message = pause ? { type: "setEnabled", enabled: false } : { type: "removeSite", site: view.site };
  const index = state.sites.indexOf(view.site);
  challengeError();
  challengeControls("checking");
  void save({ ...message, challengeId: view.id, answers }, {
    after() {
      closeChallenge();
      if (pause) {
        byId("announce").textContent = "Website blocking paused.";
      } else {
        setNotice("Removed " + view.site + ".", view.site);
        const remaining = list.querySelectorAll("button");
        (remaining[Math.min(index, remaining.length - 1)] || byId("undo")).focus();
      }
    },
    onError(error) {
      if (error.code === "challengeExpired") {
        void loadChallenge(view, "That challenge expired. Try these new equations.");
        return;
      }
      challengeControls("ready");
      challengeError(error.message);
      if (error.code === "wrongAnswer") {
        answerFields[0].focus();
        answerFields[0].select();
      }
    }
  });
});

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
