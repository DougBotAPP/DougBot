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

**The north star: intelligent, pure, proactive** (the owner's words: "inteligente, puro e proativo"). It decides what
the switch keeps of the server's run pipeline:

- **Intelligent**: the CLI's own reasoning and loop. Under the switch no judge second-guesses a reply (the
  follow-through, ask and wording judges of ADR 0097 are off); the code's bounds (the step limit, a run going in
  circles, a reply with no words, a decision owed) stay as safety nets, and the judge only reads a reply that may ask
  for a secret in the chat (§5).
- **Pure**: a plain CLI session with minimal injected scaffolding: one stable system prompt, changes as short updates
  in the turn (§3), few tools up front (§4).
- **Proactive**: it carries a task to the end in its own loop, and follows up on its own with what the server already
  has for that: waits that wake it (§8), routines, the background review (§6).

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

The bridge lists a short set of direct tools (the conversation's own, `DIRECT_TOOLS` in `cli-session/tool-catalog.ts`:
`say_now`, `react`, `pass`, `ask_user`, `ask_choices`, `ask_agent`, `tell_agent`, `hand_off`, `post_message`,
`search_context`, `remember`, `load_skill`, `create_artifact`, `create_issue`, `update_issue`, `request_secret`,
`request_approval`, Claude Code's `permission_prompt`; `send_message` and `await_event` of §8; any the run must have up
front) and three discovery tools: `tool_search` (keywords to names and
short descriptions), `tool_describe` (schemas) and `tool_call` (name and arguments). `tool_call` is not a second door:
it goes through the same `invokeToolForRun` as a direct call (the live chip, the Tool Gateway's scopes, the run policy,
approvals, the audit row of the inner tool, a gated call suspending the run). Search reads the run's own list, so a
tool the run may not use is never found.

### 5. Steering and cancel are the CLI's own

Messages mid-turn already go through `brain.steer` (ADR 0029). Under the switch a cancel interrupts the turn instead of
killing the process (`interruptOnCancel` on `brain.turn`, runner protocol 68: Claude Code's `interrupt` control
request; the process and its session stay warm for the next turn). A CLI that doesn't answer the interrupt within
`INTERRUPT_WAIT_MS` (5 s) is killed as before. Codex (`turn/interrupt`) and the ACP CLIs (`session/cancel`) already
cancel this way.

The turn ends when the CLI says it is done (the north star above): `decideTurnEnd` gets no verdict, no wording rules
and no ask judgment for a CLI session's conversation turn, except the verdict on a reply whose words may ask for a
secret (`SECRET_WORDS` in `executor.ts`), so a key is still never asked for in the chat.

### 6. Learning in the background, skills as the CLI's own

After every `REVIEW_EVERY_TURNS` (20) turns of a session, or `REVIEW_IDLE_MS` (15 min) after its last turn when it had
at least 3 unreviewed turns, a `cli_session.review` job (Postgres outbox) runs the learning that a run's end runs today
(`context.learn`, ADR 0120) over the session's latest runs, under the same dedupe key as a run's end, so no run is
learned twice. The agent's enabled skills reach the CLI as `SKILL.md` folders: the turn carries them (`skills` on
`brain.turn`, protocol 68) and the runner writes them as a plugin it owns (`<brains>/skills/<agent>/skills/<slug>/SKILL.md`,
`apps/server/runner/cli-skills.ts`), outside the agent's folder so nothing the agent writes there loads, and starts
Claude Code with `--plugin-dir` and its `Skill` tool. A work turn only, never a chat or delegated one.

### 7. A mailbox and lanes

Under the switch every message to an agent is a **delivery** of its mailbox: the run inbox (`run-inbox.ts`) and the
outbox already are that queue, so no second queue is made. What the drain adds is the lane rule: a lane is the main
conversation or one side task; at most one turn runs per lane, at most `MAX_TASK_TURNS` (4) task lanes per agent, at
most `CLI_TURN_SLOTS` (64) CLI-session turns at work on the server; a delivery that can't start stays queued with its
reason on its trail (a `context` step `heldLane`: `task-limit`, `server-busy`) and looks again every `LANE_RETRY_MS`
(5 s), so it starts as soon as a slot frees (`holdForLane` in `cli-session/lanes.ts`, first thing `executeRun` does). A
plan at its limit (`usage-limit`) keeps the usage wait the executor always had. The main conversation's one turn at a
time is `startOrJoinRun`'s (doug-0038).

