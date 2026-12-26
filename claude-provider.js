// Classifies tabs with the local Claude Code CLI, through the native messaging host in native-host/.
import { stripAge } from "./recency.js";

export const CLAUDE_HOST = "com.stratus.group_tabs";
const TIMEOUT_MS = 250_000; // a little longer than the host's own limit, so its clearer error wins
const INSTALL_HINT = 'Run "npm run install-host" in the Group Tabs folder, then reload the extension.';

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
// What readable text splits into: words in one case, or with a capital; numbers; "node22", "PR12".
const WORD = /^(?:\p{Lu}?\p{Ll}+|\p{Lu}+|\p{Lo}+|\d{1,8}|\p{Ll}{1,12}\d{1,4}|\p{Lu}{1,5}\d{1,4})$/u;

// A guess that prefers hiding too much: a hidden slug costs little, because the title says the same.
function looksLikeToken(segment) {
  let text = segment;
  try {
    text = decodeURIComponent(segment);
  } catch {
    // not valid percent-encoding: judge it as it is
  }
  if (UUID.test(text) || /\d{9,}/.test(text)) return true;
  const parts = text.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  if (parts.some((part) => part.length >= 16 && /\d/.test(part) && /\p{L}/u.test(part))) return true;
  if (parts.join("").length < 12) return false;
  return parts.some((part) => !WORD.test(part) && /\d|\p{Ll}\p{Lu}.*\p{Lu}/u.test(part));
}

const cleanPath = (path) => path.split("/").map((segment) => (looksLikeToken(segment) ? "…" : segment)).join("/");

// Only the parts of a URL that say what a page is about. Query strings, fragments, credentials
// and token-like path segments can hold secrets and add nothing.
export function safeUrl(url) {
  const { host, pathname } = new URL(url);
  return `${host}${pathname === "/" ? "" : cleanPath(pathname)}`.slice(0, 200); // the host cuts there too
}

const SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i;
// Text with a scheme, or a host followed by a path, a query or a fragment
const URL_IN_TEXT =
  /(?:\b[a-z][a-z0-9+.-]*:\/\/|\b(?:(?:[a-z0-9-]+\.)+[a-z]{2,}|\d{1,3}(?:\.\d{1,3}){3}|[a-z0-9-]+(?=:\d))(?::\d+)?(?=\/|[?#][^\s]))[^\s"'<>]*/gi;
// A first word with a slash in it, or a host directly followed by a query or a fragment
const STARTS_WITH_URL = /^(?:[^\s/?#]*\/|[^\s/?#]+[.:][^\s/?#]+[?#]\S)/;
const CREDENTIALS = /[^\s\/:@]+:[^\s\/@]+@(?=[^\s@])/g; // "user:password@" without a scheme before it
// What is left of a query elsewhere ("GET /cb?code=…"), and queries that are percent-encoded
const QUERY_REST = /[?&#;][\w.~%[\]-]+=\S*|\S*%3[DF]\S*/gi;

// Without the parts that vary between a URL and how Chrome shows it as a title
const bareUrl = (text) =>
  text.replaceAll("%20", " ").replace(SCHEME, "").replace(/^www\./i, "").replace(/\/$/, "");

// Host and path of a URL as people write it, so without credentials, query and fragment
function cleanUrlText(text) {
  const [host, ...path] = text.replace(SCHEME, "").split(/[?#]/)[0].split("/");
  // word by word, because Chrome shows %20 as a space
  const cleaned = path.map((segment) => segment.split(" ").map(cleanPath).join(" "));
  return [host.split("@").pop(), ...cleaned].join("/");
}

// Chrome titles a page without a <title> with its URL, and some pages put URLs in their title.
export function safeTitle(title, url) {
  const full = stripAge(title).replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, ""); // text direction marks
  if (bareUrl(full) === bareUrl(url)) return "";
  const text = full.slice(0, 1000);
  // The comparison misses some of Chrome's rewriting (other alphabets, for one), and a query can hold
  // spaces. So a title that starts like a URL loses everything from the first ? or #.
  const start = STARTS_WITH_URL.test(text) ? cleanUrlText(text) : text;
  return start.replace(URL_IN_TEXT, cleanUrlText).replace(QUERY_REST, "").replace(CREDENTIALS, "");
}

export function claudeRequest(tabs, { model, hints, categories, groupTitles = new Map() }) {
  return {
    type: "classify",
    model,
    hints,
    categories: categories ?? [],
    existingGroups: [...new Set([...groupTitles.values()].filter(Boolean))],
    // numbered from 1: shorter than Chrome's tab IDs, and harder for a model to garble
    tabs: tabs.map((tab, index) => ({
      n: index + 1,
      title: safeTitle(tab.title ?? "", tab.url),
      url: safeUrl(tab.url),
      group: groupTitles.get(tab.groupId) ?? "",
    })),
  };
}

// Host answer -> { category: [tabId, ...] }. The first assignment of a tab wins.
export function toAssignment(groups, tabs) {
  const out = Object.create(null); // names come from the model: "constructor" must be just a name
  const seen = new Set();
  for (const { name, emoji, tabs: numbers } of groups) {
    const ids = [];
    for (const n of numbers) {
      const tab = tabs[n - 1];
      if (!tab || seen.has(n)) continue;
      seen.add(n);
      ids.push(tab.id);
    }
    if (ids.length) (out[emoji ? `${emoji} ${name}` : name] ??= []).push(...ids);
  }
  return out;
}

function disconnectError(message = "") {
  if (/not found|forbidden/i.test(message)) return `The Claude Code connector is not installed. ${INSTALL_HINT}`;
  return `The Claude Code connector stopped${message ? `: ${message}` : "."} ${INSTALL_HINT}`;
}

// A connected port (unlike sendNativeMessage) keeps the service worker alive during long runs.
export function askHost(request, timeoutMs = TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const port = chrome.runtime.connectNative(CLAUDE_HOST);
    const timer = setTimeout(() => {
      port.disconnect();
      reject(new Error("Claude took too long to answer. Try a faster model in Settings."));
    }, timeoutMs);
    port.onMessage.addListener((response) => {
      clearTimeout(timer);
      port.disconnect();
      if (response?.ok) resolve(response);
      else reject(new Error(response?.error || "The Claude Code connector sent an invalid answer."));
    });
    port.onDisconnect.addListener(() => {
      clearTimeout(timer);
      reject(new Error(disconnectError(chrome.runtime.lastError?.message)));
    });
    port.postMessage(request);
  });
}

export async function classifyWithClaude(tabs, onProgress, { model, hints, categories, groupTitles }) {
  const eligible = tabs.filter((tab) => !tab.incognito);
  if (!eligible.length) throw new Error("Incognito tabs are never sent to Claude.");
  const started = Date.now();
  const report = () => {
    const seconds = Math.round((Date.now() - started) / 1000);
    onProgress(`Claude is sorting ${eligible.length} tabs…${seconds ? ` ${seconds}s` : ""}`);
  };
  report();
  const ticker = setInterval(report, 1000);
  try {
    const { groups } = await askHost(claudeRequest(eligible, { model, hints, categories, groupTitles }));
    return toAssignment(groups, eligible);
  } finally {
    clearInterval(ticker);
  }
}
