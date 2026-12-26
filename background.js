import { bareName, byDomain, domainName, formatTitle, groupAction, CATEGORIES } from "./grouping.js";
import { classifyTabs, getAIConfig, resolveActiveProvider, testProviderConnection } from "./ai-providers.js";
import { inSplit, isWaking, startRecency, syncRecency, withTabStrip } from "./recency-sync.js";
import { stripAge } from "./recency.js";

const COLORS = ["blue", "red", "yellow", "green", "pink", "purple", "cyan", "orange", "grey"];
const MOVE_ATTEMPTS = 3;
const AI_BUSY = "AI grouping is already running. It continues when the popup closes.";

// Browser compatibility checks
const hasTabGroups = typeof chrome.tabGroups !== "undefined";
const TAB_GROUP_ID_NONE = chrome.tabGroups?.TAB_GROUP_ID_NONE ?? -1;

// Age labels run a script in web pages. Neither saved API keys nor our messages are for that side.
const storageLocked = Promise.all(
  [chrome.storage.sync, chrome.storage.local].map((area) => area.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" }))
);
storageLocked.catch(console.error);
const fromOwnPage = (sender) => !!sender?.url?.startsWith(chrome.runtime.getURL(""));

// Long-lived port for grouping so we can stream progress to the popup.
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "group" || !fromOwnPage(port.sender)) return;
  // The popup closes as soon as it loses focus; the run must carry on without it.
  let open = true;
  port.onDisconnect.addListener(() => {
    open = false;
  });
  const post = (message) => {
    if (open) port.postMessage(message);
  };
  port.onMessage.addListener(async (msg) => {
    try {
      const result = await runFromPopup(msg, (text) => post({ progress: text }));
      post({ done: true, ...result });
    } catch (e) {
      post({ done: true, error: e.message });
    }
  });
});

let aiRunning = false;
async function oneAIRun(work) {
  if (aiRunning) return { error: AI_BUSY };
  aiRunning = true;
  try {
    return await work();
  } finally {
    aiRunning = false;
  }
}

async function runFromPopup(msg, onProgress) {
  if (msg.mode !== "ai") return group(msg, onProgress);
  return oneAIRun(async () => {
    // Claude sorts every window; the other providers keep to loose tabs and groups we created
    const provider = await resolveActiveProvider(await getAIConfig());
    const result = await (provider === "claude" && msg.allWindows
      ? groupAllWindows(msg, onProgress)
      : group(msg, onProgress));
    syncRecency().catch(console.error); // not awaited: slow pages must not delay the result
    return result;
  });
}

startRecency(storageLocked);

chrome.commands.onCommand.addListener((command) => {
  if (command === "group-tabs") group({ mode: "domain" }, () => {});
});

chrome.runtime.onInstalled.addListener((details) => {
  if (details.reason === "install") chrome.tabs.create({ url: "welcome.html" });
});

// --- Auto-group: new ungrouped http tabs join/create a domain group as they load ---
chrome.tabs.onUpdated.addListener(async (tabId, info, tab) => {
  if (!hasTabGroups) return;
  if (info.status !== "complete" || isWaking(tabId)) return;
  if (tab.pinned || (tab.groupId !== undefined && tab.groupId !== TAB_GROUP_ID_NONE)) return;
  const name = domainName(tab.url ?? "");
  if (!name) return;
  const { autoGroup = false } = await chrome.storage.local.get("autoGroup");
  if (!autoGroup) return;

  const existing = await chrome.tabGroups.query({ windowId: tab.windowId });
  const match = existing.find((g) => g.title === name);
  if (match) {
    await chrome.tabs.group({ tabIds: [tabId], groupId: match.id });
    return;
  }

  const siblings = (
    await chrome.tabs.query({ windowId: tab.windowId, pinned: false, groupId: TAB_GROUP_ID_NONE })
  ).filter((t) => t.id !== tabId && t.url?.startsWith("http") && domainName(t.url) === name);
  if (!groupAction(undefined, 1 + siblings.length)) return; // singleton stays loose, same rule as group()

  const groupId = await chrome.tabs.group({ tabIds: [tabId, ...siblings.map((t) => t.id)] });
  await chrome.tabGroups.update(groupId, { title: name, color: COLORS[Math.floor(Math.random() * COLORS.length)] });
  await rememberOwnGroups([groupId]);
});

