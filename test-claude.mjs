// Claude Code grouping, hints, undo, and last-used labels. Run with: npm test
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";
import { bareName } from "./grouping.js";
import { ageLabel, applyAgeLabel, hasAge, lastFocus, sortByFocus, stripAge } from "./recency.js";
import { recordFirstFocus, syncRecency } from "./recency-sync.js";
import { claudeRequest, safeTitle, safeUrl, toAssignment } from "./claude-provider.js";
import {
  buildPrompt, claudeArgs, decodeMessage, encodeMessage, MAX_HINTS, MAX_TABS,
  parseClassifyRequest, parseClaudeOutput, responseSchema,
} from "./native-host/protocol.mjs";
import { customConfigDir, extensionId, findOnPath, install, uninstall, wrapperScript } from "./native-host/install.mjs";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const scratch = mkdtempSync(join(tmpdir(), "group-tabs-test-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

// ---------------------------------------------------------------------------------------------
// A small Chrome: tabs keep a real order, groups disappear with their last tab, scripts run
// from their source text like chrome.scripting does (so they cannot lean on module scope).
// ---------------------------------------------------------------------------------------------
const NONE = -1;
const event = () => {
  const listeners = [];
  return { addListener: (fn) => listeners.push(fn), emit: (...args) => Promise.all(listeners.map((fn) => fn(...args))) };
};
let state;
function reset() {
  state = { tabs: [], groups: new Map(), nextGroup: 100, focusedWindow: 1, siteAccess: true, scripts: [], titles: [], reloads: [], awake: 0, alarms: new Map(), native: null, requests: [] };
  areas.local.clear();
  areas.session.clear();
  areas.sync.clear();
}
const addTab = (id, props = {}) => {
  const tab = { id, windowId: 1, url: `https://site${id}.example/`, title: `Tab ${id}`, pinned: false, active: false, incognito: false, groupId: NONE, lastAccessed: 0, ...props };
  state.tabs.push(tab);
  return tab;
};
const addGroup = (id, title, tabIds, props = {}) => {
  const windowId = state.tabs.find((t) => t.id === tabIds[0]).windowId;
  state.groups.set(id, { id, windowId, title, color: "blue", collapsed: false, ...props });
  for (const tab of state.tabs) if (tabIds.includes(tab.id)) tab.groupId = id;
};
const inWindow = (windowId) => state.tabs.filter((t) => t.windowId === windowId);
const view = (tab) => ({ ...tab, dom: undefined, index: inWindow(tab.windowId).indexOf(tab) });
const byId = (id) => {
  const tab = state.tabs.find((t) => t.id === id);
  if (!tab) throw new Error(`No tab with id: ${id}`);
  return tab;
};
const isAsleep = (tab) => tab.discarded || tab.status === "unloaded";
const dropEmptyGroups = () => {
  for (const id of state.groups.keys()) if (!state.tabs.some((t) => t.groupId === id)) state.groups.delete(id);
};
// Chrome groups or ungroups both halves of a split view, and ends the split when one half moves away
const halves = (tab) => ((tab.splitViewId ?? -1) === -1 ? [tab] : state.tabs.filter((t) => t.splitViewId === tab.splitViewId));
// A moved tab joins the group it lands in, and leaves its own unless it lands next to a member
const settleGroup = (tab) => {
  const all = inWindow(tab.windowId);
  const at = all.indexOf(tab);
  const [left, right] = [all[at - 1]?.groupId ?? NONE, all[at + 1]?.groupId ?? NONE];
  if (left === right) tab.groupId = left;
  else if (tab.groupId !== left && tab.groupId !== right) tab.groupId = NONE;
};
const place = (tab, windowId, index) => {
  state.tabs.splice(state.tabs.indexOf(tab), 1);
  tab.windowId = windowId;
  const next = inWindow(windowId)[index];
  state.tabs.splice(next ? state.tabs.indexOf(next) : state.tabs.length, 0, tab);
};
const layout = (windowId = 1) =>
  inWindow(windowId).map((t) => (t.groupId === NONE ? `${t.id}` : `${t.id}:${state.groups.get(t.groupId).title}`)).join(" ");

const areas = {};
const storageChanged = event();
for (const name of ["local", "session", "sync"]) {
  const data = new Map();
  areas[name] = {
    setAccessLevel: async ({ accessLevel }) => { areas[name].accessLevel = accessLevel; },
    clear: () => data.clear(),
    get: async (keys) => {
      const defaults = typeof keys === "object" && !Array.isArray(keys) ? keys : {};
      const list = typeof keys === "string" ? [keys] : Array.isArray(keys) ? keys : Object.keys(keys);
      return structuredClone({ ...defaults, ...Object.fromEntries(list.filter((k) => data.has(k)).map((k) => [k, data.get(k)])) });
    },
    set: async (values) => {
      const changes = {};
      for (const [key, newValue] of Object.entries(structuredClone(values))) {
        changes[key] = { oldValue: data.get(key), newValue };
        data.set(key, newValue);
      }
      await storageChanged.emit(changes, name);
    },
    remove: async (key) => data.delete(key),
  };
}

class FakeObserver {
  constructor(callback) { this.callback = callback; }
  observe() { this.on = true; }
  disconnect() { this.on = false; }
}
function fakePage(title) {
  const attributes = {};
  return {
    title,
    head: {},
    documentElement: { getAttribute: (k) => attributes[k] ?? null, setAttribute: (k, v) => { attributes[k] = v; }, removeAttribute: (k) => { delete attributes[k]; } },
    world: {}, // what globalThis is to injected scripts
  };
}
function inject(page, func, args) {
  const run = new Function("globalThis", "document", "MutationObserver", "location", `return (${func}).apply(null, arguments[4])`);
  return run(page.world, page, FakeObserver, { origin: page.origin }, args ?? []);
}

const events = Object.fromEntries(
  ["onConnect", "onInstalled", "onMessage", "onCommand", "onFocusChanged", "onStateChanged", "onUpdated", "onActivated", "onReplaced", "onCreated", "onGroupUpdated", "onRemoved", "onAlarm", "onPermission"].map((name) => [name, event()])
);
globalThis.chrome = {
  runtime: {
    onConnect: events.onConnect, onInstalled: events.onInstalled, onMessage: events.onMessage,
    getPlatformInfo: async () => ({}),
    getURL: (path) => `chrome-extension://self/${path}`,
    connectNative(host) {
      const port = { onMessage: event(), onDisconnect: event(), disconnect() {} };
      port.postMessage = async (request) => {
        state.requests.push({ host, ...request });
        const reply = await state.native(request);
        if (reply.disconnect !== undefined) {
          chrome.runtime.lastError = { message: reply.disconnect };
          await port.onDisconnect.emit();
          delete chrome.runtime.lastError;
        } else port.onMessage.emit(reply);
      };
      return port;
    },
  },
  commands: { onCommand: events.onCommand },
  idle: { setDetectionInterval() {}, onStateChanged: events.onStateChanged },
  windows: {
    WINDOW_ID_NONE: -1,
    onFocusChanged: events.onFocusChanged,
    getLastFocused: async () => ({ id: state.focusedWindow, focused: true }),
    get: async (id) => ({ id, focused: id === state.focusedWindow }),
  },
  tabs: {
    onUpdated: events.onUpdated, onActivated: events.onActivated, onReplaced: events.onReplaced,
    get: async (id) => view(byId(id)),
    query: async ({ windowType, lastFocusedWindow, ...filter }) =>
      state.tabs.filter((t) => (!lastFocusedWindow || t.windowId === state.focusedWindow) && Object.entries(filter).every(([k, v]) => t[k] === v)).map(view),
    async group({ tabIds, groupId, createProperties }) {
      const tabs = [...new Set([tabIds].flat().map(byId).flatMap(halves))];
      if (groupId !== undefined && !state.groups.has(groupId)) throw new Error(`No group with id: ${groupId}`);
      const id = groupId ?? state.nextGroup++;
      const windowId = groupId === undefined ? createProperties?.windowId ?? state.focusedWindow : state.groups.get(id).windowId;
      if (groupId === undefined) state.groups.set(id, { id, windowId, title: "", color: "grey", collapsed: false });
      for (const tab of tabs) {
        if (tab.groupId === id) continue;
        const last = inWindow(windowId).findLastIndex((t) => t.groupId === id);
        if (last >= 0) place(tab, windowId, inWindow(windowId).indexOf(tab) < last ? last : last + 1);
        else if (tab.windowId !== windowId) place(tab, windowId, inWindow(windowId).length);
        tab.groupId = id;
      }
      dropEmptyGroups();
      return id;
    },
    async ungroup(tabIds) {
      for (const tab of new Set([tabIds].flat().map(byId).flatMap(halves))) {
        if (tab.groupId === NONE) continue;
        const all = inWindow(tab.windowId);
        const first = all.findIndex((t) => t.groupId === tab.groupId);
        const last = all.findLastIndex((t) => t.groupId === tab.groupId);
        const middle = first + Math.floor((last - first + 1) / 2);
        place(tab, tab.windowId, all.indexOf(tab) < middle ? first : last); // to the nearer edge
        tab.groupId = NONE;
      }
      dropEmptyGroups();
    },
    async reload(id) {
      const tab = byId(id);
      state.reloads.push(id);
      state.awake = Math.max(state.awake, state.tabs.filter((t) => t.status === "loading").length + 1);
      Object.assign(tab, { discarded: false, status: "loading", dom: undefined });
      setTimeout(async () => {
        await state.onLoad?.(tab);
        Object.assign(tab, { status: "complete", title: tab.unreachable ? tab.errorTitle ?? new URL(tab.url).hostname : tab.pageTitle ?? stripAge(tab.title) });
        events.onUpdated.emit(id, { status: "complete" }, view(tab));
      }, 5);
    },
    async discard(id) {
      const tab = byId(id);
      if (state.noDiscard) throw new Error("Cannot discard tab");
      if (!tab.active) Object.assign(tab, { discarded: true, status: "unloaded", dom: undefined });
    },
    async move(ids, { windowId, index }) {
      [ids].flat().forEach((id, i) => {
        const tab = byId(id);
        if (tab.windowId === (windowId ?? tab.windowId) && inWindow(tab.windowId).indexOf(tab) === index + i) return;
        for (const half of halves(tab)) half.splitViewId = -1;
        place(tab, windowId ?? tab.windowId, index + i);
        settleGroup(tab);
      });
      dropEmptyGroups();
    },
  },
  tabGroups: {
    TAB_GROUP_ID_NONE: NONE,
    onCreated: events.onCreated, onUpdated: events.onGroupUpdated, onRemoved: events.onRemoved,
    query: async ({ windowId } = {}) => [...state.groups.values()].filter((g) => windowId === undefined || g.windowId === windowId).map((g) => ({ ...g })),
    update: async (id, props) => Object.assign(state.groups.get(id), props),
  },
  scripting: {
    async executeScript({ target, func, args }) {
      const tab = byId(target.tabId);
      if (tab.broken || tab.unreachable || isAsleep(tab)) throw new Error("Cannot access contents of the page");
      tab.dom ??= fakePage(tab.title);
      tab.dom.origin = new URL(tab.url).origin;
      const result = inject(tab.dom, func, args);
      tab.title = tab.dom.title;
      state.scripts.push(tab.id);
      state.titles.push([tab.dom.origin, tab.title]);
      await state.onScript?.(tab);
      return [{ result }];
    },
  },
  permissions: { contains: async () => state.siteAccess, onAdded: events.onPermission },
  storage: { ...areas, onChanged: storageChanged },
  alarms: {
    onAlarm: events.onAlarm,
    get: async (name) => state.alarms.get(name),
    create: async (name, info) => state.alarms.set(name, info),
    clear: async (name) => state.alarms.delete(name),
  },
};
reset();
await import("./background.js");
beforeEach(reset);

const ownPage = { url: "chrome-extension://self/popup.html" };
const request = (message) => new Promise((resolve) => events.onMessage.emit(message, ownPage, resolve));
function popup(sender = ownPage) {
  const port = { name: "group", sender, onMessage: event(), onDisconnect: event(), sent: [] };
  port.done = new Promise((resolve) => {
    port.postMessage = (message) => {
      if (port.closed) throw new Error("Attempting to use a disconnected port object");
      port.sent.push(message);
      if (message.done) resolve(message);
    };
  });
  events.onConnect.emit(port);
  return port;
}
const runAI = (hints = "") => {
  const port = popup();
  port.onMessage.emit({ mode: "ai", allWindows: true, hints });
  return port.done;
};
const useClaude = (settings = {}) => areas.sync.set({ aiProvider: "claude", ...settings });
const answers = (...groups) => async () => ({ ok: true, groups: groups.map(([emoji, name, tabs]) => ({ emoji, name, tabs })) });
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

// --- Protocol ---------------------------------------------------------------------------------
test("messages survive framing, including partial reads and multi-byte text", () => {
  const bytes = encodeMessage({ title: "São Paulo ✈️" });
  assert.equal(bytes.readUInt32LE(0), bytes.length - 4);
  assert.deepEqual(decodeMessage(bytes), { title: "São Paulo ✈️" });
  assert.equal(decodeMessage(bytes.subarray(0, 3)), undefined);
  assert.equal(decodeMessage(bytes.subarray(0, bytes.length - 1)), undefined);
  assert.throws(() => decodeMessage(Buffer.from([255, 255, 255, 127])), /too large/);
});

test("requests are validated and cut to size", () => {
  const valid = { model: "sonnet", tabs: [{ n: 1, title: "x".repeat(900), url: "a.example\n\nb", extra: 1 }], hints: "h".repeat(9000) };
  const parsed = parseClassifyRequest(valid);
  assert.equal(parsed.tabs[0].title.length, 200);
  assert.equal(parsed.tabs[0].url, "a.example b");
  assert.deepEqual(Object.keys(parsed.tabs[0]), ["n", "title", "url"]);
  assert.equal(parsed.hints.length, MAX_HINTS);
  for (const model of ["--dangerously-skip-permissions", "a b", "", undefined, "x;rm"]) {
    assert.throws(() => parseClassifyRequest({ ...valid, model }), /model/, `rejects ${model}`);
  }
  assert.throws(() => parseClassifyRequest({ ...valid, tabs: [] }), /No tabs/);
  assert.throws(() => parseClassifyRequest({ ...valid, tabs: [{ n: "1" }] }), /Invalid tab/);
  assert.throws(() => parseClassifyRequest({ ...valid, tabs: Array(MAX_TABS + 1).fill({ n: 1 }) }), /Too many/);
});

test("the prompt puts hints first and keeps each tab on one line", () => {
  const base = { hints: "Split by client", categories: [], existingGroups: ["Taxes"], tabs: [{ n: 1, title: 'a "b"', url: "c.example" }] };
  const prompt = buildPrompt(base);
  assert.ok(prompt.indexOf("Split by client") < prompt.indexOf("Guidelines"));
  assert.match(prompt, /exist now: Taxes/);
  assert.ok(prompt.endsWith('{"n":1,"title":"a \\"b\\"","url":"c.example"}'));
  assert.doesNotMatch(buildPrompt({ ...base, hints: "" }), /<hints>/);
  assert.match(buildPrompt({ ...base, categories: ["Work", "Fun"] }), /only these group names: Work, Fun/);
});

test("custom categories become an enum in the schema", () => {
  assert.deepEqual(responseSchema(["Work"]).properties.groups.items.properties.name.enum, ["Work"]);
  assert.ok(responseSchema([]).properties.groups.items.properties.emoji);
});

test("claude runs without tools, MCP servers or settings, and the prompt is not in its arguments", () => {
  const args = claudeArgs({ model: "haiku", categories: [] });
  assert.equal(args[args.indexOf("--tools") + 1], "");
  assert.equal(args[args.indexOf("--setting-sources") + 1], "");
  assert.ok(args.includes("--strict-mcp-config") && args.includes("--no-session-persistence"));
});

test("claude output is checked before use", () => {
  const wrap = (structured_output) => JSON.stringify({ structured_output });
  assert.deepEqual(parseClaudeOutput(wrap({ groups: [{ name: " A ", emoji: "🅰️", tabs: [1, "2", 3] }, { name: "", tabs: [4] }, { name: "B" }] })), [
    { name: "A", emoji: "🅰️", tabs: [1, 3] },
  ]);
  assert.throws(() => parseClaudeOutput("oops"), /not JSON/);
  assert.throws(() => parseClaudeOutput(wrap({})), /no groups/);
  assert.throws(() => parseClaudeOutput(JSON.stringify({ is_error: true, result: "Not logged in" })), /Not logged in/);
});

// --- Host process, with a stand-in for claude ---------------------------------------------------
const fakeClaude = join(scratch, "claude");
writeFileSync(fakeClaude, `#!${process.execPath}
const fs = require("node:fs");
const mode = process.env.FAKE_MODE;
if (process.argv[2] === "--version") { console.log("9.9.9 (Fake)"); process.exit(0); }
if (mode === "hang") { fs.writeFileSync(process.env.FAKE_LOG, String(process.pid)); setInterval(() => {}, 1000); }
else if (mode === "crash") { console.error("boom"); process.exit(3); }
else if (mode === "signedout") { console.log(JSON.stringify({ is_error: true, result: "Not logged in" })); process.exit(1); }
else {
  const input = fs.readFileSync(0, "utf8");
  fs.writeFileSync(process.env.FAKE_LOG, JSON.stringify({ args: process.argv.slice(2), input, cwd: process.cwd() }));
  console.log(JSON.stringify({ structured_output: { groups: [{ name: "Dev", emoji: "💻", tabs: [1] }] } }));
}
`);
chmodSync(fakeClaude, 0o755);

function startHost(env = {}) {
  const log = join(scratch, `log-${Math.random()}`);
  const child = spawn(process.execPath, ["native-host/host.mjs"], {
    cwd: import.meta.dirname,
    env: { ...process.env, GROUP_TABS_CLAUDE: fakeClaude, FAKE_LOG: log, ...env },
    stdio: ["pipe", "pipe", "inherit"],
  });
  const chunks = [];
  child.stdout.on("data", (chunk) => chunks.push(chunk));
  const closed = new Promise((resolve) => child.on("close", () => resolve(chunks.length ? decodeMessage(Buffer.concat(chunks)) : undefined)));
  return { child, closed, log };
}
const askHost = (message, env) => {
  const host = startHost(env);
  host.child.stdin.write(Buffer.isBuffer(message) ? message : encodeMessage(message));
  return host.closed.then((response) => ({ response, log: host.log }));
};
const classify = { type: "classify", model: "haiku", hints: "$(touch pwned) `id`", tabs: [{ n: 1, title: "T", url: "u.example" }] };

test("host answers ping and classify, and gives claude the prompt on stdin", async () => {
  assert.deepEqual((await askHost({ type: "ping" })).response, { ok: true, version: "9.9.9 (Fake)" });
  const { response, log } = await askHost(classify);
  assert.deepEqual(response, { ok: true, groups: [{ name: "Dev", emoji: "💻", tabs: [1] }] });
  const seen = JSON.parse(readFileSync(log, "utf8"));
  assert.match(seen.input, /\$\(touch pwned\) `id`/, "hints arrive verbatim, no shell involved");
  assert.ok(!seen.args.join(" ").includes("pwned"));
  assert.notEqual(seen.cwd, import.meta.dirname);
});

test("host explains every failure", async () => {
  const error = async (message, env) => (await askHost(message, env)).response.error;
  assert.match(await error({ type: "nope" }), /Unknown request/);
  assert.match(await error(Buffer.from([255, 255, 255, 127])), /too large/);
  assert.match(await error({ ...classify, model: "--evil" }), /Invalid Claude model/);
  assert.match(await error(classify, { FAKE_MODE: "crash" }), /code 3: boom/);
  assert.match(await error(classify, { FAKE_MODE: "signedout" }), /Not logged in/);
  assert.match(await error(classify, { GROUP_TABS_CLAUDE: "/nowhere/claude" }), /was not found/);
  assert.match(await error(classify, { FAKE_MODE: "hang", GROUP_TABS_TIMEOUT_MS: "300" }), /did not answer/);
});

test("host kills claude when the extension disconnects", async () => {
  const { child, closed, log } = startHost({ FAKE_MODE: "hang" });
  child.stdin.write(encodeMessage(classify));
  while (!existsSync(log) || !readFileSync(log, "utf8")) await settle();
  child.stdin.end();
  assert.equal(await closed, undefined);
  const pid = Number(readFileSync(log, "utf8"));
  await settle();
  assert.throws(() => process.kill(pid, 0), "claude is gone");
});

// --- Installer --------------------------------------------------------------------------------
test("installer registers every browser found, and uninstall cleans up", () => {
  const home = join(scratch, "home");
  const bin = join(scratch, "it's bin");
  for (const dir of [bin, join(home, ".config/google-chrome"), join(home, ".config/chromium")]) mkdirSync(dir, { recursive: true });
  for (const name of ["node", "claude"]) writeFileSync(join(bin, name), "", { mode: 0o755 });
  const options = { home, platform: "linux", path: bin, wrapperDir: scratch, log() {} };
  install(options);
  const files = ["google-chrome", "chromium"].map((b) => join(home, ".config", b, "NativeMessagingHosts/com.stratus.group_tabs.json"));
  const { key } = JSON.parse(readFileSync("manifest.json", "utf8"));
  for (const file of files) {
    const manifest = JSON.parse(readFileSync(file, "utf8"));
    assert.deepEqual(manifest.allowed_origins, [`chrome-extension://${extensionId(key)}/`]);
    assert.equal(manifest.path, join(scratch, "run-host.sh"));
  }
  assert.match(readFileSync(join(scratch, "run-host.sh"), "utf8"), /it'\\''s bin\/claude'/, "quotes are escaped");
  uninstall(options);
  assert.ok(![...files, join(scratch, "run-host.sh")].some(existsSync));
  assert.throws(() => install({ ...options, path: "" }), /node is not/);
  assert.throws(() => install({ ...options, platform: "win32" }), /Unsupported platform/);
  assert.throws(() => install({ ...options, home: join(scratch, "nobody") }), /No supported/);
  assert.equal(findOnPath("claude", "relative:/nowhere"), null);
  const dependency = join(scratch, "node_modules/.bin");
  mkdirSync(dependency, { recursive: true });
  writeFileSync(join(dependency, "claude"), "", { mode: 0o755 });
  assert.equal(findOnPath("claude", `${dependency}:${bin}`), join(bin, "claude"), "npm run puts dependencies first");
});

test("installer finds the sign-in, also when a shell alias names the default config folder", () => {
  const home = join(scratch, "home2");
  const bin = join(scratch, "bin2");
  for (const dir of [bin, join(home, ".config/chromium")]) mkdirSync(dir, { recursive: true });
  symlinkSync(process.execPath, join(bin, "node"));
  const run = (script, configDir) => {
    writeFileSync(join(bin, "claude"), script, { mode: 0o755 });
    const lines = [];
    install({ home, platform: "linux", path: bin, configDir, wrapperDir: scratch, log: (line) => lines.push(line) });
    const wrapper = readFileSync(join(scratch, "run-host.sh"), "utf8");
    return [wrapper.match(/CLAUDE_CONFIG_DIR='(.*)'/)?.[1], /not seem to be signed in/.test(lines.join())];
  };
  const wrapperFor = (unset, named, configDir) => {
    const status = (method) => `echo '${JSON.stringify({ loggedIn: Boolean(method), authMethod: method || "none" })}'`;
    return run(`#!/bin/sh\nif [ -n "$CLAUDE_CONFIG_DIR" ]; then ${status(named)}; else ${status(unset)}; fi\n`, configDir);
  };
  const named = join(home, ".claude");
  assert.deepEqual(wrapperFor("claude.ai", "claude.ai"), [undefined, false]);
  assert.deepEqual(wrapperFor("api_key", "claude.ai"), [named, false], "a claude.ai sign-in comes first");
  assert.deepEqual(wrapperFor("", "api_key"), [named, false]);
  assert.deepEqual(wrapperFor("api_key", ""), [undefined, false]);
  assert.deepEqual(wrapperFor("", ""), [undefined, true]);
  assert.deepEqual(wrapperFor("claude.ai", "", "/h/.claude-work"), ["/h/.claude-work", false]);
  // claude from npm is a node script; project settings must not change the answer
  const script = `#!/usr/bin/env node
    const neutral = process.cwd() !== ${JSON.stringify(process.cwd())};
    console.log(JSON.stringify({ loggedIn: neutral && Boolean(process.env.CLAUDE_CONFIG_DIR), authMethod: "claude.ai" }));`;
  assert.deepEqual(run(script), [named, false]);
  assert.deepEqual(run("#!/bin/sh\nexit 1\n"), [undefined, false], "a version without auth status is not signed out");
});

test("only a non-default Claude config folder is passed on", () => {
  assert.equal(customConfigDir("/h/.claude/", "/h"), undefined);
  assert.equal(customConfigDir(undefined, "/h"), undefined);
  assert.equal(customConfigDir("/h/.claude-work", "/h"), "/h/.claude-work");
  const paths = { node: "/n/node", claude: "/c/claude", host: "/x/host.mjs" };
  assert.match(wrapperScript({ ...paths, configDir: "/h/.claude-work" }), /CLAUDE_CONFIG_DIR='\/h\/.claude-work'/);
  assert.doesNotMatch(wrapperScript(paths), /CLAUDE_CONFIG_DIR/);
});

// --- Request building ---------------------------------------------------------------------------
test("URLs lose everything that could be a secret", () => {
  assert.equal(safeUrl("https://user:pw@a.example/docs/guide?token=1#frag"), "a.example/docs/guide");
  assert.equal(safeUrl("https://a.example/"), "a.example");
  assert.equal(safeUrl("https://a.example/reset/9f8e7d6c5b4a39281706/ok"), "a.example/reset/…/ok");
  assert.equal(safeUrl("https://a.example/x/123e4567-e89b-12d3-a456-426614174000"), "a.example/x/…");
  assert.equal(safeUrl("https://a.example/reset/aZ3kP9_xQ-7Lm2Rt"), "a.example/reset/…", "short pieces between separators");
  assert.equal(safeUrl("https://a.example/j/98765432101"), "a.example/j/…");
  let missed = 0;
  for (let i = 0; i < 2000; i++) if (!safeUrl(`https://a.example/${randomBytes(16).toString("base64url")}`).endsWith("…")) missed++;
  assert.ok(missed < 10, `${missed} of 2000 random tokens were not recognized`);
  assert.equal(safeUrl("https://a.example/how-to-install-node-22-on-macos"), "a.example/how-to-install-node-22-on-macos");
});

test("URLs in titles lose their secrets, other titles stay as they are", () => {
  const url = "https://www.files.example/export%20all.json?token=SECRET#x";
  for (const title of [url, "files.example/export all.json?token=SECRET#x", "4hr - www.files.example/export%20all.json?token=SECRET#x"]) {
    assert.equal(safeTitle(title, url), "", "a page without a title is titled with its URL");
  }
  const cases = {
    "https://user:pw@files.example/a?token=SECRET": "files.example/a",
    "Redirecting to login.example/cb?code=SECRET now": "Redirecting to login.example/cb now",
    "localhost:3000/cb?code=SECRET": "localhost:3000/cb",
    "10.0.0.1:8080/x?token=SECRET": "10.0.0.1:8080/x",
    "http://intranet?token=SECRET": "intranet",
    "a.example/reset/aZ3kP9_xQ-7Lm2Rt": "a.example/reset/…",
    "files.example/My Report aZ3kP9_xQ-7Lm2Rt?q=a b&token=SECRET": "files.example/My Report …",
    "intranet/cb?code=SECRET and more": "intranet/cb",
    "пример.рф/find noir?q=x y&sid=SECRET": "пример.рф/find noir",
    "пример.рф?sid=SECRET": "пример.рф",
    "\u202aא.example/a b?token=SECRET\u202c": "א.example/a b",
    "user:pw@files.example/a": "files.example/a",
    "Mail user:pw@files.example/a": "Mail files.example/a",
    "Mail user:pw@files.example": "Mail files.example",
    "GET /oauth/callback?code=SECRET": "GET /oauth/callback",
    "Go to https%3A%2F%2Fa.example%3Ftoken%3DSECRET": "Go to ",
  };
  for (const [title, expected] of Object.entries(cases)) assert.equal(safeTitle(title, "https://b.example/"), expected);
  for (const title of ["What is Node.js? A guide", "Issue #42 · acme/web", "Is CI/CD worth it? #devops", "Node.js/Express tutorial", "São Paulo - Wikipédia", "CI/CD with PostgreSQL 16", "Q&A: what is a=b?", "R&D = fun", "Re: anna@b.example", "Lunch 10:30 @cafe"]) {
    assert.equal(safeTitle(title, "https://b.example/"), title);
  }
});

test("long and oddly encoded URLs as titles do not leak, and stay small", () => {
  const long = `https://www.files.example/My%20Report?scope=openid%20profile&token=SECRET${"x".repeat(1200)}`;
  const shown = long.replace("https://www.", "").replaceAll("%20", " ");
  assert.equal(safeTitle(shown, long), "");
  assert.equal(safeTitle(shown, "https://moved.example/"), "files.example/My Report");
  assert.equal(safeTitle("shop.example/caf%E9 noir?a=b c&sid=SECRET", "https://shop.example/caf%E9%20noir?a=b%20c&sid=SECRET"), "");
  assert.equal(safeUrl(`https://a.example/${"word-".repeat(100_000)}`).length, 200);
});

test("tabs are numbered, labels stripped, and answers mapped back safely", () => {
  const tabs = [{ id: 71, title: "4hr - Inbox", url: "https://m.example/", groupId: 5 }, { id: 72, title: "https://b.example/?token=SECRET", url: "https://b.example/", groupId: NONE }];
  const built = claudeRequest(tabs, { model: "haiku", hints: "", groupTitles: new Map([[5, "Mail"]]) });
  assert.deepEqual(built.tabs[0], { n: 1, title: "Inbox", url: "m.example", group: "Mail" });
  assert.equal(built.tabs[1].title, "b.example/");
  assert.deepEqual(built.existingGroups, ["Mail"]);
  const assignment = toAssignment([{ emoji: "📬", name: "Mail", tabs: [1, 9] }, { emoji: "", name: "constructor", tabs: [1, 2] }], tabs);
  assert.deepEqual(Object.entries(assignment), [["📬 Mail", [71]], ["constructor", [72]]]);
});

test("group names match regardless of emoji and case", () => {
  assert.equal(bareName("💻 Auth Migration"), bareName("auth migration"));
  assert.equal(bareName("🎧"), "🎧");
  assert.notEqual(bareName("Work"), bareName("Works"));
});

// --- Grouping all windows -------------------------------------------------------------------------
test("Claude sorts all windows, hand-made groups included, and undo restores them", async () => {
  await useClaude({ aiHints: "Standing hint" });
  addTab(1, { pinned: true });
  addTab(2); addTab(3); addTab(4); addTab(5);
  addTab(6, { windowId: 2 }); addTab(7, { windowId: 2 }); addTab(8, { windowId: 2, incognito: true });
  addGroup(50, "auth migration", [2, 3], { color: "red", collapsed: true });
  addGroup(51, "Misc", [4, 5]);
  const before = [layout(1), layout(2)];
  // numbers follow the tabs that are sent: 2 3 4 5 6 7
  state.native = answers(["🔐", "Auth Migration", [1, 3, 5]], ["✈️", "Lisbon Trip", [2, 4, 6]]);

  const result = await runAI("One-off hint");
  assert.equal(result.error, undefined);
  assert.deepEqual([result.grouped, result.groups, result.skipped, result.canUndo], [4, 2, 2, true]);
  assert.equal(state.requests[0].hints, "Standing hint\nOne-off hint");
  assert.deepEqual(state.requests[0].categories, []);
  assert.deepEqual(state.requests[0].tabs.map((t) => t.n), [1, 2, 3, 4, 5, 6]);
  const auth = state.groups.get(50);
  assert.deepEqual([auth.title, auth.color, auth.collapsed], ["🔐 Auth Migration", "red", true], "matched group keeps its look");
  assert.deepEqual(state.tabs.filter((t) => t.groupId === 50).map((t) => t.id), [2, 4]);
  assert.equal(layout(2), "6 7 8", "single tabs per window stay loose, and no tab changes window");
  assert.ok(byId(1).groupId === NONE && byId(8).groupId === NONE);

  assert.equal((await request({ action: "aiStatus" })).canUndoAI, true);
  const undone = await request({ action: "undoAI" });
  assert.equal(undone.restored, 6);
  assert.deepEqual([layout(1), layout(2)], before);
  const restored = [...state.groups.values()].find((g) => g.title === "auth migration");
  assert.deepEqual([restored.color, restored.collapsed], ["red", true]);
  assert.match((await request({ action: "undoAI" })).error, /Nothing to undo/);
});

test("tabs that changed while Claude was thinking are left alone", async () => {
  await useClaude();
  for (const id of [1, 2, 3, 4, 5]) addTab(id);
  state.native = async () => {
    state.tabs.splice(state.tabs.indexOf(byId(1)), 1); // closed
    byId(2).url = "https://elsewhere.example/"; // navigated
    byId(3).pinned = true;
    return { ok: true, groups: [{ emoji: "", name: "All", tabs: [1, 2, 3, 4, 5] }] };
  };
  assert.equal((await runAI()).grouped, 2);
  assert.deepEqual(state.tabs.filter((t) => t.groupId !== NONE).map((t) => t.id), [4, 5]);
});

test("a tab left alone in its category leaves the group it was in", async () => {
  await useClaude();
  for (const id of [1, 2, 3]) addTab(id);
  addGroup(50, "Old", [1, 2, 3]);
  state.native = answers(["🗂️", "Old", [1, 2]], ["🐈", "Stray", [3]]);
  await runAI();
  assert.equal(layout(), "1:🗂️ Old 2:🗂️ Old 3");
});

test("customized categories restrict Claude", async () => {
  await useClaude({ categories: ["Work", "Fun"], claudeModel: "opus" });
  addTab(1); addTab(2);
  state.native = answers(["", "Work", [1, 2]]);
  await runAI();
  assert.deepEqual(state.requests[0].categories, ["Work", "Fun"]);
  assert.equal(state.requests[0].model, "opus");
});

test("closing the popup does not stop the run, and a second run is refused meanwhile", async () => {
  await useClaude();
  addTab(1); addTab(2);
  let release;
  state.native = () => new Promise((resolve) => { release = () => resolve({ ok: true, groups: [{ emoji: "", name: "Pair", tabs: [1, 2] }] }); });
  const port = popup();
  port.onMessage.emit({ mode: "ai", allWindows: true });
  while (!release) await settle();
  port.closed = true;
  await port.onDisconnect.emit();
  assert.match((await runAI()).error, /already running/);
  assert.match((await request({ action: "undoAI" })).error, /Wait for AI/);
  release();
  await settle();
  assert.match(layout(), /^1:.*Pair 2:.*Pair$/);
});

test("connector problems change nothing and say what to do", async () => {
  await useClaude();
  addTab(1); addTab(2);
  state.native = async () => ({ disconnect: "Specified native messaging host not found." });
  assert.match((await runAI()).error, /not installed.*install-host/);
  state.native = async () => ({ disconnect: "Native host has exited." });
  assert.match((await runAI()).error, /stopped: Native host has exited/);
  state.native = async () => ({ ok: false, error: "Claude: Not logged in" });
  assert.match((await runAI()).error, /Not logged in/);
  assert.equal(layout(), "1 2");
  assert.equal((await request({ action: "aiStatus" })).canUndoAI, false);
});

test("the connection test classifies for real, and auto mode never picks Claude", async () => {
  state.native = answers(["💻", "Dev", [1]], ["📺", "Videos", [2]]);
  const result = await request({ action: "testAIProvider", provider: "claude", config: { claudeModel: "haiku" } });
  assert.deepEqual([result.ok, state.requests[0].tabs.length], [true, 2]);
  assert.equal((await request({ action: "aiStatus" })).activeProvider, "none");
});

test("idle runs with Claude never touch hand-made groups", async () => {
  await useClaude();
  await areas.local.set({ idleMode: "ai" });
  addTab(1); addTab(2); addTab(3); addTab(4);
  addGroup(50, "Mine", [1, 2]);
  state.native = answers(["", "Loose", [1, 2]]);
  await events.onStateChanged.emit("idle");
  assert.equal(state.requests[0].tabs.length, 2);
  assert.match(layout(), /^1:Mine 2:Mine 3:.*Loose 4:.*Loose$/);
});

test("only the extension's own pages can send commands, and web pages cannot read stored keys", async () => {
  addTab(1); addTab(2);
  const page = { url: "https://evil.example/", tab: { id: 1 } };
  let answered = false;
  await events.onMessage.emit({ action: "runIdleOrganize" }, page, () => { answered = true; });
  const port = popup(page);
  await port.onMessage.emit({ mode: "domain" });
  await settle();
  assert.deepEqual([answered, port.sent], [false, []]);
  assert.deepEqual([areas.sync.accessLevel, areas.local.accessLevel], ["TRUSTED_CONTEXTS", "TRUSTED_CONTEXTS"]);
});

test("tabs stay in their window when another one gets focus during the run", async () => {
  await areas.sync.set({ aiProvider: "openai", openaiApiKey: "k" });
  addTab(1); addTab(2); addTab(3, { windowId: 2 });
  const original = globalThis.fetch;
  globalThis.fetch = async () => {
    state.focusedWindow = 2;
    return { ok: true, json: async () => ({ choices: [{ message: { content: '{"tabs":[{"id":1,"category":"Work"},{"id":2,"category":"Work"}]}' } }] }) };
  };
  try {
    await runAI();
  } finally {
    globalThis.fetch = original;
  }
  assert.deepEqual([layout(1), layout(2)], ["1:💼 Work 2:💼 Work", "3"]);
});

test("an idle Claude run respects what the user did meanwhile, and joins groups by name", async () => {
  await useClaude();
  await areas.local.set({ idleMode: "ai" });
  for (const id of [1, 2, 3, 4]) addTab(id);
  addGroup(50, "Auth Migration", [1]);
  await areas.session.set({ aiUndo: { windows: {}, groups: [] } });
  state.native = async (sent) => {
    assert.deepEqual(sent.existingGroups, ["Auth Migration"]);
    assert.match((await runAI()).error, /already running/);
    assert.match((await request({ action: "runIdleOrganize" })).error, /already running/);
    addGroup(51, "By hand", [3]);
    return { ok: true, groups: [{ emoji: "🔐", name: "auth migration", tabs: [1, 2] }] }; // tabs 2 and 3
  };
  await events.onStateChanged.emit("idle");
  assert.equal(layout(), "1:Auth Migration 2:Auth Migration 3:By hand 4");
  assert.equal((await request({ action: "aiStatus" })).canUndoAI, false, "the older undo record would discard this run");
});

test("a group that disappears during the run is made again, but not for a lone tab, and refusals are reported", async () => {
  await useClaude();
  for (const id of [1, 2, 3, 4, 5]) addTab(id);
  addGroup(50, "Old", [1]);
  addGroup(51, "Older", [2]);
  state.native = answers(["", "New", [1, 2]], ["", "Old", [3, 4]], ["", "Older", [5]]);
  await runAI();
  assert.equal(layout(), "1:📁 New 2:📁 New 3:📁 Old 4:📁 Old 5");

  const { group } = chrome.tabs;
  chrome.tabs.group = async () => { throw new Error("Tabs cannot be edited right now"); };
  try {
    state.native = answers(["", "Other", [1, 2, 3]]);
    assert.match((await runAI()).error, /could not move the tabs: Tabs cannot be edited/);
  } finally {
    chrome.tabs.group = group;
  }
});

test("other providers receive the hints too", async () => {
  await areas.sync.set({ aiProvider: "openai", openaiApiKey: "k", aiHints: "Keep clients apart" });
  addTab(1); addTab(2);
  const original = globalThis.fetch;
  let sent;
  globalThis.fetch = async (_url, options) => {
    sent = options.body;
    return { ok: true, json: async () => ({ choices: [{ message: { content: '{"tabs":[{"id":1,"category":"Work"},{"id":2,"category":"Work"}]}' } }] }) };
  };
  try {
    assert.equal((await runAI("Today: taxes")).grouped, 2);
  } finally {
    globalThis.fetch = original;
  }
  assert.match(sent, /Keep clients apart\\\\?nToday: taxes/);
});

// --- Last used --------------------------------------------------------------------------------------
test("age labels round down", () => {
  const cases = [[4 * MINUTE, ""], [5 * MINUTE, "5m"], [59 * MINUTE, "55m"], [HOUR, "1hr"], [4.9 * HOUR, "4hr"], [DAY, "1d"], [13.9 * DAY, "13d"], [14 * DAY, "2w"], [400 * DAY, "57w"], [NaN, ""]];
  for (const [ms, label] of cases) assert.equal(ageLabel(ms), label);
  assert.equal(stripAge("4hr - Mail - Inbox"), "Mail - Inbox");
  assert.ok(hasAge("1d - x") && !hasAge("1 day - x") && !hasAge(undefined));
});

test("the most recently focused tab comes first; active counts as now", () => {
  const tabs = [{ id: 1, lastAccessed: 10 }, { id: 2, lastAccessed: 30 }, { id: 3, active: true, lastAccessed: 0 }, { id: 4, lastAccessed: 5 }];
  assert.deepEqual(sortByFocus(tabs, { 4: 40 }, 100).map((t) => t.id), [3, 4, 2, 1]);
  assert.equal(lastFocus({ id: 9 }, {}, 100), 0);
});

test("the page script labels, follows title changes, and removes only its own labels", () => {
  const page = fakePage("3d - modeling tutorial");
  Object.assign(globalThis, { document: page, MutationObserver: FakeObserver });
  try {
    applyAgeLabel("");
    assert.equal(page.title, "3d - modeling tutorial", "never labelled: untouched");
    applyAgeLabel("4hr");
    assert.equal(page.title, "4hr - 3d - modeling tutorial");
    applyAgeLabel("1d");
    assert.equal(page.title, "1d - 3d - modeling tutorial");
    const observer = globalThis.__groupTabsObserver;
    page.title = "(1) New message";
    observer.callback();
    assert.equal(page.title, "1d - (1) New message");
    page.title = "4hr - restored by the page";
    observer.callback();
    assert.equal(page.title, "1d - restored by the page", "old labels do not pile up");
    applyAgeLabel("");
    assert.equal(page.title, "restored by the page");
    applyAgeLabel("4hr");
    for (const n of [1, 2, 3]) {
      page.title = `(${n}) ${page.title.replace(/^\(\d+\) /, "")}`; // how chat pages count unread messages
      observer.callback();
    }
    assert.equal(page.title, "4hr - (3) restored by the page", "neither labels nor counters pile up");
    applyAgeLabel("");
    assert.equal(page.title, "(3) restored by the page");
    applyAgeLabel("4hr");
    page.documentElement.removeAttribute("data-group-tabs-age");
    page.title = "Inbox";
    observer.callback();
    assert.equal(page.title, "4hr - Inbox", "a page may remove our attribute");
    page.documentElement.setAttribute("data-group-tabs-age", " ");
    page.title = "Inbox";
    observer.callback();
    assert.equal(page.title, "4hr - Inbox", "or blank it");
    page.documentElement.setAttribute("data-group-tabs-age", "");
    applyAgeLabel("");
    assert.equal(page.title, "Inbox", "a blanked attribute leaves no label behind");
    applyAgeLabel("5m");
    observer.callback();
    applyAgeLabel("15m"); // ends with the old label
    observer.callback();
    assert.deepEqual([page.title, observer.on], ["15m - Inbox", true]);
    page.documentElement.removeAttribute("data-group-tabs-age");
    applyAgeLabel("1d");
    assert.equal(page.title, "1d - Inbox");
    observer.callback(); // as after every change of the title, ours included
    page.title = "BTC 1d - Chart";
    observer.callback();
    assert.deepEqual([page.title, observer.on], ["1d - BTC 1d - Chart", true], "a real title may contain the label");
    page.title = `* ${page.title}`; // a blinking title, built from the last one
    observer.callback();
    assert.deepEqual([page.title, observer.on], ["* 1d - BTC 1d - Chart", false], "titles must not grow without end");
    observer.on = true;
    page.title = "Inbox";
    applyAgeLabel("5m");
    for (let i = 0; i < 30 && observer.on; i++) { page.title = `fight ${i}`; observer.callback(); }
    assert.equal(observer.on, false, "gives up on a page that keeps resetting its title");
  } finally {
    delete globalThis.document;
    delete globalThis.MutationObserver;
    delete globalThis.__groupTabsObserver;
    delete globalThis.__groupTabsAges;
    delete globalThis.__groupTabsWritten;
  }
});

test("the alarm labels tabs and sorts inside groups only", async () => {
  const now = Date.now();
  addTab(1, { lastAccessed: now - 2 * DAY - MINUTE, title: "Loose old" });
  addTab(2, { lastAccessed: now - DAY - MINUTE });
  addTab(3, { lastAccessed: now - 4 * HOUR - MINUTE });
  addTab(4, { lastAccessed: now - 9 * DAY, active: true });
  addTab(5, { lastAccessed: now - 3 * HOUR - MINUTE, discarded: true });
  addTab(6, { lastAccessed: now - DAY, broken: true });
  addTab(7, { lastAccessed: now - DAY, pinned: true });
  addGroup(50, "G", [2, 3, 4]);
  await areas.local.set({ lastWake: now }); // sleeping tabs have their own tests
  await areas.local.set({ ageLabels: true, sortByRecency: true });
  await events.onAlarm.emit({ name: "recency" });
  assert.equal(layout(), "1 4:G 3:G 2:G 5 6 7");
  const titles = Object.fromEntries(state.tabs.map((t) => [t.id, t.title]));
  assert.deepEqual(titles, { 1: "2d - Loose old", 2: "1d - Tab 2", 3: "4hr - Tab 3", 4: "Tab 4", 5: "Tab 5", 6: "Tab 6", 7: "Tab 7" });
  assert.equal(state.alarms.get("recency").periodInMinutes, 5);

  const count = state.scripts.length;
  await events.onAlarm.emit({ name: "recency" });
  assert.equal(state.scripts.length, count, "nothing is injected while labels are current");

  await areas.local.set({ ageLabels: false, sortByRecency: false });
  assert.ok(state.tabs.every((t) => !hasAge(t.title)), "switching off removes all labels");
  await until(() => state.alarms.size === 0);
});

const until = async (check) => {
  for (let i = 0; i < 500 && !(await check()); i++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(await check(), "timed out");
};
const lastWake = async () => (await areas.local.get("lastWake")).lastWake;

test("sleeping tabs are woken once a day for their label, a few at a time, and sleep again", async () => {
  const now = Date.now();
  const old = { lastAccessed: now - 11 * 24 * HOUR - MINUTE };
  await areas.local.set({ autoGroup: true });
  addTab(1, { active: true });
  addTab(2, { ...old, status: "unloaded" }); // restored with the browser, never opened
  addTab(3, { ...old, discarded: true, title: "9d - Trip", pageTitle: "Sign in" });
  for (const id of [4, 5, 6]) addTab(id, { ...old, status: "unloaded" });
  addTab(7, { ...old, status: "unloaded", pinned: true });
  addTab(8, { ...old, status: "unloaded", incognito: true });
  await areas.local.set({ ageLabels: true });
  await until(lastWake);
  assert.deepEqual(state.reloads.toSorted(), [2, 3, 4, 5, 6]);
  assert.ok(state.awake <= 3, `${state.awake} at once`);
  assert.deepEqual([2, 3, 4].map((id) => byId(id).title), ["11d - Tab 2", "11d - Trip", "11d - Tab 4"], "each keeps the title it had");
  assert.ok(state.tabs.filter((t) => t.id > 1).every(isAsleep));
  assert.equal(state.groups.size, 0, "auto-grouping ignores tabs that were only woken for a label");

  byId(2).lastAccessed -= 24 * HOUR;
  await events.onAlarm.emit({ name: "recency" });
  await settle();
  assert.equal(state.reloads.length, 5, "not twice on one day");
  await areas.local.set({ lastWake: now - 25 * HOUR });
  await events.onAlarm.emit({ name: "recency" });
  await until(async () => (await lastWake()) > now - HOUR);
  assert.deepEqual(state.reloads.slice(5), [2], "only the label that changed");
  assert.equal(byId(2).title, "12d - Tab 2");

  await areas.local.set({ ageLabels: false });
  await until(() => state.tabs.every((t) => !hasAge(t.title)) && state.tabs.filter((t) => t.id > 1).every(isAsleep));
  assert.equal(await lastWake(), undefined, "switching on again labels them at once");
});

test("a sleeping tab that the user opens while it is woken is theirs", async () => {
  addTab(1, { active: true });
  addTab(2, { lastAccessed: Date.now() - 2 * HOUR, status: "unloaded" });
  state.onLoad = async (tab) => {
    byId(1).active = false;
    tab.active = true;
    await events.onActivated.emit({ tabId: 2 });
  };
  await areas.local.set({ ageLabels: true });
  await until(lastWake);
  assert.deepEqual([isAsleep(byId(2)), byId(2).title], [false, "Tab 2"]);
});

test("a wake run that was cut short goes on without the tabs it already tried", async () => {
  addTab(1, { lastAccessed: Date.now() - 2 * HOUR, status: "unloaded" });
  addTab(2, { lastAccessed: Date.now() - 2 * HOUR, status: "unloaded" });
  await areas.session.set({ woken: [1] });
  await areas.local.set({ ageLabels: true });
  await until(lastWake);
  assert.deepEqual(state.reloads, [2]);
  assert.equal((await areas.session.get("woken")).woken, undefined);
});

test("sleeping tabs are left alone while offline", async () => {
  addTab(1, { lastAccessed: Date.now() - 2 * HOUR, status: "unloaded" });
  Object.defineProperty(navigator, "onLine", { value: false, configurable: true });
  try {
    await areas.local.set({ ageLabels: true });
    await settle();
    assert.deepEqual([state.reloads, await lastWake()], [[], undefined]);
  } finally {
    delete navigator.onLine;
  }
  await events.onAlarm.emit({ name: "recency" });
  await until(lastWake);
  assert.equal(byId(1).title, "2hr - Tab 1");
});

const sleeper = (id, props = {}) => addTab(id, { lastAccessed: Date.now() - 2 * HOUR - MINUTE, status: "unloaded", ...props });
const wakeAgain = async () => {
  await areas.local.remove("lastWake");
  await events.onAlarm.emit({ name: "recency" });
  await until(lastWake);
};

test("a page that failed to load does not lose its real title for good", async () => {
  sleeper(1, { title: "Quarterly report", pageTitle: "Quarterly report", unreachable: true });
  sleeper(2, { title: "Budget", pageTitle: "Budget", unreachable: true, errorTitle: "Privacy error" });
  await areas.local.set({ ageLabels: true });
  await until(lastWake);
  assert.deepEqual([byId(1).title, byId(2).title], ["site1.example", "Privacy error"], "Chrome's error pages");
  byId(1).unreachable = byId(2).unreachable = false;
  await wakeAgain();
  assert.deepEqual([byId(1).title, byId(2).title], ["2hr - Quarterly report", "2hr - Budget"]);
  assert.deepEqual((await areas.local.get("lostTitles")).lostTitles, []);
});

test("the old title does not reach another site the tab is redirected to", async () => {
  sleeper(1, { title: "Layoff plan - Mail", pageTitle: "Sign in" });
  state.onLoad = async (tab) => { tab.url = "https://login.example/"; };
  await areas.local.set({ ageLabels: true });
  await until(lastWake);
  assert.equal(byId(1).title, "2hr - Sign in");
  assert.ok(state.titles.length && state.titles.every(([origin, title]) => origin === "https://login.example" && !title.includes("Layoff")));
});

test("removing labels from sleeping tabs is finished later if it is cut short", async () => {
  sleeper(1);
  await areas.local.set({ ageLabels: true });
  await until(lastWake);
  Object.defineProperty(navigator, "onLine", { value: false, configurable: true });
  try {
    await areas.local.set({ ageLabels: false });
    await settle();
    assert.equal(byId(1).title, "2hr - Tab 1");
    assert.equal(state.alarms.size, 1, "it will be tried again");
  } finally {
    delete navigator.onLine;
  }
  await events.onAlarm.emit({ name: "recency" });
  await until(() => state.alarms.size === 0);
  assert.deepEqual([byId(1).title, isAsleep(byId(1))], ["Tab 1", true]);
});

test("labels switched off while a tab is woken leave none behind, even if Chrome keeps it awake", async () => {
  sleeper(1);
  state.noDiscard = true;
  let off;
  state.onLoad = async () => { off ??= areas.local.set({ ageLabels: false }); };
  await areas.local.set({ ageLabels: true });
  await until(() => off && state.alarms.size === 0);
  assert.equal(byId(1).title, "Tab 1");
});

test("a tab opened just as its old title is put back shows the page's own title", async () => {
  addTab(1, { active: true });
  sleeper(2, { title: "Old name", pageTitle: "Fresh name" });
  state.onScript = async (tab) => {
    if (tab.active || !tab.title.endsWith("Old name")) return;
    byId(1).active = false;
    tab.active = true;
    await events.onActivated.emit({ tabId: 2 });
  };
  await areas.local.set({ ageLabels: true });
  await until(lastWake);
  assert.deepEqual([byId(2).title, isAsleep(byId(2))], ["Fresh name", false]);
});

test("tabs being woken are on record, and withdrawing site access stops the run", async () => {
  for (const id of [1, 2, 3, 4, 5]) sleeper(id);
  let onRecord;
  state.onLoad = async () => {
    onRecord ??= (await areas.session.get("woken")).woken;
    state.siteAccess = false;
  };
  await areas.local.set({ ageLabels: true });
  await until(() => state.reloads.length === 3 && state.tabs.filter((t) => state.reloads.includes(t.id)).every(isAsleep));
  await settle();
  assert.deepEqual([onRecord, state.reloads, await lastWake()], [[1, 2, 3], [1, 2, 3], undefined]);
});

test("without site access tabs are still sorted, but not labelled", async () => {
  state.siteAccess = false;
  addTab(1, { lastAccessed: Date.now() - DAY }); addTab(2, { lastAccessed: Date.now() - HOUR });
  addGroup(50, "G", [1, 2]);
  await areas.local.set({ ageLabels: true, sortByRecency: true });
  assert.equal(layout(), "2:G 1:G");
  assert.equal(state.scripts.length, 0);
});

test("leaving a tab stamps it, and returning removes its label at once", async () => {
  const old = Date.now() - 5 * HOUR;
  addTab(1, { active: true, lastAccessed: old }); addTab(2, { lastAccessed: old }); addTab(3, { windowId: 2, active: true, lastAccessed: old });
  await areas.local.set({ ageLabels: true });
  assert.equal(byId(2).title, "5hr - Tab 2");
  await events.onActivated.emit({ tabId: 1 });
  byId(1).active = false;
  byId(2).active = true;
  await events.onActivated.emit({ tabId: 2 });
  await settle();
  assert.equal(byId(2).title, "Tab 2");
  let { focus } = await areas.session.get("focus");
  assert.equal(focus.current, 2);
  assert.ok(Date.now() - focus.seen[1] < MINUTE, "tab 1 was in use until just now");

  state.focusedWindow = 2;
  await events.onFocusChanged.emit(2);
  ({ focus } = await areas.session.get("focus"));
  assert.equal(focus.current, 3);
  await events.onFocusChanged.emit(-1);
  byId(3).id = 33;
  await events.onReplaced.emit(33, 3);
  ({ focus } = await areas.session.get("focus"));
  assert.equal(focus.current, null);
  assert.deepEqual(Object.keys(focus.seen).sort(), ["1", "2", "33"], "stamps follow replaced tabs and dead ones are pruned");
});

test("a tab that slept while labels were switched off loses its label when it is used again", async () => {
  addTab(1, { active: true }); addTab(2, { lastAccessed: Date.now() - DAY - MINUTE });
  await areas.local.set({ ageLabels: true });
  byId(2).frozen = true;
  await areas.local.set({ ageLabels: false });
  assert.equal(byId(2).title, "1d - Tab 2");
  Object.assign(byId(2), { frozen: false, active: true });
  byId(1).active = false;
  await events.onActivated.emit({ tabId: 2 });
  await settle();
  assert.equal(byId(2).title, "Tab 2");
});

test("sorting never pulls back a tab the user moved away, and leaves split views alone", async () => {
  const hour = (n) => ({ lastAccessed: Date.now() - n * HOUR });
  addTab(1, hour(3)); addTab(2, hour(2)); addTab(3, hour(1));
  addTab(4, { ...hour(9), splitViewId: 7, active: true }); addTab(5, { ...hour(8), splitViewId: 7 }); addTab(6, hour(1));
  addTab(7, { windowId: 2 });
  addGroup(50, "G", [1, 2, 3]);
  addGroup(51, "Split", [4, 5, 6]);
  await areas.local.set({ ageLabels: true });
  const { move } = chrome.tabs;
  chrome.tabs.move = async (ids, options) => {
    await move(ids, options);
    place(byId(1), 2, 1);
    byId(1).groupId = NONE;
  };
  try {
    await areas.local.set({ sortByRecency: true });
  } finally {
    chrome.tabs.move = move;
  }
  assert.equal(layout(1), "3:G 2:G 4:Split 5:Split 6:Split");
  assert.equal(layout(2), "7 1");
  assert.ok(!hasAge(byId(5).title), "both sides of a split view are in view");
});

test("undo waits for a sort in progress", async () => {
  await useClaude();
  addTab(1, { lastAccessed: 1 }); addTab(2, { lastAccessed: 2 });
  state.native = answers(["", "Pair", [1, 2]]);
  await runAI();
  await areas.local.set({ sortByRecency: true });
  addTab(3, { lastAccessed: 3 });
  byId(3).groupId = byId(1).groupId;
  const { move } = chrome.tabs;
  const calls = [];
  chrome.tabs.move = async (ids, options) => {
    calls.push(ids);
    await settle();
    await move(ids, options);
    calls.push("moved");
  };
  try {
    const sorting = syncRecency();
    while (!calls.length) await new Promise((resolve) => setTimeout(resolve, 1));
    await Promise.all([sorting, request({ action: "undoAI" })]);
  } finally {
    chrome.tabs.move = move;
  }
  assert.deepEqual(calls, [[3, 2, 1], "moved", [1, 2], "moved"]);
  assert.ok(byId(1).groupId === NONE && byId(2).groupId === NONE);
});

test("the tab in use at startup is known, and labels start when access is granted again", async () => {
  addTab(1, { active: true }); addTab(2, { lastAccessed: Date.now() - DAY - MINUTE });
  await recordFirstFocus();
  assert.equal((await areas.session.get("focus")).focus.current, 1);
  state.siteAccess = false;
  await areas.local.set({ ageLabels: true });
  assert.equal(byId(2).title, "Tab 2");
  state.siteAccess = true;
  await events.onPermission.emit({});
  assert.equal(byId(2).title, "1d - Tab 2");
});

test("a split view goes to one group, and undo keeps it when the order did not change", async () => {
  await useClaude();
  for (const id of [1, 2, 3, 4]) addTab(id, id > 2 ? { splitViewId: 7 } : {});
  state.native = answers(["", "Auth", [1, 2, 3]], ["", "Other", [4]]);
  const result = await runAI();
  assert.deepEqual([layout(), result.grouped], ["1:📁 Auth 2:📁 Auth 3:📁 Auth 4:📁 Auth", 4]);
  place(addTab(9), 1, 0); // opened since
  await request({ action: "undoAI" });
  assert.equal(layout(), "9 1 2 3 4");
  assert.equal(byId(3).splitViewId, 7);
});

test("a split view follows its larger category, and does not make a group out of two lone tabs", async () => {
  const site = (id, name, props) => addTab(id, { url: `https://${name}.example/${id}`, ...props });
  const byDomain = () => {
    const port = popup();
    port.onMessage.emit({ mode: "domain" });
    return port.done;
  };
  site(1, "code", { splitViewId: 7 }); site(2, "news", { splitViewId: 7 });
  await byDomain();
  assert.equal(layout(), "1 2");
  site(3, "news"); site(4, "news");
  await byDomain();
  assert.equal(layout(), "2:news 3:news 4:news 1:news".split(" ").sort().join(" "));

  reset();
  site(1, "code"); site(2, "code");
  await byDomain();
  site(3, "news", { splitViewId: 7 }); site(4, "code", { splitViewId: 7 });
  await byDomain();
  assert.equal(new Set(state.tabs.map((tab) => tab.groupId)).size, 1, "in a tie, a category with a group wins");

  reset();
  await useClaude();
  for (const id of [1, 2, 3, 4]) addTab(id, id < 3 ? { splitViewId: 7 } : {});
  state.native = answers(["", "Stray", [1]], ["", "Auth", [2, 3, 4]]);
  await runAI();
  assert.equal(new Set(state.tabs.map((tab) => tab.groupId)).size, 1);
  assert.match(layout(), /1:📁 Auth/);
});

test("two spellings of a category make one group", async () => {
  await useClaude();
  for (const id of [1, 2, 3, 4]) addTab(id);
  state.native = answers(["📬", "Mail", [1, 2]], ["", "mail", [3, 4]]);
  assert.equal((await runAI()).groups, 1);
  assert.equal(layout(), "1:📬 Mail 2:📬 Mail 3:📬 Mail 4:📬 Mail");
});

test("undo remembers which groups are ours, and an empty run keeps the undo record", async () => {
  await useClaude();
  for (const id of [1, 2]) addTab(id);
  addGroup(50, "📁 Ours", [1, 2]);
  await areas.session.set({ ownGroups: [50] });
  state.native = answers(["", "New", [1, 2]]);
  await runAI();
  const { aiUndo } = await areas.session.get("aiUndo");
  state.native = async () => {
    for (const tab of state.tabs) tab.url += "elsewhere";
    return { ok: true, groups: [{ emoji: "", name: "Late", tabs: [1, 2] }] };
  };
  assert.equal((await runAI()).canUndo, true);
  assert.deepEqual((await areas.session.get("aiUndo")).aiUndo, aiUndo);
  await request({ action: "undoAI" });
  assert.equal(layout(), "1:📁 Ours 2:📁 Ours");
  assert.deepEqual((await areas.session.get("ownGroups")).ownGroups, [byId(1).groupId]);
});

test("pinned tabs lose their label, and a tab focused during a refresh gets none", async () => {
  const old = { lastAccessed: Date.now() - DAY - MINUTE };
  addTab(1, old); addTab(2, old);
  await areas.local.set({ ageLabels: true });
  assert.equal(byId(1).title, "1d - Tab 1");
  byId(1).pinned = true;
  byId(2).title = "Tab 2";
  const { get } = chrome.tabs;
  chrome.tabs.get = async (id) => ({ ...(await get(id)), active: true });
  try {
    await syncRecency();
  } finally {
    chrome.tabs.get = get;
  }
  assert.deepEqual([byId(1).title, byId(2).title], ["Tab 1", "Tab 2"]);
});
