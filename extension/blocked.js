const roasts = [
  "Go back to work, you lazy motherfucker.",
  "Someone else would kill for the opportunity you’re wasting right now.",
  "Your competition isn’t wasting time here.",
  "Someone else would kill for your seat. You keeping it warm for them?",
  "Glad you found the time. How’s the fucking deadline?",
  "If avoiding work were the job, you’d be fucking unstoppable.",
  "You put a lock on this door and still walked into it. Brilliant.",
  "Bold of you to take a break from the work you haven’t fucking started.",
  "At this rate, put “opens tabs” on your fucking résumé.",
  "Another tab? What a touching tribute to the work you said mattered.",
  "Look at you, getting absolutely fuck-all done in high definition.",
  "You blocked this yourself. Which part of your own plan confused you?",
  "Your chair is doing a better job of showing up than you are.",
  "That thing you’ve been putting off? Still fucking there.",
  "Imagine explaining to yesterday’s you why this tab was so damn urgent.",
  "You could’ve done the first shitty draft by now. Instead, here we are."
];

// Remember a round locally so every line gets a turn before one comes back.
function nextRoast() {
  let seen = [];
  try {
    const saved = JSON.parse(localStorage.getItem("seatkeeper.roasts") || "[]");
    if (Array.isArray(saved)) seen = saved.filter(Number.isInteger);
  } catch { /* An unavailable store still allows a random roast. */ }
  const all = roasts.map((_, index) => index);
  let choices = all.filter(index => !seen.includes(index));
  if (!choices.length) {
    choices = all.filter(index => index !== seen.at(-1));
    seen = [];
  }
  const selected = choices[Math.floor(Math.random() * choices.length)];
  try { localStorage.setItem("seatkeeper.roasts", JSON.stringify([...seen, selected])); }
  catch { /* Continue with the selected line. */ }
  return roasts[selected];
}

document.getElementById("roast").textContent = nextRoast();
const site = new URLSearchParams(location.search).get("site");
if (site) document.getElementById("blocked-site").textContent = site;

document.getElementById("back-to-work").addEventListener("click", async event => {
  event.currentTarget.disabled = true;
  try {
    const tab = await chrome.tabs.getCurrent();
    if (tab?.id == null) throw new Error("No current tab.");
    const windowTabs = await chrome.tabs.query({ windowId: tab.windowId });
    if (windowTabs.length > 1) {
      await chrome.tabs.remove(tab.id);
    } else {
      await chrome.tabs.update(tab.id, { url: "chrome://newtab/" });
    }
  } catch {
    location.replace("about:blank");
  }
});
