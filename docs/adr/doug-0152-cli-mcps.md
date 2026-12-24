# doug-0152: The coding CLIs' own MCP servers, listed and kept per turn

Status: accepted, 2026-12-08. This instance's own. Extends ADR 0032 (its addendum of 2026-12-02 on the owner's own
servers) and ADR 0053 §3 (permission profiles).

## Context

An agent on a computer thinks through Claude Code, Codex or OpenCode, and each of those CLIs has MCP servers of its
own: Claude Code reads `~/.claude.json`, a project's `.mcp.json`, its plugins and the connectors of the Claude account
it signed in with; Codex reads `~/.codex/config.toml`; OpenCode reads `opencode.json`. People couldn't see from the
apps what their agents reach through those servers, nor turn one off for the workspace's work without editing the
files by hand, and a server added in one CLI was missing from the others.

## Decision

**Protocol 84 (`CLI_MCP_PROTOCOL`).** Three runner ops, all of the computer itself (`OP_ROUTES` `machine`, never new
work: a paused computer still answers them):

- `cli_mcp.list {check?}` answers a `CliMcpSnapshot`: per engine, whether its CLI is there, the file it reads and its
  servers, each with its source (`claude_ai`, `plugin`, `user`, `project`), transport, target and state (`connected`,
  `needs_auth`, `failed`, `unchecked`, `disabled`). With `check` the runner runs `claude mcp list`, `codex mcp list
  --json` and `opencode mcp list` (`--standalone` on OpenCode 2, whose plain list asks, and starts, its background
  service), and tries each HTTP server for 5 seconds (401 or 403: it asks to sign in). Without
  it the files are read again and the last checked states come from the runner's cache (`cli-mcp-cache.json`, 0600),
  so the page opens at once. Our own bridge (`agentes`) is never listed.