// --- Auto-organize on idle: sweep ungrouped tabs while the user is away ---
chrome.idle.setDetectionInterval(1800); // 30 min of no input
chrome.idle.onStateChanged.addListener((state) => {
  if (state !== "idle") return;
  return runIdleOrganize().catch(console.error);
});

async function runIdleOrganize() {
  const { idleMode = "off" } = await chrome.storage.local.get("idleMode");
  if (idleMode === "off") return { error: "Choose an organize-while-away mode first" };

  const loose = (
    await chrome.tabs.query({
      lastFocusedWindow: true,
      pinned: false,
      groupId: TAB_GROUP_ID_NONE,
    })
  ).filter((tab) => tab.url?.startsWith("http"));

  let result = { grouped: 0, groups: 0, mode: idleMode };
  let fallback = false;
  try {
    if (loose.length) {
      const run = () => group({ mode: idleMode, includeSingletons: true }, () => {});
      result = await (idleMode === "ai" ? oneAIRun(run) : run());
      if (result.error === AI_BUSY) return result;
      if (result.error && idleMode === "ai") {
        result = await group({ mode: "domain", includeSingletons: true }, () => {});
        fallback = true;
      }
    }
  } catch (error) {
    result = { error: error.message, grouped: 0, groups: 0, mode: idleMode };
  }

  const record = {
    ...result,
    at: Date.now(),
    requestedMode: idleMode,
    eligible: loose.length,
    skipped: Math.max(0, loose.length - (result.grouped ?? 0)),
    fallback,
  };
  await chrome.storage.local.set({ idleLastRun: record });
  return record;
}

// --- Auto-save: crash recovery snapshots ---
// Any group change schedules a debounced save (each event resets the 30s alarm).
// Keeps the last 3 auto-saves, always in storage.local (sync has write-rate limits).
const AUTO_KEEP = 3;

if (hasTabGroups) {
  for (const ev of [chrome.tabGroups.onCreated, chrome.tabGroups.onUpdated, chrome.tabGroups.onRemoved]) {
    ev?.addListener?.(scheduleAutoSave);
  }
}
chrome.tabs.onUpdated.addListener((_id, info) => {
  if (info.groupId !== undefined) scheduleAutoSave();
});

async function scheduleAutoSave() {
  if (!hasTabGroups) return;
  const { autoSaveMins = 0 } = await chrome.storage.local.get("autoSaveMins");
  if (!autoSaveMins) return; // off
  // throttle, not debounce — resetting the alarm on every event would postpone
  // the snapshot forever while tabs are churning, which is when recovery matters
  if (await chrome.alarms.get("autosave")) return;
  chrome.alarms.create("autosave", { delayInMinutes: autoSaveMins });
}

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name !== "autosave") return;
  if (!hasTabGroups) return;
  // off-check at fire time too — a pending alarm survives the setting change
  const { autoSaveMins = 0 } = await chrome.storage.local.get("autoSaveMins");
  if (!autoSaveMins) return;
  const groups = await chrome.tabGroups.query({});
  // ponytail: no groups → keep last good auto-save (crash-recovery bias over freshness)
  if (!groups.length) return;
  const local = await getLocalSaved();
  const name = `Auto-saved ${new Date().toLocaleTimeString("en-GB")}`; // HH:MM:SS, unique key
  local[name] = { savedAt: Date.now(), auto: true, groups: await snapshotGroups(groups) };
  const autoNames = Object.entries(local)
    .filter(([, s]) => s.auto)
    .sort((a, b) => b[1].savedAt - a[1].savedAt)
    .map(([n]) => n);
  for (const n of autoNames.slice(AUTO_KEEP)) delete local[n];
  await chrome.storage.local.set({ savedGroups: local });
});

// One tabs.query for all groups instead of one per group.
async function snapshotGroups(groups) {
  const tabs = await chrome.tabs.query({});
  return groups.map((g) => ({
    title: g.title,
    color: g.color,
    urls: tabs.filter((t) => t.groupId === g.id).map((t) => t.url),
  }));
}

