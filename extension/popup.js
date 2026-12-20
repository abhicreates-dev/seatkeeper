const byId = id => document.getElementById(id);
const input = byId("site");
const list = byId("site-list");
const power = byId("power");
const suggestionButtons = [...document.querySelectorAll(".suggestion")];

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

async function request(message) {
  let result;
  try {
    result = await chrome.runtime.sendMessage(message);
  } catch {
    throw new Error("Couldn’t reach Seatkeeper. Try again.");
  }
  if (!result?.ok) throw new Error(result?.error || "Couldn’t save this change. Try again.");
  return result.state;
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
    const current = await request({ type: "getState" });
    if (version !== readVersion) return;
    state = current;
    render();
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

async function save(message, { fieldError = false, after } = {}) {
  if (saving || !state) return;
  saving = true;
  ++readVersion;
  const wasUndo = Boolean(undoSite && message.site === undoSite && message.type === "addSite");
  setNotice();
  setFieldError();
  render();
  byId("add-form").setAttribute("aria-busy", "true");
  try {
    const updated = await request(message);
    const previous = state;
    state = updated;
    saving = false;
    render();
    after?.(previous, updated);
  } catch (error) {
    saving = false;
    render();
    if (fieldError) { setFieldError(error.message); input.focus(); }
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
  void save({ type: "setEnabled", enabled: !state.enabled }, {
    after() {
      byId("announce").textContent = state.enabled ? "Website blocking resumed." : "Website blocking paused.";
      power.focus();
    }
  });
});
list.addEventListener("click", event => {
  const remove = event.target.closest("button[data-remove]");
  if (!remove || !state) return;
  const site = remove.dataset.remove;
  const index = state.sites.indexOf(site);
  void save({ type: "removeSite", site }, {
    after() {
      setNotice("Removed " + site + ".", site);
      const remaining = list.querySelectorAll("button");
      (remaining[Math.min(index, remaining.length - 1)] || byId("undo")).focus();
    }
  });
});
byId("undo").addEventListener("click", () => {
  if (undoSite) addSite(undoSite);
});
byId("retry").addEventListener("click", () => void refresh());
globalThis.chrome?.storage?.onChanged?.addListener((changes, area) => {
  if (area === "local" && changes.seatkeeper) void refresh();
});
void refresh();
