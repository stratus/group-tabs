---
number: 002
title: Show tab age by changing page titles
status: accepted
date: 2026-12-24
---

# 002. Show tab age by changing page titles

## Context

Tabs should show when they were last used (`4hr - Page title`). Chrome has no API to rename a tab: a tab shows its page's
`document.title`.

## Decision

Inject a small script with `chrome.scripting` that puts the label in front of `document.title` and keeps it there with a
`MutationObserver`. Access to all sites is an optional permission, requested only when the user switches labels on.
Sorting by last use is a separate setting and does not need that permission.

The script records its labels in a DOM attribute and removes only those, so real titles like `3d - modeling` are safe.

Rejected:

- **Content script in the manifest:** needs access to all sites from installation, for people who never use labels too.
- **Age in the group name:** one age per group says little about its tabs.
- **Badge or side panel list:** needs no page access, but is not in the tab strip, which is what was asked for.

## Consequences

- Sleeping (discarded or frozen) tabs keep an old label until they wake.
- Browser pages and the Chrome Web Store cannot be labelled. Pinned tabs are not labelled.
- Switching labels off keeps the site access, so that sleeping tabs can lose their label when they wake.
- Web pages can see the label in their own title, and browser history can record it.
- Pages that keep resetting their title win: the script gives up after 20 rewrites in 10 seconds.
