# Group Tabs

Browser extension for Chromium browsers: auto-group tabs by domain or topic (your local Claude Code, built-in Gemini Nano / Phi-4-mini, free Google Gemini API, OpenAI/Groq, or local Ollama), save and restore group snapshots.

**[Website](https://krashnakant.github.io/group-tabs/)** · **[Chrome Web Store](https://chromewebstore.google.com/detail/group-tabs/phgemhmkidohfhckegoemicfjeofnlbp)**

> This is a fork of [krashnakant/group-tabs](https://github.com/krashnakant/group-tabs). It adds grouping with Claude Code,
> hints for the AI, and last-used labels and sorting. The website and Web Store links above are for the original.

<p align="center">
  <img src="store-assets/marquee-promo-v3.png" alt="Group Tabs — organize tabs and save sessions" width="700">
</p>

<p align="center">
  <img src="store-assets/demo-1-grouping-v2.png" alt="One click: tabs grouped by domain" width="420">
  <img src="store-assets/demo-2-ai-v2.png" alt="On-device AI categories" width="420">
</p>

## Load

Needs Chrome 140 or newer, or another browser built on Chromium 140 or newer.

1. `chrome://extensions` (or `edge://extensions`, `arc://extensions`, etc.) → enable Developer mode
2. "Load unpacked" → select this folder

## Use

- **Organize by site** — instant. Groups matching ungrouped, unpinned http(s) tabs in the current window; single-site tabs stay loose. Same-name tabs join existing groups. Also on `Ctrl+Shift+G` (`Cmd+Shift+G` on Mac).
- **Organize by topic with AI** — classifies tabs into smart topic categories. Supports:
  1. **Built-in Prompt API** (Chrome 138+ Gemini Nano, Edge 138+ Phi-4-mini)
  2. **In-Browser Local Model** (100% offline, zero-cloud WebGPU/WASM model — works in any browser)
  3. **Google Gemini API** (Free BYOK — works in Dia, Brave, Arc, Opera, etc.)
  4. **OpenAI / Groq / OpenRouter** (Any OpenAI-compatible API)
  5. **Local Ollama** (Self-hosted LLM on `localhost:11434`)
  6. **Claude Code** (Your local `claude` CLI, see below)
- **Hints** — tell the AI how you think about your tabs. Standing hints live in Settings; the popup takes a hint for one run. The offline classifier ignores them.
- **Last used** — optional, in Settings: sort each group by when you last used its tabs, and show that age in tab titles (`4hr - Page title`).
- **More actions** — ungroup every group in the current window (with immediate undo), or collapse/expand groups.
- **Save this window** — snapshots all tab groups in the current window (title, color, URLs). Small manual sessions go to `chrome.storage.sync`; large ones stay local.
- **Restore** — opens missing URLs in a new window, skips tabs already open, restores titles/colors, and lazy-loads tabs so large restores do not spike memory.
- **Auto-save** — group changes trigger a throttled local recovery snapshot; the latest three are kept on this device.
- **Auto-group new tabs** — optional: new tabs join or create their site's group as they load.
- **Organize while away** — optional: after 30 minutes without input, sweeps loose tabs by site or topic, falls back to site grouping when AI is unavailable, and records the exact result in Settings.

## Group with Claude Code

Needs macOS or Linux, Node.js, and a signed-in [Claude Code](https://claude.com/claude-code).

1. Load the extension as described above.
2. In this folder, run `npm run install-host`. It lets this extension, and no other, start `claude` through Chrome's native messaging. It registers with the installed ones of Chrome, Chromium, Brave, Edge and Vivaldi.
3. Reload the extension. In its Settings choose **Claude Code** as provider, then **Test AI Connection**.

**Organize all windows with Claude** then sorts every unpinned web tab in every window, *including groups you made by hand*.
Tabs stay in their window. **Undo last AI grouping** in the popup restores the order and groups of tabs still open in the same
window. It covers the latest run only, and is no longer offered after a browser restart or a later AI grouping of a single window
(such as **Organize while away** by topic).

Good hints say what you are working on and what belongs together:

> I work on Atlas (infra) and Beacon (mobile app): keep them apart. Anything about flights or hotels belongs to the trip it is for.

- **What is sent:** titles, group names, URLs, your hints and any custom category names go to Anthropic through your Claude account. Query strings, fragments and most long token-like parts of the path are removed from URLs first, also from URLs that are recognized inside titles. Site names are always sent. Pinned and incognito tabs are never sent.
- **Cost:** each run is one `claude -p` request and counts towards your Claude usage. Haiku is the cheapest choice.
- **Run `npm run install-host` again** if you move this folder, if `node` or `claude` moves, or if **Test AI Connection** says that Claude is not logged in although it works in your terminal. `npm run install-host -- --uninstall` removes it.

## Last-used labels

Labels are refreshed every 5 minutes and need access to all sites, because Chrome lets only a page change its own title.
A sleeping tab (put to sleep by Chrome, or restored at startup and not opened since) has no page that could change its title.
So once a day, while you are online, Group Tabs loads these tabs three at a time, labels them, and puts them back to sleep. That
visits the sites with your logins: a site may sign you out or redirect the tab, and a page that acts when it loads, such as a
download or sign-out page, acts again. A site that cannot be reached, for example without your VPN, leaves its address or an
error as the tab's title until it loads again. In between, labels of sleeping tabs can be up to a day old, but the tabs are sorted correctly.
Pinned tabs get no label. Groups that contain a split view are not sorted.
Switching labels off removes them but keeps the site access, so that sleeping tabs can lose theirs too: they are loaded once more for that.
The sites you visit can see the label in their own page's title, and a page's entry in your browser history may include it.

## Test

```sh
npm test                  # unit and integration tests
npm run test:coverage     # the same, fails under 80% line coverage
npm install               # once, for the two browser tests:
npm run test:e2e
npm run test:e2e:claude   # uses a stand-in for claude, so it costs nothing
```

## Browser Compatibility

- **Google Chrome & Microsoft Edge**: Full built-in Prompt API support out of the box.
- **Dia, Brave, Opera, Vivaldi**: Tab grouping and session management work out of the box. For AI topic grouping, add a free Google Gemini API key or local Ollama URL in Settings.
- **Arc Browser**: Arc uses its own sidebar spaces instead of Chrome Tab Groups. Session saving and restoring works; tab group creation fails gracefully without crashing.
