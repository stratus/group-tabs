# Claude tab grouping, prompt hints, and last-focused labels

Fork of `krashnakant/group-tabs` (a Manifest V3 Chrome extension, plain ES modules, no build step).

## User story

As someone with far too many tabs across several windows, I click one button and my local
Claude Code install sorts all of them into well-named groups, steered by hints I wrote. Within each group
the tabs I used most recently come first, and each title tells me how long ago I last looked at it.

## Decisions already made by the user

- **Scope:** a click on the AI button with the Claude provider reorganizes *all* normal windows,
  including groups made by hand. Tabs stay in their own window.
- **Git:** solo; commit to `main`, no PRs.
- **Docs:** `.claude/CLAUDE.md`, `docs/cujs/`, and `docs/decisions/` are maintained in this repo.

## Design

### 1. Claude provider through native messaging

A browser extension cannot start a process. Chrome *native messaging* can: Chrome launches a
registered local program and exchanges length-prefixed JSON with it on stdin/stdout.

```
popup ─port "group"─▶ background.js ─▶ claude-provider.js ─connectNative─▶ native-host/host.mjs ─spawn─▶ claude -p
```

- Host name: `com.stratus.group_tabs`. One process per request: read one message, answer once, exit.
- `manifest.json` gains a public `key`, so the unpacked extension has the same ID on every machine.
  The host manifest's `allowed_origins` contains only that ID. The private key is not kept (it is
  only needed to sign a `.crx`, which we do not do). `build:zip` output is not intended for the Web Store.
- Requests (extension → host):
  - `{type:"ping"}` → `{ok:true, version:"2.1.358 (Claude Code)"}`
  - `{type:"classify", model, hints, categories, existingGroups, tabs:[{n,title,url,group}]}` →
    `{ok:true, groups:[{emoji,name,tabs:[n]}]}`
  - Any failure → `{ok:false, error:"human-readable text"}`
- `n` is a 1-based index, not the Chrome tab ID: shorter and harder for the model to garble.
  `claude-provider.js` maps it back, ignores unknown numbers, and lets the first assignment win.
  A tab Claude omits is left where it is.
- The host, not the extension, builds the command line. The extension can only choose a model name
  (must match `^[a-z0-9][a-z0-9.-]{0,63}$`) and supply data.
- Command: `claude -p --output-format json --model <m> --tools "" --strict-mcp-config
  --setting-sources "" --disable-slash-commands --no-session-persistence --system-prompt <fixed>
  --json-schema <schema>`; prompt on stdin; no shell; cwd is the OS temp dir. The answer is read from
  `structured_output`. No tools means a malicious page title can at worst cause bad grouping.
- One call for all tabs, not batches: names are only consistent if the model sees everything at once.
- Limits: 1000 tabs, 4000 characters of hints, titles and URLs cut at 200 characters.
  The host kills `claude` after 240 s; the extension gives up after 250 s.
- Default model alias `sonnet`; Settings offers `haiku`, `sonnet`, `opus`.
- The provider is only used when selected in Settings. It is never picked by "Auto".

**Data sent:** title, http(s) URL without query string, fragment or credentials, and current group title.
Path segments that look like tokens or IDs are replaced with `…`; they do not help grouping and may be secrets.
That is a guess (`looksLikeToken()`): a UUID, 9+ digits in a row, a run of 16+ characters mixing letters and digits, or
12+ characters with a part that does not read like a word or number. It misses most tokens shorter than 12
characters and letter-only ones without mixed case, and hides some harmless names. Host names are always sent. `safeTitle()` cleans URLs
inside titles the same way, cuts a title that starts like a URL at the first `?` or `#`, and removes `?key=value` parts
elsewhere. A title that is just the tab's own URL (Chrome's title for a page without one) is sent empty. Group names are
sent as they are. Incognito and pinned tabs are never
sent to Claude, sorted or labelled.

