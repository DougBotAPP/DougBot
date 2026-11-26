# doug-0068: An agent as a CLI session

Status: accepted. This instance's own. 2026-11-26. Asked by the owner: "an agent is a sandbox with a pure CLI", more
assertive, never stopping midway, faster, smarter. Builds on ADR 0032 (computer brains), 0053 (run policy), 0015
(approvals), 0043 (tools on demand), 0029 (live steering), 0120 (learning), doug-0038 (parallel work) and doug-0056
(conversation sessions). Rebuilds the agent engine of an earlier single-user desktop design of this product (one
process, one SQLite file) inside this server's Postgres and multi-tenant architecture: the engine's shape is taken, its
storage and host model are not.

## Context

A computer brain here (Claude Code, Codex, the ACP CLIs) already runs on the agent's computer, resumes its CLI session,
calls our tools through the runner's MCP bridge and takes messages mid-turn. But the server still decides a lot that a
CLI does better on its own:

- **The session is guessed again every run.** `sessionFor` scans the conversation's earlier runs for a session that is
  recent (an hour), small (150k tokens) and started with the same system prompt (`promptKey`). Any edit to the
  instructions, the roster or the skills starts a new session that re-reads the whole conversation as one prompt: slow,
  costly, and the agent forgets what it did in its tools.
- **The prompt changes under the cache.** What the session's system prompt depends on is rebuilt every run; a change
  means a new system prompt and a cold cache.
- **Every tool is listed.** A run's bridge lists every tool the Tool Gateway grants (up to the cap), so the CLI's first
  rounds read a long catalog.
- **Cancel kills the process.** The CLI's session survives on disk, but its process, its warm cache and whatever it ran
  in the background go with it.
- **Learning waits for a run to end** and lives in our database only: the CLI never loads a skill the way it loads its
  own.

## Decision

Behind a per-agent switch, **`agents.cli_session`** (default off: nothing changes for any agent until someone turns it
on), the CLI owns the agent's loop and the server only delivers messages and keeps the rules.

What the server keeps, unchanged, for every call the CLI makes: tenancy (`org_id` on every row, the run's identity on
every bridge call), permissions and scopes (the Tool Gateway), the run policy (`run-policy.ts`), approvals (ADR 0015,
0173), budgets (the Model Gateway and the person's plan limit), the audit log (`tool.call` rows) and standing (holds,
suspensions). The CLI never sees a key.

### 1. The switch

