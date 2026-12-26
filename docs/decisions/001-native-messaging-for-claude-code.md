---
number: 001
title: Reach Claude Code through native messaging
status: accepted
date: 2026-12-24
---

# 001. Reach Claude Code through native messaging

## Context

The extension should classify tabs with the user's local `claude -p`. A Chrome extension cannot start programs. Page titles
are untrusted text that ends up in the prompt.

## Decision

Use a Chrome native messaging host: a small Node script without dependencies, which Chrome starts per request and which
runs `claude -p` once with a JSON schema. `npm run install-host` registers it for one fixed extension ID, which a public
`key` in `manifest.json` provides.

`claude` runs with no tools, no MCP servers and no user or project settings, in a neutral folder, without a shell, and gets
the prompt on stdin. The host checks and trims everything it receives.

Rejected:

- **Local HTTP server:** must be started and kept running, and any web page or program could try to reach its port.
- **Anthropic API key in the extension:** not what was asked for, bills separately, and stores a key in the browser.

## Consequences

- Nothing runs between requests, and only this extension can use the host.
- A hostile page title can at worst put a tab in the wrong group.
- One extra install step, macOS and Linux only. It must be repeated when the folder, `node` or `claude` moves.
- `key` must never change. A Web Store build would have another ID and need its own registration.