**Lifetime:** `connectNative` keeps a port open, which keeps the service worker alive (Chrome 105+).
`onDisconnect` before an answer fails the run with `runtime.lastError`; nothing has been changed by then.
When the extension disconnects, Chrome closes the host's stdin and the host kills `claude`.
*Test AI Connection* classifies two sample tabs for real, so it also catches a signed-out Claude; `ping`
is only a cheap diagnostic.

**Prompt:** if the user customized *Category names*, the schema's `name` is an enum of those and
no emoji is requested. Otherwise Claude designs its own 1–3 word groups with one emoji each and is told
to prefer specific projects/topics over generic buckets, avoid one-tab groups, and reuse existing
group names that still fit. User hints come first and override those defaults. Tab data is
labelled as data, one JSON object per line.

**Installer:** `npm run install-host` (`native-host/install.mjs`) writes
`native-host/run-host.sh` (generated, gitignored) and a host manifest in `NativeMessagingHosts/` of each
installed Chromium browser. Chrome starts hosts with a minimal `PATH`, so the wrapper contains the
absolute paths of `node` and `claude` *as found on PATH* (not resolved through symlinks: Homebrew's real
path changes on each upgrade). It also contains `CLAUDE_CONFIG_DIR` if that is needed to find the sign-in:
Claude Code keeps it under another key when the variable is set, even to the default folder, as some shell
aliases do. The installer asks `claude auth status` both ways and prefers a claude.ai sign-in. macOS and Linux only. `--uninstall` removes the manifests.

### 2. Hints

- **Standing hints:** textarea in Settings, `chrome.storage.sync` key `aiHints`.
- **One-off hint:** text field in the popup above the AI button, sent with that run only.
- Both are joined with a newline. They also go into `buildPrompt()` for the other LLM providers, so
  the field never silently does nothing. The offline keyword classifier cannot use them, so the popup
  field is hidden when it is active.

### 3. Applying a Claude run to all windows

- Popup sends `{mode:"ai", hints, allWindows:true}`. `background.js` honours `allWindows` only if the
  active provider is `claude`. Idle runs never set it, so hand-made groups are never changed unattended.
- Classify once. Then query the tabs again, because a run can take minutes: tabs that were closed, pinned or
  navigated to another URL meanwhile are dropped, and each tab is handled in the window it is in now.
  Single-window AI runs (idle runs, other providers) also skip tabs that changed group or window meanwhile.
- Apply per window. A group is matched to an existing one in that window by name
  ignoring leading emoji and case (`bareName()`); the match is joined and retitled instead of duplicated,
  and keeps its color and collapsed state.
- A category with one tab in a window joins a matching existing group, but does not create a new one. If that tab was grouped, it is ungrouped.
- New groups always name their window: without `createProperties.windowId`, Chrome moves the tabs to the focused window.
- If Chrome refuses a change (a tab was closed, the group is gone, the user is dragging), look again and retry, three times
  in all. If nothing at all could be grouped, the popup shows Chrome's error.
- **Undo:** after that second query and before the first change, `storage.session.aiUndo` records each window's tab order and all groups.
  "Undo last AI grouping" in the popup restores order, membership, title, color and collapsed state. It is
  shown whenever a record exists, because the popup usually closes during a long run. Only the latest run can
  be undone, a later single-window AI run that grouped something drops the record, and not after a browser restart (tab IDs change). Tabs closed or moved to another window since are skipped.
- Closing the popup must not abort the run (posting to a closed port throws, so posts are guarded).
  A second AI run while one is active is refused; an idle run counts too.
- Grouping, undo and sorting take turns on the tab strip (`withTabStrip()`), since each needs several steps.
- API keys sit in extension storage and labels run in web pages, so storage is limited to trusted contexts and
  messages are accepted only from the extension's own pages. No label is written if limiting storage failed.
- Both halves of a split view go to the larger of their two categories (in a tie, one that already has a group), because Chrome groups them together.
  The half that joins this way does not count towards the two tabs a group needs. Undo keeps a
  split if the tab order did not change; otherwise Chrome ends it.

