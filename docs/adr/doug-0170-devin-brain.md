# doug-0170: Devin as a computer brain

Status: accepted (2026-12-10). This instance's own; follows ADR 0032 (computer brains), ADR 0041 and 0059 (accounts on
computers) and ADR 0132 (OpenCode over the Agent Client Protocol).

## Context

People who pay for Devin (Cognition's plan, which Windsurf's plans include) had no way to use it: an agent thought
only with Claude, ChatGPT, Gemini, Grok, Cursor, OpenCode or an API key (issue #568). Devin ships a CLI, `devin`
(docs.devin.ai/cli), that signs in to the person's plan, lists the plan's models (`devin models list`), and speaks
the Agent Client Protocol (`devin acp`), the same protocol OpenCode's turns already run on.

## Decision

1. **A brain of its own, `devin`** (`BrainKind`, `AccountKind`, runner protocol 85, `DEVIN_PROTOCOL`). The runner
   reports `devin --version` (`hello.executors.devin`) and, from its signed-in accounts, the models they list;
   `access.tools.devin` is its switch, following Codex's on a runner that stored none, like every CLI after Codex.
2. **Always an account, never the computer's own sign-in.** A Devin turn needs a Devin account added for the agent;
   without one it says so (`not_logged_in`). Each account's folder is Devin's data folder (`XDG_DATA_HOME`) and holds
   its config, cache and state folders, so two accounts never share a sign-in and the person's own Devin config, MCP
   servers and rules are never read. Signing in is `devin auth login --force-manual-token-flow` in a terminal of the
   runner's: the app opens Devin's page, the person pastes the token it shows, the runner types it in. Where each agent
   is its own OS user (system mode) a sign-in is one agent's, as Cursor's and OpenCode's are: Devin's CLI has no token a
   root process could keep and lend.
3. **A turn is one `devin acp --process-model in-process` process** (`apps/server/runner/brain-devin.ts`), never
   Devin's background daemon, which every `devin` on a computer shares. Our MCP bridge goes with each session
   (`mcpServers`). A stored session is loaded (`session/load`), a lost one starts again with the engine's context
   leading its first prompt. `--model` takes the agent's model, an id or one of Devin's family names (`opus`, `swe`…);
   none runs the account's default.
4. **Permissions by session mode** (ADR 0053 §3). `work` runs in `bypass` and allows every permission request; `plan`
   in `ask`, its config denying edits and commands, and only our bridge's calls allowed; the team's right hand (`chat`)
   in `ask` in an empty folder, its config denying Devin's own tools and subagents, and stopped at the first tool that
   isn't our bridge's. The config is written into the account's folder before each turn, with self-update off.
5. **Usage is the person's plan** (`source: "plan"`), never the workspace's budget. A plan out of credits is
   `plan_limit`. Devin's turns can't be steered: messages sent mid-turn wait for its end.
6. **Not sandboxed.** Devin's CLI has no sandbox of its own: its commands run as the runner's user, in the runner's
   box where there is one (doug-0080, 0108), like Claude Code's.

## Consequences

- Devin shows in Connect an AI, the agent's AI picker, the computer's tools and the desktop app's tools on every app.
- A computer needs the CLI installed by its owner (`curl -fsSL https://cli.devin.ai/install.sh | bash`).
- Checked against the real CLI before shipping: `devin acp` answers `initialize` and `session/new` with the modes
  `accept-edits`, `smart`, `ask`, `plan` and `bypass` and a `model` option. Not checked: a signed-in turn end to end, the
  exact words of the plan's limit, and `models list`'s JSON; the runner reads the last one tolerantly and the limit by
  several wordings. Whoever first connects a Devin plan confirms them and fixes what differs.
