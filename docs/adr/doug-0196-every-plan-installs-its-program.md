# doug-0196: Every plan installs its program

Status: accepted, 2026-12-15. This instance's own. Amends [0132](0132-opencode-brain.md) §9 and
[0153](0153-chromium-on-linux-arm.md) §6.

## Context

An agent that thinks with a plan needs that plan's coding CLI on its computer. The setup and the apps' "Install it for
me" knew only Claude Code and Codex. Someone with a Gemini plan, or OpenCode's free models, read "isn't installed" with
no way on, and installed the program by hand as root. Both vendors' installers put it in the home of whoever runs them,
and agents on a server never see root's home: in simple mode they are the user `dougbot`, in system mode each is a user
of its own. So it was there, and DougBot rightly kept saying it wasn't. The guide's own line for the Antigravity CLI
had stopped working too (`--skip-path` is no longer an option).

The notice of a newer server had the same gap: its command only worked in the install's folder, which it didn't name.

## Decision

1. **Four programs install from DougBot:** Claude Code, Codex, OpenCode and the Antigravity CLI (Gemini plans), by the
   same three ways: the apps' button (`cli.install`), the setup's question, and the computers' installer with
   `--requirements opencode,antigravity`. `cliInstallsOn` says which a computer takes, sent as `cliInstalls`; protocol
   86 adds the two.
2. **For every agent of a server, in `/usr/local/bin`.** A runner that is root (system mode) used to answer
   `unsupported`. It now runs its own copy of the computers' installer with `--requirements <program>`: the script is
   in the runner, never downloaded, and a request still only names a program from the list. A person's own runner
   installs in `~/.local/bin`, as before.
3. **What is downloaded is checked.** OpenCode is pinned (`OPENCODE_INSTALL_VERSION`), its release's binary held to a
   SHA-256 in the code: its own installer brings only version 1 and edits the shell's files. The Antigravity CLI comes
   from Google's installer, which checks it against Google's manifest, run in a home that is thrown away.
4. **The Antigravity CLI can run its commands there.** Where AppArmor holds user namespaces (Ubuntu 23.10 and newer)
   its terminal sandbox can't start, it asks before every command and the turn ends with no answer. `--requirements
   antigravity` adds a profile for `agy` alone (`AGY_PROFILE`), also over one already installed; the system's
   restriction stays on.
5. **An older runner gets a command, not a dead end.** The server's own computer keeps the runner it was set up with
   (doug-0164 leaves services out), so the button can't reach one set up before this. There the screen shows the line
   to paste in the server's terminal (`serverCliCommand`), served by the server itself and so always current.
6. **The update command finds its folder.** Docker keeps the folder each compose container was started from:
   `UPDATE_COMMAND` goes there first, from any folder, and the words beside it name the usual ones.

## Consequences

- A new OpenCode version is a change here: the version and its eight sums, together.
- Windows has an installer only for Claude Code and OpenCode (addendum); the others are installed by hand there.
- The server's own runner still updates only when its installer runs again.

## Addendum, 2026-12-21: OpenCode on Windows

Someone with OpenCode's window app on their PC read "OpenCode isn't on this computer" with nothing but "check again":
agents run the terminal version, a separate install, and Windows had no installer for it here.

- A Windows runner installs OpenCode from protocol 91 on (`CLI_INSTALL_WINDOWS_OPENCODE_PROTOCOL`): the same pinned
  release, its archive held to a SHA-256 in the code, into the person's `.local\bin` (`OPENCODE_TO_PS1`). No Node
  or administrator needed. x64 gets the `baseline` build, which every x64 processor runs. An older app there is told
  to update.
- Where the app of the same name is likely the one installed (Windows and macOS), the line says it isn't enough
  (`cliNotTheApp`), also after "check again", which is when it is needed.
