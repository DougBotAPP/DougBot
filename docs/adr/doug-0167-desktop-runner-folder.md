# doug-0167: The desktop app's runner homes live in `~/.dougbot-runner`

Status: accepted (2026-12-10). This instance's own; amends ADR 0036 §4 and ADR 0066 (the app runs every home in
`~/.agentes-runner/orgs`).

## Context

The desktop app kept the agentes.chat app's folders so people who updated kept everything: `~/.agentes` for the server
here and `~/.agentes-runner/orgs` for the runners' homes. The agentes.chat app still reads that same folder. With both
apps on one computer, the one that opened first ran every home in it (issue #527): agentes.chat's workspaces ran on
DougBot's bundled runner, and the runners' children carried DougBot's bundle identifier, so the system counted their
memory and their crashes as DougBot's. The other app found every `runner.lock` taken and ran nothing.

## Decision

1. **DougBot's homes are its own folder's.** The app keeps them in `~/.dougbot-runner/orgs` (`orgsRoot` in
   `apps/desktop/electron/main/paths.ts`), the name the runner already uses for DougBot's installs (`names.ts`), and its
   server here's host sync writes there (`--state ~/.dougbot-runner`). It never runs a home of `~/.agentes-runner/orgs`.
2. **The homes it had move once.** On the first start without a plan, `runner-move.ts` decides which homes of the shared
   folder are DougBot's, by the server each `config.json` names: a server in DougBot's `servers.json`, the server here's
   loopback address, or DougBot Cloud; never `agentes.chat` or a server only the agentes.chat app lists. A server neither
   app names is DougBot's only when the agentes.chat app was never on the computer (no `chat.agentes.desktop` config
   folder). The list is written to `runner-homes-moved.json` in the app's data folder and only shrinks, so a home the
   agentes.chat app pairs later is never taken. A home moves whole, by rename; one whose `runner.lock` names a live
   process of this boot waits and is tried again every 30 seconds and on every rescan. Nothing in the new folder is
   overwritten.
3. **Background LaunchAgents follow.** After a move, the macOS background service's plists are written again with the
   new folders, and a plist for a home that is no longer the app's is deleted, so login never starts another app's home.
4. **Not moved:** `~/.agentes`, the server here's data. Two apps can't share one database, and only one runs a server
   from it at a time (`server.lock`); separating it is a migration of its own. The runner's per-user tools (`wda`,
   `tools`, `phone-locks`) stay in `~/.agentes-runner`: they hold nothing of a workspace, and sharing the phone locks
   keeps the two apps from driving one phone at once.

## Consequences

- Each app runs only its own workspaces' agents, whichever opens first, once DougBot's homes have moved.
- A DougBot home the agentes.chat app runs at the moment of the update moves only after that runner stops (the app
  quits or restarts it). Until then the agentes.chat app may still run it.
- A person with both apps who used a server in neither app's list keeps that home in the shared folder; DougBot no
  longer runs it, and pairing that server again in DougBot makes a new home.