async function getLocalSaved() {
  return (await chrome.storage.local.get("savedGroups")).savedGroups ?? {};
}
async function getSyncSaved() {
  return (await chrome.storage.sync.get("savedGroups")).savedGroups ?? {};
}
// merges both storage areas — name collision: local wins
async function getSaved() {
  const [sync, local] = await Promise.all([getSyncSaved(), getLocalSaved()]);
  return { ...sync, ...local };
}

// Deletes `name` from both areas, optionally placing `entry` in one of them
// (sync when it fits the 8KB/item quota, else local). Only writes areas that
// actually changed — sync in particular has write-rate limits worth respecting.
async function writeSaved(name, entry) {
  const [local, sync] = await Promise.all([getLocalSaved(), getSyncSaved()]);
  const hadLocal = name in local;
  const hadSync = name in sync;
  delete local[name];
  delete sync[name];
  if (entry) {
    sync[name] = entry;
    // all sync snapshots share one storage item — the 8KB/item quota covers the
    // whole object, so size-check the object, not the entry; overflow goes local
    if (JSON.stringify(sync).length >= 7000) {
      delete sync[name];
      local[name] = entry;
    }
  }
  const writes = [];
  if (hadLocal || name in local) writes.push(chrome.storage.local.set({ savedGroups: local }));
  if (hadSync || name in sync) writes.push(chrome.storage.sync.set({ savedGroups: sync }));
  await Promise.all(writes);
}

const handlers = {
  save,
  restore,
  removeSaved,
  restoreSaved,
  listSaved,
  ungroupAll,
  restoreGroups,
  toggleCollapse,
  windowSummary,
  runIdleOrganize,
  aiStatus,
  testAIProvider,
  undoAI,
};

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!fromOwnPage(sender)) return;
  const handler = Object.hasOwn(handlers, msg.action) ? handlers[msg.action] : undefined;
  if (!handler) {
    sendResponse({ error: `Unsupported action: ${msg.action}. Reload the extension.` });
    return;
  }
  handler(msg)
    .then(sendResponse)
    .catch((e) => sendResponse({ error: e.message }));
  return true; // async response
});

// mode "domain": instant, only ungrouped tabs. mode "ai": also regroups groups WE created
// (tracked in storage.session) — manual groups and pinned tabs are never touched.
async function group({ mode, includeSingletons = false, hints }, onProgress) {
  if (!hasTabGroups) {
    return { error: "Tab groups are not supported by this browser (e.g. Arc)." };
  }

  const { ownGroups = [] } = await chrome.storage.session.get("ownGroups");
  const own = new Set(ownGroups);
  const tabs = (await chrome.tabs.query({ lastFocusedWindow: true, pinned: false })).filter(
    (t) =>
      t.url?.startsWith("http") &&
      (t.groupId === TAB_GROUP_ID_NONE || (mode === "ai" && own.has(t.groupId)))
  );
  if (!tabs.length) return { grouped: 0, groups: 0, mode, eligible: 0, skipped: 0 };

  let assignment;
  if (mode === "ai") {
    const groupTitles = new Map(
      (await chrome.tabGroups.query({ windowId: tabs[0].windowId })).map((g) => [g.id, g.title])
    );
    onProgress("Checking AI provider…");
    const keepalive = setInterval(chrome.runtime.getPlatformInfo, 20_000);
    try {
      assignment = await classifyTabs(tabs.map(withoutAge), onProgress, { hints, groupTitles });
    } catch (e) {
      return { error: e.message || "AI classification failed" };
    } finally {
      clearInterval(keepalive);
    }
  } else {
    assignment = byDomain(tabs);
  }

  const { windowId } = tabs[0];
  const { grouped, groups, newIds, failure } = await withTabStrip(async () => {
    const same = (tab, old) => tab.url === old.url && tab.groupId === old.groupId;
    const now = unchanged(tabs, await chrome.tabs.query({ windowId, pinned: false }), same);
    return arrangeWindow(windowId, assignment, now, { mode, includeSingletons });
  });
  await rememberOwnGroups(newIds);
  // that undo record is now out of date: using it would also throw away this run
  if (mode === "ai" && grouped) await chrome.storage.session.remove("aiUndo");
  if (!grouped && failure) return { error: `Chrome could not move the tabs: ${failure}` };
  return { grouped, groups, mode, eligible: tabs.length, skipped: Math.max(0, tabs.length - grouped) };
}