### 8. Delegation

`send_message` to another agent makes that agent's turn: it is `ask_agent` when it expects a reply and `tell_agent`
when it hands work over (a consultation, ADR 0034), through the same `invokeToolForRun` path; the result comes back
once to the run that sent it, even when the other agent answered nothing or failed (`onConsultedRunFinished`).
`await_event` reads the run's own consultations (pending and settled); waiting is ending the turn, and each answer
wakes the run (`wakesLater`), as an asynchronous `ask_agent` always has (`cli-session/delegation.ts`).

### 9. Events and projections

Each turn of a bound session appends its work to `agent_work_events` (`org_id`, agent, run, sequence, type, payload)
as the CLI's stream reaches the engine (`recordedBrain`): turn started, tool started and called, steered message
read, plan, usage, stalled, done, failed, interrupted. `projectRun` folds a run's events into its state. The run's row
and steps are still written as before, because every app, the operator API and the other features read them: they
are the projections, checked against the log in the tests, and can be rebuilt from it. Not done yet: importing the
CLI's own transcript file from the computer (it needs a runner op), and writing the projections from the events alone.

### 10. The sandbox

Each agent's CLI runs in its own folder, as its own OS user where the runner is in system mode (ADR 0059), and its
process group is killed when it ends (the runner's `killTree`). The permission level per agent, `agents.cli_access`:

- `workspace` ("Somente a pasta"): its own folder and tools, and a sensitive action always asks, even for an agent set
  to "Nunca perguntar" (its level read as `risky`);
- `ask` ("Perguntar antes"): every change asks (`always`, ADR 0173);
- `full` ("Acesso total"): the agent's own approvals level, as today.

The level is applied in `approvalsLevelOf` (`cliApprovalsLevel`), the one read of the Tool Gateway, the run policy and
the computer turn's `permissions.asks`, so it holds on every brain and every call is audited as before. It is set with
the switch (`PUT …/cli-session` `{ access }`).

### 11. Providers

The ACP CLIs (OpenCode, the Antigravity CLI for Gemini) already run on the runner through its ACP client (`acp.ts`,
`brain-opencode.ts`, `brain-antigravity-acp.ts`, ADR 0143), and Codex through its app-server (`brain-codex-app.ts`).
The binding, the context updates, the tool catalog, the lanes, delegation, the work log and the access level are the
engine's, so a CLI session on any of them gets them as Claude Code does (`cli-session-providers.test.ts`). Skills as
`SKILL.md` and the interrupt flag are Claude Code's; the others cancel natively. The earlier design's other ACP
flavors (Kimi, Cline and the rest) are not added here.

### 12. A lean context, measured

A read-only comparison of production's richest agent with its rebuild in the lab (docs/agent-anatomy-lab-vs-prod.md:
427–439 tool schemas and 96–112k characters of system text per run against the lab's 14 tools and 26.6k; its own
memory mostly absent; instructions that only grow; a model picked per turn; several judges per run; 125 skills in the
prompt) sets what the switch changes, each measured in `cli-session-lean.test.ts`:

- **Tools**: the direct set and the discovery trio of §4 (at most ~25 listed), never the gateway's whole list.
- **System text under `SYSTEM_BUDGET` (30k) and stable per session** (`leanSystem` in `cli-session/lean.ts`): the
  agent's own instructions, its essential memory, "How you work", "How you resolve", the organization, the rules
  people gave it, where it is and how to reply come first; the product's other sections as room allows, in their own
  order; the skills menu, team memory and the per-turn team and task lists are left out (the CLI lists its own
  skills, the rest the agent asks for). §3 keeps it the same for the session and sends what changed.
