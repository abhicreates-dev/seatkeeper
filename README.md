# Seatkeeper

Seatkeeper is a Chrome extension for the moment you open a site you promised yourself to stay off. Put the site on your blocklist and the next visit opens an intervention with an empty chair, a sarcastic, often profane roast, and a **Back to work** button.

![Seatkeeper interrupting a visit to Reddit with a reminder about the seat you're keeping warm](docs/intervention.png)

## Install in Chrome

1. Download the repository using **Code → Download ZIP**, or clone it. If you downloaded the ZIP, extract it to a folder you plan to keep.
2. Open `chrome://extensions` and turn on **Developer mode**.
3. Click **Load unpacked** and select the **extension** folder inside the repository. It contains `manifest.json`.
4. Open Chrome’s Extensions menu and pin **Seatkeeper**. Click its chair icon to add your first site.

Chrome runs Seatkeeper directly from that folder. To update, replace the files in the same folder and click the reload icon on Seatkeeper’s card at `chrome://extensions`. If the game offers **Reload Seatkeeper**, you can update directly from the popup. Reopen Seatkeeper and click **×** to start a fresh round. Your blocklist stays saved.

## Use it

<img src="docs/popup.png" width="340" alt="Seatkeeper toolbar popup showing the domain field, blocking switch, and saved sites">

- Enter a domain such as `reddit.com` or paste a web address. Press **Enter** to save it. A domain covers its subdomains, so `reddit.com` also blocks `old.reddit.com`. Enter a specific subdomain to narrow the rule.
- Open a listed site to see the intervention. Its 16 messages shuffle through a full round before repeating. **Back to work** closes the interrupted tab, or opens Chrome’s new-tab page if it’s the last tab in the window.
- Click **×** beside a site. Watch four arrows appear one at a time, then tap the arrows in the same order or use your keyboard’s arrow keys. The fourth correct tap removes the site. **Undo** puts it back. [Preview the arrow game](docs/unblock-challenge.png)
- Take as long as you like to answer. You can replay the pattern as often as you need. If you miss, the site stays blocked and you can try again.
- Switching tabs or apps ends the attempt. The game disables copying and printing. An operating-system screenshot can still capture the current cue.
- To pause the whole list, use the **Blocking on** switch and repeat a fresh pattern. Resuming blocking is immediate.

## How it works

Seatkeeper uses Manifest V3 and Chrome’s declarative network rules to redirect top-level HTTP and HTTPS requests. It also checks existing tabs when you return to them. Blocking `youtube.com` leaves a YouTube embed on an otherwise allowed site accessible.

The extension needs HTTP and HTTPS site access so you can add any domain. Its service worker saves the hostname and pause setting in `chrome.storage.local`. The intervention receives only the matched hostname and remembers which lines it has shown. The font, artwork, and messages are bundled. Everything runs locally.

## Run the tests

Use Node.js 20 or newer. The unit tests run with `npm test`. Run the following commands from the repository root for the browser tests.

```sh
npm ci
npx playwright-core install chromium
npm run test:browser
```

The browser suite installs the extension in a temporary Chrome for Testing profile and serves its test sites on loopback. It checks redirects, subdomains, lookalikes, embedded frames, randomized messages, the arrow game, and persistence after a browser restart. It also upgrades an installed copy while Chrome is running and checks that the new game loads with the existing blocklist.
