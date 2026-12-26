// Chrome glue for recency.js: remembers when tabs were last focused, keeps the age label in tab
// titles current, and keeps each tab group sorted by last focus.
import { ageLabel, applyAgeLabel, hasAge, lastFocus, sortByFocus } from "./recency.js";

const ALARM = "recency";
const PERIOD_MINUTES = 5;
const INJECT_TIMEOUT_MS = 5000;
export const SITE_ACCESS = { origins: ["https://*/*", "http://*/*"] };

const getFocus = async () => (await chrome.storage.session.get("focus")).focus ?? { current: null, seen: {} };
const getSettings = () => chrome.storage.local.get({ ageLabels: false, sortByRecency: false });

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

let storageLocked; // no script runs in a page before saved API keys are out of its reach
async function setLabel(tab, label) {
  // Discarded and frozen tabs cannot run scripts; they are caught up once they wake.
  if (tab.discarded || tab.frozen) return;
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(resolve, INJECT_TIMEOUT_MS);
  });
  try {
    await storageLocked;
    await Promise.race([
      chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: applyAgeLabel,
        args: [label],
        injectImmediately: true,
      }),
      timeout,
    ]);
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

async function refreshLabels(seen, now) {
  if (!(await chrome.permissions.contains(SITE_ACCESS))) return;
  const tabs = await webTabs();
  const splitsInView = new Set(tabs.filter((tab) => tab.active && inSplit(tab)).map((tab) => tab.splitViewId));
  await Promise.all(
    tabs.map(async (tab) => {
      // pinned tabs get no label, and lose the one they had before they were pinned
      const inView = splitsInView.has(tab.splitViewId);
      const label = tab.pinned || inView ? "" : ageLabel(now - lastFocus(tab, seen, now));
      const isCurrent = label ? tab.title?.startsWith(`${label} - `) : !hasAge(tab.title);
      if (isCurrent) return;
      // it may have been focused since the query above
      if (label && (await chrome.tabs.get(tab.id).catch(() => null))?.active !== false) return;
      await setLabel(tab, label);
    })
  );
}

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
  const { ageLabels, sortByRecency } = await getSettings();
  if (!ageLabels && !sortByRecency) return;
  await queue; // include focus changes still being recorded
  const { seen } = await getFocus();
  const now = Date.now();
  if (sortByRecency) await withTabStrip(() => sortGroups(seen, now));
  if (ageLabels) await refreshLabels(seen, now);
}

async function updateAlarm() {
  const { ageLabels, sortByRecency } = await getSettings();
  if (!ageLabels && !sortByRecency) return chrome.alarms.clear(ALARM);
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
    await updateAlarm();
    if (changes.ageLabels?.oldValue && !changes.ageLabels.newValue) {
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