// AI runs can take minutes. Of the tabs that were classified, keep those that are still the same.
function unchanged(before, now, same) {
  const old = new Map(before.map((tab) => [tab.id, tab]));
  return now.filter((tab) => old.has(tab.id) && same(tab, old.get(tab.id)));
}

// Moves the tabs of one window into groups. A category joins the group that already has its name.
// takeOver: the run may also rename groups, and take a tab out of a group it no longer belongs to.
async function arrangeWindow(windowId, assignment, tabs, { mode, includeSingletons = false, takeOver = false }) {
  const result = { grouped: 0, groups: 0, newIds: [] };
  const present = new Map(tabs.map((tab) => [tab.id, tab]));
  const key = mode === "ai" ? bareName : (title) => title;
  // reversed so with duplicate titles the oldest group wins, deterministically
  const existing = new Map((await chrome.tabGroups.query({ windowId })).reverse().map((g) => [key(g.title), g.id]));
  // shuffle: random colors each run, no repeats until all 9 are used
  const colors = COLORS.map((c) => [Math.random(), c]).sort((a, b) => a[0] - b[0]).map(([, c]) => c);

  const hasGroup = ({ name }) => existing.has(key(formatTitle(mode, name)));
  const used = new Set();
  for (const { name, borrowed, ...category } of keepSplitsTogether(assignment, present, hasGroup)) {
    const title = formatTitle(mode, name);
    let { tabIds } = category;
    let existingId = existing.get(key(title));
    for (let attempt = 1; tabIds.length; attempt++) {
      try {
        const count = tabIds.filter((id) => !borrowed.has(id)).length;
        if (!groupAction(existingId, count, includeSingletons)) {
          if (takeOver && present.get(tabIds[0]).groupId !== TAB_GROUP_ID_NONE) await chrome.tabs.ungroup(tabIds);
          break;
        }
        // without a windowId Chrome would pull the tabs into whichever window has focus
        const groupId = await chrome.tabs.group(
          existingId !== undefined ? { tabIds, groupId: existingId } : { tabIds, createProperties: { windowId } }
        );
        if (groupId !== existingId) {
          await chrome.tabGroups.update(groupId, { title, color: colors[result.newIds.length % colors.length] });
          result.newIds.push(groupId);
          if (mode === "ai") existing.set(key(title), groupId); // "Mail" and "📬 mail" are one group
        } else if (takeOver && !used.has(groupId)) await chrome.tabGroups.update(groupId, { title });
        used.add(groupId);
        result.grouped += tabIds.length;
        result.groups = used.size;
        break;
      } catch (e) {
        if (attempt === MOVE_ATTEMPTS) {
          console.warn(`Could not group "${title}":`, e);
          result.failure = e.message;
          break;
        }
        // A tab was closed, the group lost its last tab, or the user is dragging a tab: look again.
        if (attempt > 1) await new Promise((resolve) => setTimeout(resolve, 500));
        const here = new Set((await chrome.tabs.query({ windowId, pinned: false })).map((tab) => tab.id));
        tabIds = tabIds.filter((id) => here.has(id));
        if (!(await chrome.tabGroups.query({ windowId })).some((g) => g.id === existingId)) existingId = undefined;
      }
    }
  }
  return result;
}

// Chrome groups the two halves of a split view together, so both go to the larger of their categories,
// or if equal to the one that has a group already.
// There, the other half is "borrowed": it does not count towards the two tabs that a group needs.
function keepSplitsTogether(assignment, present, hasGroup) {
  const plan = Object.entries(assignment).map(([name, ids]) => ({
    name,
    tabIds: ids.filter((id) => present.has(id)),
    borrowed: new Set(),
  }));
  const homes = new Map(); // splitViewId -> category
  const bestFirst = (a, b) => b.tabIds.length - a.tabIds.length || hasGroup(b) - hasGroup(a);
  for (const category of [...plan].sort(bestFirst)) {
    for (const tab of category.tabIds.map((id) => present.get(id)).filter(inSplit)) {
      if (!homes.has(tab.splitViewId)) homes.set(tab.splitViewId, category);
    }
  }
  for (const category of plan) {
    category.tabIds = category.tabIds.filter((id) => {
      const home = homes.get(present.get(id).splitViewId) ?? category;
      if (home !== category) home.borrowed.add(id);
      return home === category;
    });
  }
  for (const { tabIds, borrowed } of plan) tabIds.push(...borrowed);
  return plan;
}

