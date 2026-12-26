// Chrome glue for recency.js: remembers when tabs were last focused, keeps the age label in tab
// titles current, and keeps each tab group sorted by last focus.
import { ageLabel, applyAgeLabel, hasAge, lastFocus, sortByFocus, stripAge } from "./recency.js";

const ALARM = "recency";
const PERIOD_MINUTES = 5;
const INJECT_TIMEOUT_MS = 5000;
const WAKE_PERIOD_MS = 24 * 60 * 60 * 1000;
const WAKE_AT_ONCE = 3;
const WAKE_TIMEOUT_MS = 20_000;
const WAKE_POLL_MS = 250;
export const SITE_ACCESS = { origins: ["https://*/*", "http://*/*"] };

const getFocus = async () => (await chrome.storage.session.get("focus")).focus ?? { current: null, seen: {} };
const getSettings = () => chrome.storage.local.get({ ageLabels: false, sortByRecency: false, unlabel: false });

// Focus events arrive in bursts and each one is a read-modify-write, so run them one at a time.
let queue = Promise.resolve();
function updateFocus(change) {
  queue = queue
    .then(async () => {
      const focus = await getFocus();
      await change(focus);
      const live = new Set((await chrome.tabs.query({})).map((tab) => String(tab.id)));
      focus.seen = Object.fromEntries(Object.entries(focus.seen).filter(([id]) => live.has(id)));
      await chrome.storage.session.set({ focus });
    })
    .catch(console.error);
  return queue;
}

// Stamps the tab being left as well as the one being entered.
function moveFocus(findCurrent) {
  const now = Date.now();
  return updateFocus(async (focus) => {
    const tab = await findCurrent();
    if (focus.current !== null) focus.seen[focus.current] = now;
    if (tab) focus.seen[tab.id] = now;
    focus.current = tab?.id ?? null;
    // Also when labels are off: a tab that slept through the switch still has one.
    // Not awaited: a slow page must not hold up later focus events.
    if (tab && hasAge(tab.title)) setLabel(tab, "");
  });
}

const activeTabOf = async (windowId) => (await chrome.tabs.query({ active: true, windowId }))[0];

// "unloaded" without "discarded": restored when the browser started, and not opened since.
const isAsleep = (tab) => tab.discarded || tab.status === "unloaded";

let storageLocked; // no script runs in a page before saved API keys are out of its reach
function setLabel(tab, label) {
  // These cannot run scripts. Frozen tabs are caught up once they wake, sleeping ones by wakeSleeping().
  if (isAsleep(tab) || tab.frozen) return;
  return runInPage(tab.id, applyAgeLabel, label);
}

// Resolves to what the script returns, or undefined if it could not run.
async function runInPage(tabId, func, ...args) {
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(resolve, INJECT_TIMEOUT_MS);
  });
  try {
    await storageLocked;
    const results = await Promise.race([
      chrome.scripting.executeScript({
        target: { tabId },
        func,
        args,
        injectImmediately: true,
      }),
      timeout,
    ]);
    return results?.[0]?.result;
  } catch {
    // Web Store, error pages, tabs closed meanwhile: nothing to label
  } finally {
    clearTimeout(timer);
  }
}

const managedTabs = async () =>
  (await chrome.tabs.query({ windowType: "normal", pinned: false })).filter((tab) => !tab.incognito);
const webTabs = async () =>
  (await chrome.tabs.query({ windowType: "normal" })).filter((tab) => !tab.incognito && tab.url?.startsWith("http"));

// Tabs shown side by side (Chrome 140+). Only one of the two is the active tab, but both are in view.
export const inSplit = (tab) => (tab.splitViewId ?? -1) !== -1;