`agents.cli_session` (boolean, `EXTRA_COLUMNS`). Read and set at `GET`/`PUT
/api/app/organizations/{orgId}/agents/{agentId}/cli-session` by who manages the agent (`requireAgentManager`), audited
as `agent.cli_session`. It only changes how a **computer brain** runs; an agent on an API model is not affected (its
loop is the server's, ADR 0032 §1), and a mission's main session keeps its own session rules (ADR 0029).

### 2. One long-lived session per agent and conversation

A table, `agent_cli_sessions` (`org_id`, agent, conversation: the thread root or the flat conversation's channel, brain
kind, the CLI's session id, the computer and account it lives on, turns, what it was told, state), binds a conversation
to its CLI session. `sessionFor` resumes the bound session instead of scanning runs: no idle-hour limit, no token limit
(the CLI compacts its own context, ADR 0032 §7), no new session for a changed prompt (§3). It still starts a new one
when the computer or the account changed (the session is in that folder), after "Nova sessão" (doug-0056 §3, the
binding is older than the boundary), while another run uses it (doug-0038), and for background and routine runs (each
firing is its own task). The runner keeps the process alive between turns and closes it after its idle time; the
binding then reads `unloaded` (the workers' `cliSessions` tick) and the next turn resumes it from disk.

### 3. A stable system prompt; changes go in the turn

The binding keeps the system text the session started with. Every later turn sends that same text (its cached prefix
stays warm) and puts what changed since in the turn's own input, as blocks: the instructions, the team, the skills, the
rules (each `# ` section of the system text is compared by hash with what the session was told). A section that went
away is said once ("no longer applies"). A failed turn marks them unsent, so the next turn says them again.

### 4. Few direct tools, the rest behind `tool_call`

The bridge lists a short set of direct tools (the conversation's own: `say_now`, `react`, `ask_user`, `ask_agent`,
`tell_agent`, `search_context`, `remember`, `create_artifact`, `create_issue`, `update_issue`, `send_message`,
`await_event`, plus any the run must have up front) and three discovery tools: `tool_search` (keywords to names and
short descriptions), `tool_describe` (schemas) and `tool_call` (name and arguments). `tool_call` is not a second door:
it goes through the same `invokeToolForRun` as a direct call (the live chip, the Tool Gateway's scopes, the run policy,
approvals, the audit row of the inner tool, a gated call suspending the run). Search reads the run's own list, so a
tool the run may not use is never found.

### 5. Steering and cancel are the CLI's own

Messages mid-turn already go through `brain.steer` (ADR 0029). Under the switch a cancel interrupts the turn instead of
killing the process (`interruptOnCancel` on `brain.turn`, runner protocol 68: Claude Code's `interrupt` control
request; the process and its session stay warm for the next turn). A CLI that doesn't answer the interrupt in time is
killed as before.

### 6. Learning in the background, skills as the CLI's own

After every `REVIEW_EVERY_TURNS` (20) turns of a session, or `REVIEW_IDLE_MS` (15 min) after its last turn when it had
at least 3 unreviewed turns, a `cli_session.review` job (Postgres outbox) runs the learning that a run's end runs today
(`context.learn`, ADR 0120) over the session's runs. The agent's skills reach the CLI as `SKILL.md` folders: the turn
carries them (`skills` on `brain.turn`, protocol 68) and the runner writes them into the agent's own folder
(`.claude/skills/<slug>/SKILL.md`), the only skills the locked CLI loads.

### 7. A mailbox and lanes

Under the switch every message to an agent is a **delivery** of its mailbox: the run inbox (`run-inbox.ts`) and the
outbox already are that queue, so no second queue is made. What the drain adds is the lane rule: a lane is the main
conversation or one side task; at most one turn runs per lane, at most `MAX_TASK_TURNS` (4) task lanes per agent, at
most `serverTurnSlots` turns server-wide; a delivery that can't start is held with its reason (`task-limit`,
`usage-limit`, `server-busy`) and drained when a slot frees (`cli-session/lanes.ts`, called before a run starts).

### 8. Delegation

`send_message` to another agent makes that agent's turn (a consultation, ADR 0034, with `kind` `note`); its result
comes back once to the run that sent it, even when the other agent answered nothing (an unanswered turn is relayed as
such). `await_event` parks the run on that consultation (a wait, `waits.ts`) until the answer comes.

### 9. Events and projections

Each run under the switch appends its work to `agent_work_events` (`org_id`, run, sequence, type, payload): turn
started, tool called, tool result, text, steer read, interrupted, done, failed. The projections (`agent_runs` status
and the run's steps) are written from those events in the same transaction, so the events are the source of truth
and the projections can be rebuilt from them (`projectRun`). A provider's own transcript (the CLI's session file) is
imported as events when the turn ends (`transcript_imported`).

### 10. The sandbox

Each agent's CLI runs in its own folder, as its own OS user where the runner is in system mode (ADR 0059), and its
process group is killed when it ends (the runner's `killTree`). The permission level per agent, `agents.cli_access`:

- `workspace` ("Somente a pasta"): the CLI's own tools only read and write inside the agent's folder; a command that
  leaves it goes through our approval (`plan` mode outside, ADR 0053 §3);
- `ask` ("Perguntar antes"): every change asks (`approvals_level` `always`, ADR 0173);
- `full` ("Acesso total"): the agent's own approvals level, as today.

### 11. Providers

The ACP CLIs (Gemini, OpenCode, the Antigravity CLI) already run on the runner through its ACP client
(`brain-antigravity-acp.ts`, `brain-opencode.ts`, ADR 0143). Under the switch they get the same binding, context diffs,
tool catalog and events as Claude Code; Codex's app-server likewise (`brain-codex-app.ts`).

## Where the two designs differ, and production wins

- **Storage.** The earlier design kept sessions, mailboxes and events in one local file per person. Here each is a
  Postgres table with `org_id`, every read scoped by the run's organization, every table classified for a workspace
  reset (`workspace-reset.ts`).
- **One queue.** Its mailbox was its own queue; here the outbox and the run inbox stay the only queues (ADR 0005), and
  lanes are a rule over them.
- **Tools.** Its tools ran in the desktop process with the person's own rights. Here every call, direct or through
  `tool_call`, goes through the Tool Gateway with the run's identity, scopes, policy and approvals.
- **Process model.** It held CLI processes in the app. Here they live on the agent's computer, owned by the runner; the
  server only holds the binding.
- **Sandbox.** Its permission level was the CLI's own sandbox flag. Here it maps onto the run policy and approvals, so a
  level is enforced on every brain and audited.
- **Delegation.** Its `send_message` started the other agent directly. Here it is a consultation, so the other agent's
  audience, holds and budget apply (ADR 0034).

## Consequences

- Off by default: every agent behaves as before. Turning it on for one agent changes only that agent's computer turns.
- One more read per computer turn (the binding, by its unique key) and one write after it.
- A long session's cost now depends on the CLI's own compaction instead of our 150k cut.
- An older runner ignores the new turn fields (`interruptOnCancel`, `skills`): cancel kills, skills aren't written, the
  rest works.