// Also prunes groups that no longer exist so the list can't grow unbounded.
let ownGroupsQueue = Promise.resolve();
function rememberOwnGroups(newIds) {
  ownGroupsQueue = ownGroupsQueue
    .then(async () => {
      const { ownGroups = [] } = await chrome.storage.session.get("ownGroups");
      const live = new Set((await chrome.tabGroups.query({})).map((g) => g.id));
      await chrome.storage.session.set({ ownGroups: [...ownGroups, ...newIds].filter((id) => live.has(id)) });
    })
    .catch(console.error);
  return ownGroupsQueue;
}

const withoutAge = (tab) => ({ ...tab, title: stripAge(tab.title ?? "") });

const sortableTabs = async () =>
  (await chrome.tabs.query({ windowType: "normal", pinned: false })).filter(
    (tab) => !tab.incognito && tab.url?.startsWith("http")
  );

// One classification for every window, including groups made by hand. Tabs stay in their window.
async function groupAllWindows({ hints }, onProgress) {
  if (!hasTabGroups) return { error: "Tab groups are not supported by this browser (e.g. Arc)." };
  const before = await sortableTabs();
  if (!before.length) return { grouped: 0, groups: 0, mode: "ai", eligible: 0, skipped: 0 };
  const used = new Set(before.map((tab) => tab.groupId)); // leaves out groups in incognito windows
  const groupTitles = new Map(
    (await chrome.tabGroups.query({})).filter((g) => used.has(g.id)).map((g) => [g.id, g.title])
  );

  let assignment;
  try {
    assignment = await classifyTabs(before, onProgress, { hints, groupTitles });
  } catch (e) {
    return { error: e.message || "AI classification failed" };
  }

  onProgress("Arranging groups…");
  let grouped = 0;
  let groups = 0;
  let failure;
  await withTabStrip(async () => {
    const now = unchanged(before, await sortableTabs(), (tab, old) => tab.url === old.url);
    if (!now.length) return; // nothing will change, so keep the undo record of the last run
    await saveUndo();
    for (const windowId of new Set(now.map((tab) => tab.windowId))) {
      const tabs = now.filter((tab) => tab.windowId === windowId);
      const result = await arrangeWindow(windowId, assignment, tabs, { mode: "ai", takeOver: true });
      await rememberOwnGroups(result.newIds);
      grouped += result.grouped;
      groups += result.groups;
      failure ??= result.failure;
    }
  });
  if (!grouped && failure) return { error: `Chrome could not move the tabs: ${failure}`, canUndo: await canUndoAI() };
  return {
    grouped,
    groups,
    mode: "ai",
    allWindows: true,
    canUndo: await canUndoAI(),
    eligible: before.length,
    skipped: Math.max(0, before.length - grouped),
  };
}

const canUndoAI = async () => !!(await chrome.storage.session.get("aiUndo")).aiUndo;

// Everything needed to put all windows back: tab order plus each group's look and members.
async function saveUndo() {
  const tabs = (await chrome.tabs.query({ windowType: "normal", pinned: false })).filter((tab) => !tab.incognito);
  const windows = {};
  for (const tab of [...tabs].sort((a, b) => a.index - b.index)) (windows[tab.windowId] ??= []).push(tab.id);
  const { ownGroups = [] } = await chrome.storage.session.get("ownGroups");
  const groups = (await chrome.tabGroups.query({}))
    .map(({ id, windowId, title, color, collapsed }) => ({
      windowId,
      title,
      color,
      collapsed,
      own: ownGroups.includes(id),
      tabIds: tabs.filter((tab) => tab.groupId === id).map((tab) => tab.id),
    }))
    .filter((g) => g.tabIds.length);
  await chrome.storage.session.set({ aiUndo: { windows, groups } });
}