### 4. Last-focused labels and order

- **Last focus** = the later of `tab.lastAccessed` and our own stamp. Chrome's value is when a tab
  *became* active, so a tab read for five hours and just left would say `5hr`; we also stamp the
  tab being left, on `tabs.onActivated` and `windows.onFocusChanged`. Stamps live in
  `storage.session.focus = {current, seen:{tabId: ms}}`, with writes serialized through a promise queue.
  After a browser restart only `lastAccessed` remains, which is fine.
- **Label:** `<5 min` none, then `5m`…`55m` in steps of 5, `1hr`…`23hr`, `1d`…`13d`, then whole
  weeks (`2w`, `3w`, `52w`). Always rounded down. Title becomes `4hr - Original title`. The active tab of each window has no label,
  nor has the other half of its split view.
- **Writing it:** Chrome has no API for tab titles, so `scripting.executeScript` sets `document.title`.
  A `MutationObserver` re-adds the label when a page changes its own title. The label is kept in a
  DOM attribute (`data-group-tabs-age`) so that an observer orphaned by an extension reload agrees
  with the new one instead of fighting it. The attribute lists every label applied to the document, current one
  first, and only those are ever stripped, so a real title such as `3d - modeling tutorial` survives (unless that very
  label was applied to the page before). A page that puts an unread
  counter before our label (`(2) 4hr - (1) Inbox`) keeps only the new counter. The observer disconnects after more than 20 rewrites
  in 10 s, or when the page builds its new title from the labelled one.
- **Permission:** needs access to all http(s) sites. This is an *optional* host permission, requested when
  the setting is switched on. Without it, sorting still works.
- **Order:** within every tab group, most recent first; ties keep their order. A window's active tab counts as focused
  now, so it comes first. Only groups that are out of
  order are moved, with one `tabs.move` call per group. Loose and pinned tabs are not moved. Groups containing a split view are
  not sorted, because a tab moved in between would end the split.
- **When:** every 5 minutes (alarm `recency`), after an AI run started from the popup, when a setting is switched on, and when site access is granted.
  Focusing a tab removes its label at once but does not reorder, so tabs do not jump on click.
- Two independent settings in `storage.local`, both off by default: `ageLabels`, `sortByRecency`.
  Switching `ageLabels` off removes all labels; sleeping tabs are woken once more for that, and a frozen tab loses its label when it is next focused. For that
  reason site access is kept. Pinned tabs have no label.
- Labels are stripped from titles before any classification.
- Stamps are pruned to live tabs on every write and follow a tab whose ID is replaced (`tabs.onReplaced`).

- **Sleeping tabs** (`discarded`, or `status: "unloaded"` after a browser restart) cannot run scripts. After each refresh,
  `wakeSleeping()` starts a run if labels are on, the last full run (`storage.local.lastWake`) is 24 h ago and the browser is
  online. It takes the sleeping tabs with an outdated label, three at a time: `tabs.reload`, wait for `complete` (20 s at most),
  label, restore the title the tab had (the page may say “Loading…” by now), `tabs.discard`. The title is not restored on
  another origin, which must not learn it, nor after a failed load, when it is the
  title of Chrome's error page: `storage.local.lostTitles` has the URLs where no script could run, and a title that is part of
  the URL is never kept.
  A tab the user visits meanwhile is left open. Tabs already tried are kept in `storage.session.woken`, so a run that was cut short goes on at the next refresh.
  Auto-grouping ignores tabs while they are being woken (`isWaking`). Switching labels off sets
  `storage.local.unlabel` and wakes the labelled ones once to clean up; the alarm stays until that is finished.

**Known limits:** the label of a sleeping tab can be a day old. Chrome cannot run scripts in frozen tabs, so their label
stays at its last value until they wake; their position is still correct. Chrome Web Store and other
browser pages cannot be labelled. Scripts are injected per tab in parallel with a 5 s timeout, so one stuck page
cannot block the rest. Browser history can record a labelled title.

