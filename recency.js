// Pure "last focused" logic — no chrome.* here so it stays testable in node.

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

// How long ago, rounded down: "" (under 5 min), "5m".."55m", "1hr".."23hr", "1d".."13d", "2w"...
export function ageLabel(ms) {
  if (!(ms >= 5 * MINUTE)) return "";
  if (ms < HOUR) return `${Math.floor(ms / (5 * MINUTE)) * 5}m`;
  if (ms < DAY) return `${Math.floor(ms / HOUR)}hr`;
  if (ms < 14 * DAY) return `${Math.floor(ms / DAY)}d`;
  return `${Math.floor(ms / (7 * DAY))}w`;
}

const AGE_PREFIX = /^\d+(?:m|hr|d|w) - /;
export const hasAge = (title) => AGE_PREFIX.test(title ?? "");
export const stripAge = (title) => title.replace(AGE_PREFIX, "");

// tab.lastAccessed is when a tab *became* active; our stamp also covers when it was left.
export function lastFocus(tab, seen, now) {
  if (tab.active) return now;
  return Math.max(tab.lastAccessed ?? 0, seen[tab.id] ?? 0);
}

// Most recently focused first; ties keep their current order (sort is stable).
export function sortByFocus(tabs, seen, now) {
  return [...tabs].sort((a, b) => lastFocus(b, seen, now) - lastFocus(a, seen, now));
}

// Runs inside web pages through chrome.scripting, so it must not use anything outside its body.
// The attribute lists every label this document has had, current one first ("-" = none now).
// It lives in the DOM, not in a variable, so that an observer left behind by an extension reload
// agrees with the new one instead of fighting over the title.
export function applyAgeLabel(label) {
  const ATTRIBUTE = "data-group-tabs-age";
  const root = document.documentElement;
  // Our own copy is for pages that remove or blank attributes they do not know
  const read = () => (root.getAttribute(ATTRIBUTE)?.trim() || globalThis.__groupTabsAges || "").split(" ").filter(Boolean);

  const history = read().filter((entry) => entry !== "-" && entry !== label);
  if (!label && !history.length) return; // never labelled: leave the page alone
  globalThis.__groupTabsAges = [label || "-", ...history].join(" ");
  root.setAttribute(ATTRIBUTE, globalThis.__groupTabsAges);

  const COUNTER = /^[([]\d+\+?[)\]]\s+/;
  const render = () => {
    const [current, ...past] = read();
    const labels = [current, ...past];
    // "(2) 4hr - (1) Inbox": the page put a new counter in front of our label. Keep only that counter.
    const [counter] = document.title.match(COUNTER) ?? [""];
    const inner = document.title.slice(counter.length);
    const covered = counter && labels.some((entry) => entry !== "-" && inner.startsWith(`${entry} - `));
    let title = covered ? inner : document.title;
    for (let found = true; found; ) {
      found = false;
      for (const entry of labels) {
        if (entry !== "-" && title.startsWith(`${entry} - `)) {
          title = title.slice(entry.length + 3);
          found = true;
        }
      }
    }
    if (covered) title = counter + title.replace(COUNTER, "");
    if (current !== "-" && title) title = `${current} - ${title}`;
    // The labelled title as we last left it. Global, because the observer may be from an earlier injection.
    globalThis.__groupTabsWritten = current === "-" ? "" : title;
    if (document.title === title) return false;
    document.title = title;
    return true;
  };

  render();
  if (globalThis.__groupTabsObserver) return;
  // Some pages insist on their own title. Give up on those rather than loop forever.
  let rewrites = [];
  const observer = new MutationObserver(() => {
    // The same goes for pages that build each title from the last one: it would never stop growing
    const written = globalThis.__groupTabsWritten;
    if (written && document.title.replace(COUNTER, "").indexOf(written) > 0) {
      observer.disconnect();
      return;
    }
    if (!render()) return;
    const now = Date.now();
    rewrites = [...rewrites.filter((at) => now - at < 10_000), now];
    if (rewrites.length > 20) observer.disconnect();
  });
  observer.observe(document.head ?? root, { childList: true, characterData: true, subtree: true });
  globalThis.__groupTabsObserver = observer;
}
