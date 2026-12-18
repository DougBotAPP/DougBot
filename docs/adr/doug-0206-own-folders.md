# doug-0206: DougBot's own folders, `.dougbot`

Status: accepted, 2026-12-18. This instance's own. Amends [0060](0060-one-command-install.md) §2 (the native folder,
`~/.agentes`) and [0066](0066-one-desktop-app.md) §7 (the desktop app's server in `~/.agentes`); the runners' homes
already moved for the same reason (issue #527, `runner-move.ts`).

## Context

The desktop app's server here and the native server installed from the terminal kept everything in `~/.agentes`, the
folder the agentes.chat app and its terminal install use too. A person testing both on one Mac installed DougBot, then
the agentes.chat app: it took DougBot's folder for its own (the owner key was there), opened DougBot's workspaces and
ran its own migrations on DougBot's database. From then on DougBot refused that database (another build migrated it,
exit 6), and the agentes.chat app couldn't open it either. Neither app opened.

The two projects' databases split in November 2026 and never meet again: one folder can't serve both. Each project
needs its own, and DougBot is the one that can change, since agentes.chat's apps already shipped with `~/.agentes`.
The native service had the same clash in its names, `agentes-server` and `chat.agentes.server`, so installing one
from the terminal replaced the other's.

## Decision

1. **DougBot's folder is `~/.dougbot`** (`%USERPROFILE%\.dougbot` on Windows): the desktop app's `SERVER_FOLDER`
   and `agentes-server`'s `--data` default (`DEFAULT_DATA`). `~/.agentes` is agentes.chat's.
2. **The app's own server moves there once, whole.** At the app's start, before anything reads the folder
   (`settleServerFolder` in `apps/desktop/electron/main/server-folder-move.ts`, from `load`): when `~/.dougbot`
   holds nothing and `~/.agentes` is the app's own (its owner key is there, and the app's record, `local-server.json`,
   says it set a server up), `~/.agentes` is renamed to `~/.dougbot`. A rename: nothing copied, nothing deleted, the
   port, owner key, secrets, backups and the server's copies go with it, and the app's server list still points at
   the same address. The agentes.chat app then finds `~/.agentes` empty and sets up its own.
3. **Nothing that isn't the app's moves.** A terminal install (no owner key) is the person's own, run by a service
   that names its folder: it stays in `~/.agentes` and keeps running with `--data ~/.agentes`; the app still finds
   it through its `server.json` (`here` in `discover.ts` reads both folders). A `~/.agentes` the app's record never
   set up is agentes.chat's. A `~/.dougbot` that holds anything is never moved over.
4. **A folder a live server holds waits.** When a server holds `~/.agentes` (`notHeld`), or the rename fails, this
   start runs the server where it is, as before, and the next start tries again.
5. **The service has its own names,** `dougbot-server` (systemd) and `app.dougbot.server` (launchd). `service
   install`, `uninstall` and `status` also take this folder's service under the older names off, only when its file
   runs this very folder (`ownsFolder`): agentes.chat's runs its own and is never touched.
6. **Agents read neither.** `~/.dougbot` joins `~/.agentes` among the person's home folders an agent's command may
   not name (`HOME_SECRET_DIRS`).
7. **Each agent's own state is `.dougbot` too.** What the runner keeps in an agent's folder (its browser profile with
   its sign-ins, captures, phone recordings, desktop home and `Xauthority`, start scripts, `run_as_admin` tickets and
   scripts) and what a mission keeps in its repository (`mission.md`, `notes.md`, `decisions.md`, linked into each
   worktree and left out of git) live in `<folder>/.dougbot` (`AGENT_STATE_DIR` in
   `packages/adapters/src/command-policy.ts`). An updated runner moves an older `.agentes` there by a rename the first
   time it touches that folder (`adoptStateDir` in `apps/server/runner/state-dir.ts`: the agent's folder, its
   browser profile and desktop, a mission's repository, and any read, write or listing under it), never over a
   `.dougbot` that exists, never through a link; a worktree's old `.agentes` link gives way to the new one.
8. **Old runners keep working meanwhile.** A runner not yet updated (they update themselves, doug-0164) still writes
   `.agentes`, so the guards hold both names: the browser profile's deny rules and secret globs, the Drive's listing
   of a computer's files and the secret-request tool's paths (`LEGACY_STATE_DIR`).
9. **The desktop app's backups are `backups/dougbot-<date>.tar.gz`.** Older `agentes-<date>.tar.gz` are still listed,
   restored and pruned with them (`BACKUP_PREFIX`, `LEGACY_BACKUP_PREFIX` in `server-folder.ts`).

## Consequences

- A person who has both apps gets two servers, each with its own folder, port and database.
- A database agentes.chat already migrated moves with the folder and still says so (exit 6): the welcome window's
  question stays, and a nightly backup from before (`backups/agentes-<date>.tar.gz`) brings DougBot's back through
  **Preferences › Servers › Restore**.
- The docs, the help pages in every language and `SELF_HOSTING.md` name `~/.dougbot`.
- `.agentes` stays only where DougBot reads what it, or the agentes.chat app, wrote before: the moves above and the
  guards of §8. The help pages and docs name only `.dougbot`.