## Files

| File | Change |
|---|---|
| `manifest.json` | public `key` (generated once; private half discarded); `minimum_chrome_version` 140 for `setAccessLevel` on `storage.sync` and `storage.local`; `nativeMessaging`, `scripting`; optional `https://*/*` and `http://*/*` |
| `claude-provider.js` | new: request building, response mapping, native port |
| `ai-providers.js` | `claude` provider, `aiHints`, hints in `buildPrompt` |
| `grouping.js` | `bareName()` for matching existing groups |
| `recency.js` | new, pure: `ageLabel`, `stripAge`, `lastFocus`, `sortByFocus`, injected `applyAgeLabel` |
| `recency-sync.js` | new: Chrome glue for stamps, labels, order, alarm |
| `background.js` | all-window apply, undo, run guard, wiring |
| `popup.html`, `popup.js` | hint field, Claude label, undo button |
| `options.html`, `options.js` | Claude section, standing hints, two recency toggles |
| `native-host/protocol.mjs` | new, pure: framing, validation, prompt, args, response parsing |
| `native-host/host.mjs`, `native-host/install.mjs` | new: process entry, installer |
| `test.mjs`, `test-claude.mjs`, `test-e2e-claude.mjs`, `package.json`, `.gitignore` | tests and scripts |
| `README.md`, `CHANGELOG.md`, `privacy.html`, `.claude/CLAUDE.md`, `docs/cujs/*`, `docs/decisions/*` | docs |

## Rejected alternatives

- **Local HTTP server wrapping `claude -p`:** needs a daemon kept running, and any web page can send requests to
  localhost, so it needs its own authentication. Native messaging has neither problem.
- **Anthropic API key in the extension:** not what was asked; separate billing.
- **Batching tabs:** gives overlapping, inconsistent group names.
- **Putting the age in the group title:** no per-tab information.
- **Preventing discards to keep labels fresh:** would defeat Memory Saver.
- **Required all-sites permission:** too broad for people who only want grouping.

## Acceptance criteria

1. With the host installed and Claude selected, *Test AI Connection* reports success; without it, the
   error names the install command.
2. One click groups tabs in two or more windows, including tabs from a hand-made group; no tab changes window.
3. A standing hint and a one-off hint both appear in the prompt `claude` receives.
4. Undo restores previous groups and tab order, including after the popup was closed and reopened.
5. Titles read `4hr - …` / `1d - …`, and `4hr` sits above `1d` in the same group.
6. A page that changes its title keeps exactly one label; the focused tab has none; switching off removes all.
7. Query strings and fragments of tab URLs, also when the URL is the title, and incognito tabs never reach the host.
8. Existing upstream tests still pass; line coverage of new code is at least 80%
   (`npm run test:coverage`, Node's built-in coverage).

## Steps

1. Host protocol, host, installer → verify: unit tests plus a run of the host with a fake and the real `claude`.
2. Provider and hints → verify: unit tests with a mock native port.
3. All-window apply and undo → verify: unit tests with a mock `chrome`.
4. Recency → verify: unit tests for labels, sorting, and title rewriting.
5. UI → verify: end-to-end run in Chrome for Testing with a fake `claude`, and screenshots.
6. Docs → verify: README steps match the commands.

**Rollback:** switch provider and toggles off in Settings, run `npm run install-host -- --uninstall`.

## Session Recovery

- Goal: the three features above in this repo; upstream is remote `upstream`, the fork is `origin`.
- State: check which files in the table exist, then run `npm test`.
- Resume at the first step whose verification fails.
- Constraints: no build step, no runtime dependencies, pure logic stays free of `chrome.*`.

## Goldfish Verdict

- Result: PASS
- Checked: 2026-12-24
- Gaps: found and resolved above: stale tab state after a long run, label stripping of real titles, secrets in URL
  paths, order of the active tab, undo scope, one-tab rule versus joining, source of the manifest key.