// Tabs whose title does not show the label it should have.
async function outdatedLabels(seen, now) {
  const tabs = await webTabs();
  const splitsInView = new Set(tabs.filter((tab) => tab.active && inSplit(tab)).map((tab) => tab.splitViewId));
  return tabs
    .map((tab) => {
      // pinned tabs get no label, and lose the one they had before they were pinned
      const inView = splitsInView.has(tab.splitViewId);
      return { tab, label: tab.pinned || inView ? "" : ageLabel(now - lastFocus(tab, seen, now)) };
    })
    .filter(({ tab, label }) => (label ? !tab.title?.startsWith(`${label} - `) : hasAge(tab.title)));
}

async function refreshLabels(seen, now) {
  if (!(await chrome.permissions.contains(SITE_ACCESS))) return;
  await Promise.all(
    (await outdatedLabels(seen, now)).map(async ({ tab, label }) => {
      // it may have been focused since the query above
      if (label && (await chrome.tabs.get(tab.id).catch(() => null))?.active !== false) return;
      await setLabel(tab, label);
    })
  );
}

// --- Sleeping tabs: only a loaded page can change its title, so load it, label it, and put it back to sleep ---
const waking = new Set();
export const isWaking = (tabId) => waking.has(tabId);
const pause = () => new Promise((resolve) => setTimeout(resolve, WAKE_POLL_MS));

// Runs in the page. Another site (a sign-in page, say) must not learn the title the tab had.
function keepTitle(title, origin) {
  const own = document.title;
  if (location.origin === origin) document.title = title;
  return { own, shown: document.title };
}
const swapTitle = (from, to) => void (document.title === from && (document.title = to));

async function wakeTab({ tab, label }, since, lost) {
  const started = Date.now();
  // The tab as it is now, or null once it is closed or the user has been to it: then it is theirs
  const untouched = async () => {
    await queue;
    const { seen } = await getFocus();
    const current = await chrome.tabs.get(tab.id).catch(() => null);
    return current && !current.active && !(seen[tab.id] >= since) ? current : null;
  };
  waking.add(tab.id);
  try {
    let current = await untouched();
    if (!current || !isAsleep(current)) return;
    const { url } = current;
    const name = stripAge(current.title ?? "");
    await chrome.tabs.reload(tab.id);
    do {
      await pause();
      current = await untouched();
      if (!current) return;
    } while (current.status !== "complete" && Date.now() - started < WAKE_TIMEOUT_MS);

    await setLabel(current, label);
    // Keep the title it had: by now the page may say "Loading…". But not the title of an error page,
    // often the address: `lost` has the tabs that failed to load last time.
    let titles;
    if (name && !lost.has(url) && !url.includes(name) && (await untouched())) {
      titles = await runInPage(tab.id, keepTitle, label ? `${label} - ${name}` : name, new URL(url).origin);
    } else titles = await runInPage(tab.id, () => ({ own: document.title, shown: document.title }));
    // Chrome keeps the title it knows of when the tab goes to sleep, and hears of a new one a moment later
    for (let i = 0; i < 8 && current && titles && current.title !== titles.shown; i++) {
      await pause();
      current = await untouched();
    }
    current = await untouched();
    if (titles) lost.delete(url);
    else if (current) lost.add(current.url); // no script runs in an error page
    await chrome.storage.local.set({ lostTitles: [...lost] });
    if (current) await chrome.tabs.discard(tab.id); // does nothing if the tab is active by now
    else {
      await runInPage(tab.id, applyAgeLabel, ""); // moveFocus() may have done so already
      const bare = (title) => (label && title.startsWith(`${label} - `) ? title.slice(label.length + 3) : title);
      if (titles) await runInPage(tab.id, swapTitle, bare(titles.shown), bare(titles.own));
    }
  } catch {
    // closed meanwhile, or Chrome refuses to reload or discard it
  } finally {
    waking.delete(tab.id);
  }
}