- **Essential memory every session** (`essentialMemory`): the agent's own active items, pinned first, then the most
  used and the newest, whole, up to 8,000 characters; only what this conversation may read (an item tied to channels
  only there, never a person's own items). Anything else is the agent's own `search_context` (a direct tool); "# This
  turn" no longer carries what a search on the trigger found, nor the one-run-in-ten holdout.
- **Instructions the agent edits in place** (`edit_instructions`, `cli-session/instructions.ts`): one exact edit or
  one line added, only for a person who may edit the agent (ADR 0085 addendum), audited as `agent.instructions_edited`
  with the text before and after, undone with `POST …/agents/{agentId}/instructions/undo`. No "## Learned" line is
  proposed for a CLI session's instructions (`proposeFromItem`).
- **One model per agent**: "Automático" asks no judge; a CLI session thinks with the large tier at high effort every
  turn (`CLI_SESSION_CHOICE`); stand-ins still take over only for a limit or a provider's error.
- **Judges off except safety nets**: no model judge, tool-group judge, quick acknowledgement, status-line judge or
  media judge; the continuation verdict only on a reply that may ask for a secret (§5). The router still decides who
  answers in a channel. A CLI session's run measured in the tests makes no judge call.
- **Native skills of the agent's job** (`jobSkills`): the ones it made, then those used, at most 20, written as
  `SKILL.md` folders (§6); an unused skill stays out of the CLI and a `load_skill` away.
- **Memory review**: §6's review queues the run-end learning over the session's runs in one batch when due; the lab's
  single reviewer with its rules (facts only, rules to the instructions, how-tos to skills, merge or forget before
  adding) and a pass over the existing items are not done yet.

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
- **Events.** Its event log was the only record. Here the run's row and steps stay written as before, since every app,
  the operator API and the other features read them; the log sits beside them.
- **Skills.** It wrote skills into the CLI's own folder. Here they go in a plugin the runner owns, outside the agent's
  folder, so the agent can't plant a skill or a hook that loads.
- **Prompt scaffolding.** It sent memory, teammates and instruction files as diff blocks. Here the whole system text is
  compared by section, since this server's context has more sections (the workspace, the rules, the wiki), and memory
  found for the trigger stays in "# This turn" as before.

## Consequences

- Off by default: every agent behaves as before. Turning it on for one agent changes only that agent's computer turns.
- One more read per computer turn (the binding, by its unique key) and one write after it; the bridge reads the
  switch (one row by primary key) on every tool list and call, for every agent.
- A long session's cost now depends on the CLI's own compaction instead of our 150k cut.
- An older runner ignores the new turn fields (`interruptOnCancel`, `skills`): cancel kills, skills aren't written, the
  rest works.

## Future work: an orchestrator in the backend

The owner wants to evaluate an orchestrator like the coding tools have: an architect agent splits a complex task,
hands the parts to child agents of any provider and model, each in its own sandbox, steers them while they work and
collects their results. Nothing of it is built here, but §7 and §8 are kept open for it:

- **A child is addressable by id.** Every delegation is an `agent_consultations` row with its own id and the run that
  answers it (`target_run_id`), so a parent can name, read and wait on each child (`await_event` already lists them).
- **The parent link is stored.** The consultation keeps the asking run (`asker_run_id`) and the chain (`chain`); a
  child's result comes back once to its parent, an unanswered or failed one included (`onConsultedRunFinished`).
- **A child is steerable and cancellable.** It is an ordinary run: a message reaches it mid-turn through the same path
  as a person's (`afterSteered`, the CLI's own steer), and a stop is `cancelRun`, an interrupt under the switch (§5).
  What is missing is a parent's tool for both (`steer_child`, `cancel_child`), checked against the stored link.
- **Any provider and model, isolated.** A child is an agent with its own brain, model, folder and OS user (§10, §11);
  a per-task model would be a field on the delegation, never a judge's pick (§12).
- **Lanes bound the fan-out.** A child's run is a side task of its agent (§7): `MAX_TASK_TURNS` and the server's
  slots apply, and a held child says why.

An orchestrator built on this gets its own ADR: who may start one, how its children's budgets add up, and how a
person sees and stops the whole tree.

## How to try it

`PUT /api/app/organizations/{orgId}/agents/{agentId}/cli-session` with `{ "on": true }` (and `"access"` if wanted) as
someone who manages the agent; the agent needs a computer brain (Claude Code, Codex, OpenCode or the Antigravity CLI)
on a connected computer. The interrupt and the skills need runner protocol 68; an older runner runs the rest.
`{ "on": false }` puts the agent back on the default path: the bindings stay and are simply not read.
