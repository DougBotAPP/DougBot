# doug-0220: a project in the person's own folder, and the `doug` command

Status: accepted, 2026-12-21. This instance's own. Extends the DEV area ([doug-0217](doug-0217-dev-area.md)), missions
in a copy of the project (ADR [0044](0044-mission-worktree.md)) and DougBot's own MCP server for other AI apps.
Code: `packages/engine/src/dev/local.ts`, `apps/server/runner/local-projects.ts`, `packages/engine/src/apps/dev-tools.ts`,
`packages/cli/*`, `apps/server/src/doug-cli.ts`, `apps/desktop/electron/main/doug-cli.ts`.

## Context

The DEV area worked only on a GitHub repository, cloned into the agent's folder. People who program already have the
project open on their own computer, sometimes with no GitHub at all, and asked for two things: to work on that folder,
and to ask from the terminal they are in, as other tools of this kind let them.

## Decision

### A project in a folder

1. **Only folders the person allowed.** The picker's "Pasta deste computador" lists the git projects inside the folders
   the computer's owner allowed for that agent. Allowing one stays where it was, on the computer itself (the app, or
   `dougbot-runner folders allow`): no page, tool or app widens it. Only who connected the computer, or an
   administrator, sees its folders.
2. **The agent never works in the folder.** A mission there gets a copy (a git worktree) kept in the agent's folder, on
   a branch of its own, from what is committed. What the person has open and not committed stays theirs, and the plan
   says it isn't in the copy. With no git there is no copy, so there is no mission.
   The folder is held for everything the mission's thread sends to the computer (`AgentScope.readOnlyFolders`): its turns
   start in the copy, read the folder again before each turn (Começar can be pressed while the planning turn still
   runs), and a turn outside the copy only plans. The runner takes the folder out of what the work may write, refuses
   a command or script that names it, and denies it to OpenCode's shell, which has no sandbox. Where there is no
   sandbox the words are what is checked: a command that reaches the folder by a relative path or a variable is not
   seen. Reading it stays allowed.
3. **The work enters by a person's press.** "Trazer para a minha pasta" commits what is left and merges the mission's branch
   into the one checked out there. A conflict, or changes of theirs in the way, leaves the folder exactly as it was and
   names the files. A pull request is still there when the project is on GitHub.
4. Protocol 90 (`mission.git` `projects` and `land`, `AgentScope.readOnlyFolders`). An older runner answers "update this computer".

### The same from other apps

5. **Nine tools on `/mcp`**: `dev_agents`, `dev_projects`, `dev_new`, `dev_list`, `dev_status`, `dev_diff`,
   `dev_start`, `dev_pull_request`, `dev_apply`. Each makes the call the web's DEV area makes, with the person's own
   permissions. None merges, answers an approval or allows a folder: those stay in the app.

### The `doug` command

6. **A client of those tools and nothing more.** It keeps no state besides the sign-in and holds no rule of its own, so
   the terminal can't do what the app wouldn't let the person do. The person signs in through the server's own OAuth, in the browser,
   choosing the workspace; the connection shows among their apps and ends there or with `doug logout`. The tokens are in
   `~/.config/dougbot/cli.json`, readable by the person alone and refused to agents (`SECRET_DIRS`).
7. **One plain JavaScript file served by each server** at `/install/doug.js`, of that server's build. `/install/doug.sh`
   and `/install/doug.ps1` put it in the terminal, pointed at that server, with no administrator: they run it with the
   Node.js or Bun the computer has, the DougBot app's own included, or fetch the Bun the runner's installer pins,
   checked by its SHA-256. A package registry was left out: a self-hosted server and its command would drift apart, and
   it is one more account to protect.
8. **The desktop app carries it** and turns it on in Preferências › Geral. An update of the app brings its own version.
   Another program called `doug` is named and left alone.
9. **It starts in a folder of its own**, and is told where the person was: a Bun reads the `.env` and `bunfig.toml` of
   the folder it starts in, and a project's must neither break it nor run anything.
10. **For other AIs too:** `--json` on every command with a fixed set of error codes and exit numbers, and `doug skill`
    writes the guide Claude Code and Codex read.

## Not in this version

Browser and scheduled work from the terminal. Both exist in the app, and come as tools on `/mcp` first.

## Consequences

- The first request on a new folder needs one step on the computer (allow it). `doug` says the command, and asks first.
- A computer in system mode has its folders allowed by its administrator.
- `apps/server/test/doug-cli.test.ts` signs in and installs for real, `packages/engine/test/dev.test.ts` runs the command
  against the tools, and `apps/server/test/runner/local-projects.test.ts` holds the folder untouched.
