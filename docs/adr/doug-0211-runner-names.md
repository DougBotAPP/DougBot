# doug-0211: The runner's own names, `dougbot-runner`

Status: accepted, 2026-12-18. This instance's own. Continues doug-0206 (DougBot's own
folders) for the runner. Amends [0025](0025-connected-computers.md), [0057](0057-system-mode-agent-users.md) and
[0060](0060-one-command-install.md) where they name the runner's program, service, home and install paths.

## Context

The runner kept the names it had before the two projects split: the program `agentes-runner`, its home
`~/.agentes-runner`, the systemd unit `agentes-runner`, the launchd label `chat.agentes.runner`, the Windows task
`agentes-runner`, and in system mode `/opt/agentes-runner`, `/usr/local/bin/agentes-runner` and
`/var/lib/agentes-runner`. Those are also the agentes.chat runner's. On a computer with both, installing one
replaced the other's service, both runners read and wrote the same home (its token, its accounts, its git cache),
and the agentes.chat desktop app read DougBot's homes. A Linux computer the installer set up after the
`dougbot-runner` file was published already got `~/.dougbot-runner`, but a Mac, Windows, system mode and the desktop
app's runner still had the shared names.

## Decision

1. **Every new install has DougBot's names** (`DOUGBOT_NAMES` in `apps/server/runner/names.ts`): the program and
   systemd unit `dougbot-runner`, its file `dougbot-runner.mjs`, its home `~/.dougbot-runner`, the launchd label
   `app.dougbot.runner` (and `app.dougbot.runner.desktop.<id>`, `app.dougbot.runner.tunnel`), the Windows task
   `dougbot-runner`, and in system mode `/opt/dougbot-runner`, `/usr/local/bin/dougbot-runner`,
   `/var/lib/dougbot-runner`. That holds for `install.sh` (user and `--system`), the PowerShell installer,
   `service install` on Linux, macOS, Windows and in system mode, the self-host setup and the desktop app. The
   earlier names are `LEGACY_NAMES`, read and never written for a new install.
2. **A runner picks its names by the file it runs from**, which an update never renames: `dougbot-runner.mjs`, or a
   single executable (the desktop app's, whose homes are DougBot's since `runner-move.ts`), runs under DougBot's
   names; `agentes-runner.mjs` under the earlier ones. So a computer whose runner only updated its file keeps
   working exactly as before. The server serves the same bytes under both file names (Dockerfile).
3. **A computer installed before converts when its service is installed again** (`service install`, or the install
   command run again), never on its own (§7). `toDougbotNames` in `service.ts` and the files in `service-move.ts`:
   - The earlier service is this runner's only when its file names this runner's home (`AGENTES_RUNNER_HOME`, which
     two runners never share) and this runner's file or its twin under the other name in the same folder
     (`runsThisRunner`). A service under the earlier names that runs another runner, the agentes.chat one, is never
     stopped, edited or removed.
   - Its service is stopped, the home `~/.agentes-runner` renamed `~/.dougbot-runner` (`moveHome`: one rename, or,
     where `~/.dougbot-runner` already holds the desktop app's `orgs`, each entry renamed into it when no name is
     taken; never a copy, never over anything), its file and launcher renamed, the agents' checkouts that borrow the
     home's git cache by path (`objects/info/alternates`) pointed at the new place, the earlier service file removed,
     and the service installed and started under DougBot's names.
   - A home something still runs from stays where it is and keeps its names until the next install: a background
     task (they outlive the service), a browser profile in use, or a runner that doesn't let its lock go within 15
     seconds (the server's own computer stops its organizations' runners first). Its service is started again.
   - `orgs` in the earlier home moves only when it holds the server's own computer's organizations
     (`managedBy: "host"`); a desktop app's homes there (the agentes.chat app's) stay.
   - No link is left at the earlier path: the agentes.chat app reads `~/.agentes-runner/orgs`, so a link would bring
     the shared folder back.
   - With `--when-idle` and the earlier service running, nothing is stopped: it keeps the earlier names this time.
4. **The installers update what is there before they convert it.** `install.sh` updates a runner in
   `~/.agentes-runner` (or system mode's earlier folders) in place only when it is this server's: its config, or one
   of its organizations' homes, is connected to this server, or its file says `DougBot runner (`. Anything else there
   (an empty folder, the agentes.chat runner) is left alone and DougBot installs beside it. The PowerShell installer
   renames the Windows home the same way, stopping the earlier task only when its arguments name that home.
5. **System mode keeps its folders.** Agents' users, their launchers and their slices name `/opt/agentes-runner` and
   `/var/lib/agentes-runner`, so on a computer set up before only the unit (`dougbot-runner.service`), the file
   (`dougbot-runner.mjs`, renamed in place) and the command on the PATH change; `systemRunnerDir` finds the folder by
   where the runner's file is. A running root runner asked not to restart (`--no-start`, `--when-idle`) keeps its
   names that time.
6. **Guards know both names.** `command-policy.ts` keeps both homes, both system homes and both commands
   (`agentes-runner computer`, `dougbot-runner computer`) in its secret paths and its one allowed runner command;
   the agents' temporary folders read both system homes' configs (`agentTmpOnDisk`).
7. **The runner never converts itself after an update.** Doing it at a stopping point would mean renaming the home
   the running process and its bundle live in, and starting a unit under the new name while the old one still holds
   the home's lock, from inside the service it is replacing. The failure modes (a computer with no runner until a
   person intervenes, two runners on one home) cost more than waiting for the next install, which every person
   already runs to update the CLIs and the browser.
8. **The iPhone helper keeps its bundle id per team.** A new team's helper is `app.dougbot.wda.<team>`; a team that
   already has one built (in either name's `wda` folder, read only for this) keeps `chat.agentes.wda.<team>`. Another
   id is another App ID, of which a free Apple team may register only a few a week, and another app on the phone to
   sign and trust again.

## What stays

- The agents' own folders and users in system mode: `/var/lib/agentes-runner-agents`, `/var/lib/agentes-runner-grok`,
  `/run`, `/var/lib` and `/var/cache/agentes-runner-tmp`. Moving them means renaming users' homes (`usermod`) while
  their slices run; a computer has one system-mode runner anyway, since the agents' slices are the computer's.
- The desktop app's packaged binary is still called `agentes-runner` (packaging); it runs under DougBot's names (§2).
- The `AGENTES_*` environment variables, which are another change of their own
  (doug-0210).
- `SERVER_SANDBOX_RUNNER` still defaults to `agentes-runner`: it names a command the operator puts on the server's
  PATH, and changing the default would break servers that have it.

## Consequences

- A DougBot runner and an agentes.chat runner on one computer share no program, service, label, home or install path.
- A computer connected before keeps working after any number of bundle updates, and takes DougBot's names the next
  time its service is installed; its people see one line saying the home moved.
- A Mac's desktop runners that had iPhone helpers built under `~/.agentes-runner/wda` build them once more under
  `~/.dougbot-runner/wda`, with the same bundle id.
