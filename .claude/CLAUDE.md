# Group Tabs (fork)

Chrome MV3 extension that groups tabs by site or topic. Fork of krashnakant/group-tabs. This fork adds Claude Code
grouping, AI hints, and last-used labels and sorting.

## Workflow

- **Solo project**: commit to `main` and push there. No branches or PRs.
- Remotes: `origin` is stratus/group-tabs, `upstream` is krashnakant/group-tabs.
- Tests: `npm test`, `npm run test:coverage` (80% lines). Browser tests (`npm run test:e2e`, `test:e2e:claude`) open a real
  Chrome and cannot run inside Claude Code's sandbox: ask the user to run them.

## Architecture

- No build step and no runtime dependencies: plain ES modules, loaded unpacked.
- Pure logic has no `chrome.*` (`grouping.js`, `recency.js`, `native-host/protocol.mjs`); Chrome glue is separate
  (`background.js`, `recency-sync.js`).
- Claude path: popup → `background.js` → `claude-provider.js` → native messaging → `native-host/host.mjs` → `claude -p`.
- A new JS file must be added to `build:zip` in `package.json` and to the zip command in `PUBLISHING.md`.

## Gotchas

- `applyAgeLabel` in `recency.js` is injected into web pages, so it cannot use anything outside its own body.
- `chrome.permissions.request` must be the first `await` in a click handler, or Chrome refuses it.
- Never remove or change `key` in `manifest.json`: the extension ID, and so the native host registration, depends on it.
- Tab titles may carry an age label. Use `stripAge()` before you classify or compare them.
- The host exits when stdin closes, so `printf … | node host.mjs` ends before Claude answers.

## Docs

Design: `docs/plans/`. User journey: `docs/cujs/`. Decisions: `docs/decisions/`.