async function undoAI() {
  if (aiRunning) return { error: "Wait for AI grouping to finish first." };
  return withTabStrip(restoreBeforeAI);
}

async function restoreBeforeAI() {
  const { aiUndo } = await chrome.storage.session.get("aiUndo");
  if (!aiUndo) return { error: "Nothing to undo." };
  const here = new Map((await chrome.tabs.query({ pinned: false })).map((tab) => [tab.id, tab]));
  const inWindow = (ids, windowId) => ids.filter((id) => here.get(id)?.windowId === windowId);

  let restored = 0;
  const ownIds = [];
  for (const [key, order] of Object.entries(aiUndo.windows)) {
    const windowId = Number(key);
    const tabIds = inWindow(order, windowId);
    if (!tabIds.length) continue;
    const groupedIds = tabIds.filter((id) => here.get(id).groupId !== TAB_GROUP_ID_NONE);
    if (groupedIds.length) await chrome.tabs.ungroup(groupedIds);
    const now = (await chrome.tabs.query({ windowId })).sort((a, b) => a.index - b.index);
    const current = now.map((tab) => tab.id).filter((id) => tabIds.includes(id));
    // only when needed, because moving one half of a split view ends the split
    if (current.join() !== tabIds.join()) {
      await chrome.tabs.move(tabIds, { windowId, index: now.filter((tab) => tab.pinned).length });
    }
    for (const g of aiUndo.groups.filter((candidate) => candidate.windowId === windowId)) {
      const members = inWindow(g.tabIds, windowId);
      if (!members.length) continue;
      const groupId = await chrome.tabs.group({ tabIds: members, createProperties: { windowId } });
      await chrome.tabGroups.update(groupId, { title: g.title, color: g.color, collapsed: g.collapsed });
      if (g.own) ownIds.push(groupId);
    }
    restored += tabIds.length;
  }
  await rememberOwnGroups(ownIds);
  await chrome.storage.session.remove("aiUndo");
  return { restored };
}

async function aiStatus() {
  try {
    const config = await getAIConfig();
    const activeProvider = await resolveActiveProvider(config);
    let builtinAvailable = false;
    try {
      builtinAvailable =
        typeof LanguageModel !== "undefined" && (await LanguageModel.availability()) !== "unavailable";
    } catch {
      builtinAvailable = false;
    }
    return {
      ai: activeProvider !== "none",
      activeProvider,
      builtinAvailable,
      hasTabGroups,
      canUndoAI: await canUndoAI(),
    };
  } catch {
    return { ai: false, activeProvider: "none", builtinAvailable: false, hasTabGroups };
  }
}

async function testAIProvider(msg) {
  return await testProviderConnection(msg.provider, msg.config);
}

async function windowSummary() {
  const win = await chrome.windows.getLastFocused();
  const tabs = await chrome.tabs.query({ windowId: win.id });
  let groups = [];
  if (hasTabGroups) {
    groups = await chrome.tabGroups.query({ windowId: win.id });
  }
  const loose = tabs.filter(
    (tab) => !tab.pinned && (tab.groupId === undefined || tab.groupId === TAB_GROUP_ID_NONE) && tab.url?.startsWith("http")
  ).length;
  return {
    tabs: tabs.length,
    groups: groups.length,
    loose,
    collapsed: groups.length > 0 && groups.every((group) => group.collapsed),
    hasTabGroups,
  };
}

async function ungroupAll() {
  if (!hasTabGroups) return { error: "Tab groups are not supported by this browser (e.g. Arc)." };
  const win = await chrome.windows.getLastFocused();
  const groups = await chrome.tabGroups.query({ windowId: win.id });
  const tabs = await chrome.tabs.query({ windowId: win.id });
  const undo = groups.map((group) => ({
    title: group.title,
    color: group.color,
    collapsed: group.collapsed,
    tabIds: tabs.filter((tab) => tab.groupId === group.id).map((tab) => tab.id),
  }));
  const tabIds = undo.flatMap((group) => group.tabIds);
  if (tabIds.length) await chrome.tabs.ungroup(tabIds);
  return { ungrouped: tabIds.length, groups: undo };
}