- `cli_mcp.add` writes one server into the chosen CLIs' own user files at once: `mcpServers` in `~/.claude.json`,
  `[mcp_servers.<name>]` in `~/.codex/config.toml` (every other line and comment kept), `mcp.servers` (OpenCode 2,
  as its own `mcp add --global` writes it, with no on/off field: OpenCode 2 reads `disabled: true` and drops `enabled`;
  it still reads OpenCode 1's `mcp.<name>` beside it) or `mcp` (OpenCode 1, with `enabled`) in `opencode.json`. Each file is written to a temporary file and renamed, mode 0600.
- `cli_mcp.remove` takes a `user` server out of those files. A project's, a plugin's or the account's servers are
  only listed.
- **Divergence & `cli_mcp.sync`:** while listing, the runner compares shared `user` servers across installed CLIs in
  memory (`computeCliMcpDivergences`, normalizing `http`/`sse`, header casing and trailing path slashes) and emits only
  structural diffs (`divergences`) plus ephemeral per-snapshot equivalence letters (`"A" | "B" | "C"`) for differing
  secret values (`env`, `headers`, `url_query`, redacted `args`) — never a secret value or hash. `cli_mcp.sync` copies
  a server's local config directly from `fromEngine` into `toEngines` on the computer, writing mode `0600`.

`apps/server/runner/cli-mcp.ts` holds all of it; `parseCliMcpSnapshot` checks what a runner says before the server
keeps it (enums, at most 100 servers an engine, an error cut at 400 characters, a `manageUrl` only on
`https://claude.ai/`).

**No secret leaves the computer.** A server's `env` and `headers` values are never read out, a URL loses its userinfo,
query and fragment, an argument that looks like a token reads `•••`, and an error's tokens are masked
(`sanitizeTargetUrl`, `sanitizeStdioTarget`, `sanitizeError`). The values someone types in the add form go to the
computer's file and nowhere else: the audit log names the server and the engines, never a value, and a call made
through another replica keeps only their names in its `machine_rpc` row (`rpcRequestAtRest`).

**Turned off for the workspace, per turn.** `machines.cli_mcp_disabled` keeps, per engine, the ids turned off from the
apps, and `machines.cli_mcp_snapshot` the last list (`EXTRA_COLUMNS`). Turning one off never edits the computer's
files: the person's own use of the CLI is theirs. A `brain.turn` of the `work` profile carries `cliMcp {enabled,
disabled}` (`cliMcpPolicyForTurn`) to a runner at protocol 84 once the computer has been listed or something was
turned off, never to a `chat` or `plan` turn nor to a sign-in several agents share:

- Claude Code loads the owner's servers (no `--strict-mcp-config`, `--setting-sources user`), with the turned-off ones
  in `--disallowedTools` (`mcp__<name>__*`, `mcp__claude_ai_<name>__*`, `mcp__plugin_<plugin>_<server>__*`), the
  project's in `disabledMcpjsonServers`, and `ENABLE_CLAUDEAI_MCP_SERVERS=false` when every account connector is off.
  The policy is part of the live process's signature: a change starts the CLI again, resumed, at the next turn.
- Codex gets `-c mcp_servers.<name>.enabled=false` for each, on `codex exec` and on the app-server (whose signature
  holds the list). Codex splits a `-c` path on every dot and reads no quotes in it, so a name with a dot goes in one
  inline table, `-c mcp_servers={"acme.api"={enabled=false}}`, which Codex merges into its file's servers; it goes
  before our bridge's own overrides, which it would replace if set after them. Only servers the turn's Codex home
  still defines are named: an override for one it doesn't have makes Codex refuse its whole config (`invalid
  transport`), as Codex 0.172 does.
- OpenCode gets the enabled servers of its config through ACP's `mcpServers` beside our bridge.

**Who may do what.** Reading: anyone who may read the workspace. Turning one off: the person who connected the
computer, or an administrator (`configure` or `manage_connectors`): taking power away is always safe. Turning one on:
the person who connected it, or an administrator on the workspace's computers (`host`, `managed`, or marked the workspace's).
Adding and removing write a person's own files: only the person who connected the computer, or an administrator
(`configure`) on the server's own computer (`host`, nobody's); never the workspace's managed computer. In system mode
(each agent its own OS user) the list says `system_mode` and writes are refused: the agents' homes aren't the owner's.

## Consequences

- An older runner keeps loading what it loaded before, and nothing about it is listed: the apps say to update it.
- A server turned off in the apps still works when the person uses the CLI themselves.
- A new CLI joins by adding its engine to `CLI_MCP_ENGINES`, a reader, a writer and its per-turn switch.

## Addendum of 2026-12-22: the first turn doesn't wait for them

Claude Code holds a session's first turn until every server that isn't in `--mcp-config` has answered or refused, up to
`MCP_TIMEOUT` (30 s), when `--mcp-config` names one that runs as a process, as our bridge does. Once a computer had
been listed, its work turns loaded the owner's own servers, the account's plugins among them, and waited for all of
them: on one computer whose account has 24 plugins, a cold start went from a median of 0.44 s to 2.8 s, and one in four
took 4.8 s or more. Agents used those servers in 0.6% of the runs.

- The runner starts Claude Code with `CLAUDE_CODE_MCP_STARTUP_WAIT_MS=0` whenever it loads the computer's own servers
  (no `--strict-mcp-config`). They go on connecting behind the turn, and `ToolSearch` waits for the one a call needs.
  A value the computer's owner set stays. Claude Code before 2.1.274 ignores the variable and waits as it did.
- Our bridge is waited for in every case: Claude Code never skips the server that answers the permission prompts.

Measured with the CLI itself (2.1.354) and those 24 plugins, four sessions each way: ready after 2.5 s before and 0.16 s
now, first words after 3.1 s and 0.8 s, and a first prompt of 52,200 tokens and 30,800, since tools that haven't
connected yet aren't listed. With a server that takes four seconds and a question only its tool answers, the answer was
right in all 12 sessions, six each way; the whole turn took 6.7 s before and 5.8 s now on Opus, 6.0 s and 8.0 s on
Sonnet, the one case measured where waiting first was faster.

## Addendum 2026-12-23: a tool of the person's own server that wanted a confirmation

Codex asks before running a tool its server doesn't mark as only reading, unless its settings allow it. It asks by `mcpServer/elicitation/request`, which no screen of DougBot shows, and once that is refused it tells the model "user rejected MCP tool call": agents told people they had refused what nobody had asked them.

- The runner still refuses it, and first tells the running turn what happened (`turn/steer`): the call didn't run, nobody rejected it, and what the person can do (connect the server to DougBot as a connector, which asks in the chat, or allow its tools with `default_tools_approval_mode`). `unaskedElicitation` and `unaskedToolCall` in `brain-codex-app.ts`; Claude Code's turns were told the same already.
- Where Codex asks nothing (`never`) and fails the call itself, the model is told the same.
- Nothing is allowed on its own: which of a person's own tools run unasked stays their choice, made in their settings.
- DougBot's own bridge isn't touched by this: its tools reach the server's rules and the approval card.
