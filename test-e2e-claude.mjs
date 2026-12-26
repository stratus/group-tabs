// End-to-end: real Chrome, real extension, real native host; only `claude` itself is a stand-in.
// Groups two windows from the popup, undoes it, then checks age labels and sorting.
// Run: npm install && npm run test:e2e:claude
import assert from "node:assert";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import puppeteer from "puppeteer";
import { extensionId, hostManifest, wrapperScript } from "./native-host/install.mjs";
import { HOST_NAME } from "./native-host/protocol.mjs";

const ROOT = import.meta.dirname;
const work = mkdtempSync(join(tmpdir(), "group-tabs-e2e-"));
const extension = join(work, "extension");
const profile = join(work, "profile");

// A copy whose optional site access is already granted: a test cannot click Chrome's prompt
const SKIP = new Set(["node_modules", ".git", ".claude", "docs", "store-assets"]);
cpSync(ROOT, extension, { recursive: true, filter: (path) => path === ROOT || !SKIP.has(basename(path)) });
const manifest = JSON.parse(readFileSync(join(extension, "manifest.json"), "utf8"));
manifest.host_permissions = [...(manifest.host_permissions ?? []), ...manifest.optional_host_permissions];
delete manifest.optional_host_permissions;
writeFileSync(join(extension, "manifest.json"), JSON.stringify(manifest));

// Stand-in for claude: groups tabs by the first word of their title
const claude = join(work, "claude");
writeFileSync(claude, `#!${process.execPath}
const input = require("node:fs").readFileSync(0, "utf8");
const groups = {};
for (const line of input.split("\\n").filter((l) => l.startsWith("{"))) {
  const tab = JSON.parse(line);
  (groups[tab.title.split(" ")[0]] ??= []).push(tab.n);
}
const named = Object.entries(groups).map(([name, tabs]) => ({ name, emoji: input.includes("use rockets") ? "🚀" : "🐢", tabs }));
console.log(JSON.stringify({ structured_output: { groups: named } }));
`);
chmodSync(claude, 0o755);
const wrapper = join(work, "run-host.sh");
writeFileSync(wrapper, wrapperScript({ node: process.execPath, claude, host: join(ROOT, "native-host/host.mjs") }));
chmodSync(wrapper, 0o755);
mkdirSync(join(profile, "NativeMessagingHosts"), { recursive: true });
writeFileSync(
  join(profile, "NativeMessagingHosts", `${HOST_NAME}.json`),
  JSON.stringify(hostManifest(wrapper, extensionId(manifest.key)))
);

const server = http.createServer((req, res) => {
  res.setHeader("Content-Type", "text/html");
  res.end(`<title>${decodeURIComponent(req.url.slice(1))}</title>`);
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const url = (title) => `http://127.0.0.1:${server.address().port}/${encodeURIComponent(title)}`;

let browser;
try {
  browser = await puppeteer.launch({
    headless: false,
    userDataDir: profile,
    ...(process.env.PUPPETEER_CHANNEL ? { channel: process.env.PUPPETEER_CHANNEL } : {}),
    args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
  });
  const target = await browser.waitForTarget((t) => t.type() === "service_worker" && t.url().endsWith("background.js"), { timeout: 10_000 });
  assert.strictEqual(new URL(target.url()).hostname, extensionId(manifest.key), "the manifest key fixes the extension ID");
  const worker = await target.worker();

  for (const title of ["Alpha 1", "Beta 1", "Alpha 2", "Beta 2", "Alpha 3"]) {
    const page = await browser.newPage();
    await page.goto(url(title), { waitUntil: "load" });
  }
  const second = await worker.evaluate(async (urls) => (await chrome.windows.create({ url: urls, focused: false })).id, [url("Alpha 8"), url("Alpha 9")]);
  const layout = () =>
    worker.evaluate(async () => {
      const groups = new Map((await chrome.tabGroups.query({})).map((g) => [g.id, g.title]));
      const tabs = (await chrome.tabs.query({})).filter((t) => t.url.startsWith("http:"));
      return tabs.map((t) => ({ windowId: t.windowId, title: t.title, group: groups.get(t.groupId) ?? "" }));
    });
  const waitFor = async (check, message) => {
    for (let i = 0; i < 100; i++) {
      if (check(await layout())) return;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.fail(`${message}: ${JSON.stringify(await layout())}`);
  };
  await waitFor((tabs) => tabs.length === 7 && tabs.every((t) => /^(Alpha|Beta) \d$/.test(t.title)), "tabs did not load");
  const before = await layout();

  await worker.evaluate(() => chrome.storage.sync.set({ aiProvider: "claude" }));
  const popup = await browser.newPage();
  await popup.goto(`chrome-extension://${extensionId(manifest.key)}/popup.html`, { waitUntil: "load" });
  await popup.waitForFunction(() => document.getElementById("ai").textContent.includes("Claude") && !document.getElementById("hintRow").hidden);
  await popup.type("#hint", "use rockets");
  await popup.click("#ai");
  await popup.waitForFunction(() => /^Sorted/.test(document.getElementById("status").textContent), { timeout: 20_000 });
  assert.strictEqual(await popup.$eval("#status", (el) => el.textContent), "Sorted 7 tabs into 3 groups across all windows.");
  const grouped = await layout();
  assert.ok(grouped.every((t) => t.group === `🚀 ${t.title.split(" ")[0]}`), JSON.stringify(grouped));
  assert.strictEqual(grouped.filter((t) => t.windowId === second).length, 2, "tabs stay in their window");

  await popup.click("#undoAI");
  await popup.waitForFunction(() => /^Put 7 tabs back/.test(document.getElementById("status").textContent), { timeout: 10_000 });
  assert.deepStrictEqual(await layout(), before, "undo restores order and grouping");

  await popup.click("#ai");
  await popup.waitForFunction(() => /^Sorted/.test(document.getElementById("status").textContent), { timeout: 20_000 });
  // Four hours later. Tabs were opened 1, 2, 3, so the last one was used most recently.
  await worker.evaluate(() => {
    const real = Date.now.bind(Date);
    Date.now = () => real() + 4 * 3600_000 + 60_000;
    return chrome.storage.local.set({ ageLabels: true, sortByRecency: true });
  });
  const alphas = (tabs) => tabs.filter((t) => t.windowId !== second && t.group.endsWith("Alpha")).map((t) => t.title).join(", ");
  await waitFor((tabs) => alphas(tabs) === "4hr - Alpha 3, 4hr - Alpha 2, 4hr - Alpha 1", "labels or order are wrong");
  await worker.evaluate(() => chrome.storage.local.set({ ageLabels: false }));
  await waitFor((tabs) => alphas(tabs) === "Alpha 3, Alpha 2, Alpha 1", "labels were not removed");

  console.log("e2e: Claude grouped two windows, undo restored them, labels and order are correct ✓");
} finally {
  await browser?.close();
  await new Promise((resolve) => server.close(resolve));
  rmSync(work, { recursive: true, force: true });
}