// A few at a time, for as long as `wanted` holds. Resolves to whether all of them had their turn.
async function wakeTabs(due, wanted, onStart) {
  const since = Date.now();
  // By address, because tab IDs change when the browser restarts
  const { lostTitles = [] } = await chrome.storage.local.get("lostTitles");
  const open = new Set((await webTabs()).map((tab) => tab.url));
  const lost = new Set(lostTitles.filter((url) => open.has(url)));
  const keepalive = setInterval(chrome.runtime.getPlatformInfo, 20_000);
  let stopped = false;
  const worker = async () => {
    while (due.length && !stopped) {
      // offline, error pages would replace them
      if (navigator.onLine === false || !(await wanted())) stopped = true;
      const next = stopped ? undefined : due.shift();
      if (!next) return;
      await onStart?.(next.tab.id);
      await wakeTab(next, since, lost);
    }
  };
  try {
    await Promise.all(Array.from({ length: WAKE_AT_ONCE }, worker));
  } finally {
    clearInterval(keepalive);
  }
  return !stopped;
}

let wakeRuns = Promise.resolve();
function queueWakeRun(run) {
  // no page is loaded for nothing: without the lock, no script would run in it
  wakeRuns = wakeRuns.then(() => storageLocked).then(run).catch(console.error);
  return wakeRuns;
}

const labelsOn = async () => (await getSettings()).ageLabels;
const hasAccess = () => chrome.permissions.contains(SITE_ACCESS);

// Once a day. A run that was cut short goes on at the next refresh, without the tabs it already tried.
const wakeSleeping = () =>
  queueWakeRun(async () => {
    const { lastWake = 0 } = await chrome.storage.local.get("lastWake");
    const now = Date.now();
    const wanted = async () => (await labelsOn()) && (await hasAccess());
    if (now - lastWake < WAKE_PERIOD_MS || !(await wanted())) return;
    const { woken = [] } = await chrome.storage.session.get("woken");
    const { seen } = await getFocus();
    const asleep = (await outdatedLabels(seen, now)).filter(({ tab }) => isAsleep(tab) && !tab.active);
    if (!asleep.length) return;
    const finished = await wakeTabs(asleep.filter(({ tab }) => !woken.includes(tab.id)), wanted, (id) => {
      woken.push(id);
      return chrome.storage.session.set({ woken });
    });
    if (!finished) return;
    await chrome.storage.local.set({ lastWake: now });
    await chrome.storage.session.remove("woken");
  });

// After labels are switched off. `unlabel` stays set until this is done, so that a later refresh can finish it.
const removeLabels = () =>
  queueWakeRun(async () => {
    if (await labelsOn()) return;
    await chrome.storage.local.remove("lastWake"); // switched on again, they get their labels at once
    await chrome.storage.session.remove("woken");
    if (await hasAccess()) {
      const labelled = (await webTabs()).filter((tab) => hasAge(tab.title));
      await Promise.all(labelled.map((tab) => setLabel(tab, "")));
      const due = labelled.filter((tab) => isAsleep(tab) && !tab.active).map((tab) => ({ tab, label: "" }));
      if (!(await wakeTabs(due, async () => !(await labelsOn()) && (await hasAccess())))) return;
    }
    await chrome.storage.local.remove("unlabel");
    await updateAlarm();
  });

// Grouping, undo and sorting each take several steps on the tab strip, so they take turns.
let tabStrip = Promise.resolve();
export function withTabStrip(work) {
  const run = tabStrip.then(work);
  tabStrip = run.catch(() => {});
  return run;
}

async function sortGroups(seen, now) {
  if (!chrome.tabGroups) return;
  const NONE = chrome.tabGroups.TAB_GROUP_ID_NONE;
  const groupIds = new Set((await managedTabs()).map((tab) => tab.groupId ?? NONE));
  groupIds.delete(NONE);
  for (const groupId of groupIds) {
    const tabs = (await chrome.tabs.query({ groupId })).sort((a, b) => a.index - b.index);
    if (!tabs.length || tabs.some(inSplit)) continue; // moving a tab in between would end the split view
    const sorted = sortByFocus(tabs, seen, now);
    if (sorted.every((tab, i) => tab.id === tabs[i].id)) continue;
    try {
      // One call, so nothing can change halfway. Chrome moves the tabs one by one from the front:
      // each lands between two tabs of the group, or at its edge, and so stays in it.
      await chrome.tabs.move(sorted.map((tab) => tab.id), { index: tabs[0].index });
      const after = new Map((await chrome.tabs.query({ windowId: tabs[0].windowId })).map((tab) => [tab.id, tab]));
      const dropped = sorted.filter((tab) => after.get(tab.id)?.groupId === NONE).map((tab) => tab.id);
      if (dropped.length) await chrome.tabs.group({ groupId, tabIds: dropped });
    } catch {
      // the user is dragging a tab, or closed one: the next run finishes the job
    }
  }
}

