# doug-0209: DougBot's names on the wire and in its files

Status: accepted, 2026-12-18. This instance's own. Continues [doug-0206](doug-0206-own-folders.md) (DougBot's own
folders): the same separation from agentes.chat, for the names of headers, page messages, events and files.

## Context

DougBot comes from agentes.chat, and many technical names kept that project's word: the phone's `X-Agentes-Client`
header, a routine webhook's `X-Agentes-Signature`, the `X-Agentes-Org` sent to a speech server of one's own, the
runner's upload headers, the `agentesHtml` and `agentesMcpApp` keys of messages between a page and its frame, the
desktop app's `agentes:window-*` events, a mission repository's `agentes.json`, the built-in database's own record,
the agent browser's start page and saved tabs, clipboard and drag types, temporary folders. The owner asked for
nothing named after agentes.chat to remain in DougBot.

Most of these names are read by something that ships apart from the code that writes them: a phone, watch or desktop
build in someone's hands talks to a server that may be older or newer, a runner updates after its server
(doug-0164), a service set up to call a routine's webhook keeps the header it was given, a speech server reads the
header it was configured for, and files written by an older version stay on disk.

## Decision

1. **New writes use DougBot's name.** Headers `X-DougBot-Client`, `X-DougBot-Signature`, `X-DougBot-Org` and the
   runner's `x-dougbot-file-*` upload headers; page messages `dougbotHtml` and `dougbotMcpApp`; desktop events
   `dougbot:window-visibility`, `dougbot:window-maximized`, `dougbot:server-recovered`; the web app's own in-page
   events `dougbot:*`; files `dougbot.json` (a mission repository's project file and the built-in database's folder
   record), `dougbot-copied`, `dougbot-start.html`, `dougbot-tabs.json`; clipboard and drag types
   `application/x-dougbot-*`; temporary folders `dougbot-*`.
2. **Every reader also accepts the older name**, through a `LEGACY_*` constant with a comment that says who still
   sends or wrote it, wherever the two sides ship apart:
   - the server reads `X-Agentes-Client` (`appClientOf`), `X-Agentes-Signature` (`SIGNATURE_HEADERS`) and the runner's
     older upload headers (`uploadHeaderOf`);
   - the runner reads `agentes.json` and `agentes-copied` where the new file is absent, and the agent browser's
     `agentes-tabs.json` and `agentes-start.html`;
   - the built-in database reads `agentes.json` in its folder where `dougbot.json` is absent;
   - the live files read the older clipboard types and `data-agentes-canvas`.
   Nothing on disk is renamed: an older file is read in place and replaced by the new name the next time it is
   written.
3. **Senders that talk to something older send both names for a while**: the phone, watch, Android widget and desktop
   app send `X-DougBot-Client` and `X-Agentes-Client` (`APP_CLIENT_HEADERS`), a runner sends both sets of upload
   headers, a speech server of one's own gets `X-DougBot-Org` and `X-Agentes-Org`. The desktop app fires
   `dougbot:<event>` as a cancelable event and fires `agentes:<event>` only when no page took the first
   (`desktopEventScript`, `onDesktopEvent` in `packages/ui/src/desktop-events.ts`), so a newer page acts once and an
   older one still hears it.
4. **A plain rename where both sides ship together**: the frame messages (`dougbotHtml`, `dougbotMcpApp`) and the
   block kit's internal marker and host flag are in one web bundle with their frame; the web app's in-page events and
   its own storage key for a new agent in progress; the pull header between a runner's worker and its supervisor.
5. **CORS never allows the app header under either name**: the phone's header only goes with no `Origin`, and a
   browser could not set it on a cross-origin request.

## What keeps its name, and why

- **The MCP server's name `agentes`** (`mcp__agentes__*`, `agenteschat_agentes` for Codex and Antigravity): it is in
  every allowlist and `--permission-prompt-tool` a runner builds, in the tool names stored in runs' steps, and in
  resumed Claude Code and Codex sessions, which keep the names their tools had. Renaming it needs every runner and
  every session moved at once. Only the words agents read changed: "the DougBot tools".
- **The block kit's `window.agentes`**: agents' stored pages call it, and `window.dougbot` is already the published
  apps' SDK (doug-0191).
- **`application/vnd.agentes.live`**: stored in live files' version rows, which a server rolled back would misread.
- **The secret and vault AAD strings** (`agentes-secret|v1…`, `agentes-vault|v1…`): a change is a new version of the
  sealing, not a rename.
- **The browser protocol's op names** (`agentes:viewport`, `type_vault` and the rest) between server and runner: a
  change needs a protocol version.
- **The agents' branch prefix `agentes/<handle>/` and the `agentes: ` commit prefix**: the push policy reads them on
  both sides of the server and runner, and the help in every locale names them; a later change.
- **The web and desktop apps' stored keys** (`agentes.*` in localStorage and sessionStorage, the `agentes_locale`
  cookie, IndexedDB `agentes`, `window.__agentesDesktop`): renaming them needs a move at boot in every app; a later
  change.
- **The runner's system users, groups, folders and units**, its program and service names, the `AGENTES_*`
  environment variables and the `agenteschat://` scheme: each has an ADR of its own.
- The brand text agentes.chat, the user agents that name it, and agentes.chat's own settings.

## Consequences

Older phones, desktop apps, runners and webhook senders keep working against a newer server, and newer ones against
an older server. The `LEGACY_*` readers can go once no supported build sends or writes the older names; the senders
that send both can drop the older name when every server they reach reads the new one.