async function restoreGroups({ groups }) {
  if (!hasTabGroups) return { error: "Tab groups are not supported by this browser (e.g. Arc)." };
  const live = new Set((await chrome.tabs.query({})).map((tab) => tab.id));
  let restored = 0;
  for (const group of groups) {
    const tabIds = group.tabIds.filter((id) => live.has(id));
    if (!tabIds.length) continue;
    const groupId = await chrome.tabs.group({ tabIds });
    await chrome.tabGroups.update(groupId, {
      title: group.title,
      color: group.color,
      collapsed: group.collapsed,
    });
    restored += tabIds.length;
  }
  return { restored };
}

async function toggleCollapse() {
  if (!hasTabGroups) return { error: "Tab groups are not supported by this browser (e.g. Arc)." };
  const win = await chrome.windows.getLastFocused();
  const groups = await chrome.tabGroups.query({ windowId: win.id });
  if (!groups.length) return { error: "No tab groups" };
  const collapsed = groups.some((group) => !group.collapsed);
  await Promise.all(groups.map((group) => chrome.tabGroups.update(group.id, { collapsed })));
  return { collapsed };
}

async function save({ name }) {
  if (!hasTabGroups) return { error: "Tab groups are not supported by this browser (e.g. Arc)." };
  const win = await chrome.windows.getLastFocused();
  const groups = await chrome.tabGroups.query({ windowId: win.id });
  if (!groups.length) return { error: "No tab groups in this window" };

  const entry = { savedAt: Date.now(), groups: await snapshotGroups(groups) };
  await writeSaved(name, entry);
  return { saved: groups.length };
}

async function restore({ name }) {
  const snap = (await getSaved())[name];
  if (!snap) return { error: `No saved set named "${name}"` };

  const totalTabs = snap.groups.reduce((count, group) => count + group.urls.length, 0);
  const open = new Set((await chrome.tabs.query({})).map((tab) => tab.url));
  const groups = snap.groups
    .map((group) => ({ ...group, urls: group.urls.filter((url) => !open.has(url)) }))
    .filter((group) => group.urls.length);
  const skipped = totalTabs - groups.reduce((count, group) => count + group.urls.length, 0);
  if (!groups.length) return { error: "All tabs are already open", skipped };

  const firstUrl = groups[0].urls.shift();
  const win = await chrome.windows.create({ url: firstUrl, focused: true });
  const activeTabId = win.tabs[0].id;
  const created = [activeTabId];

  for (const [index, group] of groups.entries()) {
    const tabs = await Promise.all(
      group.urls.map((url) => chrome.tabs.create({ windowId: win.id, url, active: false }))
    );
    const tabIds = (index === 0 ? [activeTabId] : []).concat(tabs.map((tab) => tab.id));
    created.push(...tabs.map((tab) => tab.id));
    if (hasTabGroups) {
      const groupId = await chrome.tabs.group({ tabIds, createProperties: { windowId: win.id } });
      await chrome.tabGroups.update(groupId, { title: group.title, color: group.color });
    }
  }

  await Promise.allSettled(created.filter((id) => id !== activeTabId).map((id) => chrome.tabs.discard(id)));
  return { restored: groups.length, tabs: created.length, skipped };
}

async function removeSaved({ name }) {
  const entry = (await getSaved())[name];
  if (!entry) return { error: `No saved set named "${name}"` };
  await writeSaved(name);
  return { ok: true, entry };
}

async function restoreSaved({ name, entry }) {
  await writeSaved(name, entry);
  return { ok: true };
}

async function listSaved() {
  const [sync, local] = await Promise.all([getSyncSaved(), getLocalSaved()]);
  return Object.entries({ ...sync, ...local }).map(([name, snapshot]) => ({
    name,
    savedAt: snapshot.savedAt,
    auto: !!snapshot.auto,
    storage: name in local ? "device" : "Chrome Sync",
    groups: snapshot.groups.length,
    tabs: snapshot.groups.reduce((count, group) => count + group.urls.length, 0),
    titles: snapshot.groups.map((group) => `${group.title || "Untitled"} (${group.urls.length})`),
  }));
}