let syncing = Promise.resolve();
export function syncRecency() {
  const run = syncing.then(refresh);
  syncing = run.catch(() => {});
  return run;
}

async function refresh() {
  const { ageLabels, sortByRecency, unlabel } = await getSettings();
  if (!ageLabels && !sortByRecency && !unlabel) return;
  await queue; // include focus changes still being recorded
  const { seen } = await getFocus();
  const now = Date.now();
  if (sortByRecency) await withTabStrip(() => sortGroups(seen, now));
  if (ageLabels) await refreshLabels(seen, now);
  // Not awaited: these can take minutes
  if (ageLabels) wakeSleeping();
  else if (unlabel) removeLabels();
}

async function updateAlarm() {
  const { ageLabels, sortByRecency, unlabel } = await getSettings();
  if (!ageLabels && !sortByRecency && !unlabel) return chrome.alarms.clear(ALARM);
  if (!(await chrome.alarms.get(ALARM))) await chrome.alarms.create(ALARM, { periodInMinutes: PERIOD_MINUTES });
}

// Until the first focus event we would not know which tab is being left.
export async function recordFirstFocus() {
  if (!(await chrome.storage.session.get("focus")).focus) await moveFocus(activeTabInFocusedWindow);
}

export function startRecency(locked) {
  storageLocked = locked;
  chrome.tabs.onActivated.addListener(({ tabId }) =>
    moveFocus(async () => {
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      // a tab can become active in a window behind the focused one
      const focused = tab && (await chrome.windows.get(tab.windowId).catch(() => null))?.focused;
      return focused ? tab : activeTabInFocusedWindow();
    })
  );
  chrome.windows.onFocusChanged.addListener((windowId) =>
    moveFocus(() => (windowId === chrome.windows.WINDOW_ID_NONE ? null : activeTabOf(windowId)))
  );
  chrome.tabs.onReplaced.addListener((addedId, removedId) =>
    updateFocus((focus) => {
      if (focus.seen[removedId]) focus.seen[addedId] = focus.seen[removedId];
      if (focus.current === removedId) focus.current = addedId;
    })
  );
  chrome.alarms.onAlarm.addListener((alarm) => (alarm.name === ALARM ? syncRecency() : undefined));
  chrome.storage.onChanged.addListener(async (changes, area) => {
    if (area !== "local" || !(changes.ageLabels || changes.sortByRecency)) return;
    const switchedOff = changes.ageLabels?.oldValue && !changes.ageLabels.newValue;
    if (switchedOff) await chrome.storage.local.set({ unlabel: true });
    await updateAlarm();
    if (switchedOff) {
      await syncing; // it may still be adding labels
      await Promise.all((await webTabs()).filter((tab) => hasAge(tab.title)).map((tab) => setLabel(tab, "")));
    }
    await syncRecency();
  });
  // Site access can be granted again while the setting is already on, which changes no setting
  chrome.permissions.onAdded.addListener(() => syncRecency());
  recordFirstFocus().catch(console.error);
  // Alarms can be lost on a browser restart; the worker always runs this when it starts.
  updateAlarm().catch(console.error);
}

async function activeTabInFocusedWindow() {
  const win = await chrome.windows.getLastFocused().catch(() => null);
  return win?.focused ? activeTabOf(win.id) : null;
}
