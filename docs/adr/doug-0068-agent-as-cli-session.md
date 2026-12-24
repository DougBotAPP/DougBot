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
  one line added, only for a person who may edit the agent (ADR 0085 addendum), audited as `agent.instructions_changed`
  with the text before and after, undone with `POST …/agents/{agentId}/instructions/undo`. No "## Learned" line is
  proposed for a CLI session's instructions (`proposeFromItem`).
- **One model per agent**: "Automático" asks no judge; a CLI session thinks with the large tier at one effort every turn
  (`pinnedPlanChoice`, docs/adr/doug-0093-stable-cli-session.md); stand-ins still take over only for a limit or a
  provider's error.
- **Judges off except safety nets**: no model judge, tool-group judge, quick acknowledgement, status-line judge or
  media judge; the continuation verdict only on a reply that may ask for a secret (§5). The router still decides who
  answers in a channel. A CLI session's run measured in the tests makes no judge call.
- **Native skills of the agent's job** (`jobSkills`): the ones it made, then those used, at most 20, written as
  `SKILL.md` folders (§6); an unused skill stays out of the CLI and a `load_skill` away.
- **Memory review**: §6's review queues the run-end learning over the session's runs in one batch when due; the lab's
  single reviewer with its rules (facts only, rules to the instructions, how-tos to skills, merge or forget before
  adding) and a pass over the existing items are not done yet.

## Addendum 2026-11-26: the whole ecosystem, the phone included

Asked by the owner: the same architecture for every surface that makes an agent work, not only chat, and end to end
on the phone.

### One CLI session per piece of work

Every surface already puts its work in a conversation of its own, and a session is bound per conversation (§2). What
the switch adds (`pieceOf` in `cli-session/pieces.ts`, read by `sessionFor`) is a binding to the **piece** where the
conversation alone isn't enough:

- **a task** (`meta.issueId`, `run.issue_id`, or the task whose room or thread the run is in): one session for the
  task, whichever of its conversations a follow-up lands in. Portal changes go through the task (a client's request
  to adjust puts the task back to work, `announcePortalStages` → `askAgentToImplement`), so they resume it too;
- **a file**: one session per live file, through the file's own channel;
- **a routine** (`meta.routineBrief`, or `meta.routine` when it calls the agent in a conversation): one session for
  all its firings, its background runs included, which never bound before (each firing started fresh and re-read
  everything; the CLI now compacts its own context, §2). Webhooks, mail, Frame.io, widget refreshes and the ronda are
  routines, so the same;
- **anything else**: its conversation, as in §2: a review decision lands in the thread the work was sent from, a
  WhatsApp member's message in their conversation with the agent, a block's reply or a sector card's "ask" where the
  block is, a consultation in the two agents' DM, a notice (a wait's result, a hand-off's report) in the conversation
  that waits for it, so it resumes the session that asked.

The piece's own words are the turn's input as before (the trigger: "issue_work_start", the review decision, the
routine's brief, the notice), and its result goes back through the tools it always used (`update_issue`,
`comment_issue`, `send_for_review`, `portal_card`/`portal_work`, `hand_off`, `update_widget`, the relayed WhatsApp
reply), now reached through `tool_call` and checked the same way. A task's run is a side lane (§7: `issue_id`).

### Exceptions, and why

- **WhatsApp's reply to an outside contact** (`answerWhatsAppChat`, docs/adr/doug-0002-whatsapp-agent.md) stays a
  single model call without tools and without a run: it answers a stranger in seconds, may do nothing in the
  workspace, and a CLI session (a computer turn, tools, a session) would be slower and give it powers it must not have.
- **The router** still decides who answers in a channel (§12): a cheap fixed call before any session.
- **A reminder routine** posts its line with no run; **the Portal's notices to a client** (email, WhatsApp) and
  **a client's notes into a review round** go to people, not agents; **the operator's review** is read only.
- **A mission's** main session keeps its own rules (§1), its `request_review` resuming the paused run as before.
- **An older app's "ask about this file"** lands in the agent's DM and stays that conversation's session.

### The audit

Where a row's test is a general one (`cli-session-bindings`, `cli-session-delegation`), the path is the plain
conversation one that test covers; the surface itself has no test of its own under the switch yet.

| Surface | Trigger today | Under the switch | Test |
| --- | --- | --- | --- |
| Chat (DM, channel, thread) | message → `startOrJoinRun` | the conversation's session (§2) | `cli-session-bindings` |
| Task: "ask agent", comment, portal adjustment | `askAgentToImplement` / `postInConversation` in the task's conversation | the task's session, in its room or thread | `cli-session-pieces` (task) |
| Portal: unowned or stalled post | owner ↔ right hand DM (`meta.portalUnowned`) | that DM's session | `cli-session-bindings` |
| Review decision | `decideVideoReview` → message `@agent` in the review's thread | that thread's session | `cli-session-bindings` |
| Live file | message in the file's channel | the file's session | not covered by a test yet |
| Routine, webhook, mail, Frame.io, widget, ronda | background run in the routine's room | the routine's session, every firing | `cli-session-pieces` (routine) |
| Routine report, consultation answer, wait result, follow-up, GitHub, phone call report | notice into the waiting conversation | that conversation's session | `cli-session-delegation` |
| `ask_agent` / `tell_agent` / `send_message` | message in the two agents' DM | that DM's session; result back once | `cli-session-delegation` |
| Block reply, sector card "ask" | message where the block is | that conversation's session | `cli-session-bindings` |
| WhatsApp member / team Doug | relayed into the member ↔ agent DM | that DM's session; reply mirrored back | `cli-session-bindings` |
| WhatsApp outside contact | `answerWhatsAppChat`, no run | unchanged (exception above) | existing WhatsApp tests |
| Phone: send, thread reply | `POST …/messages` → `postPersonMessage` | unchanged API; the piece's session | `cli-session-bindings` |
| Phone: message mid-run, "Parar e mandar" | `meta.steeredRunIds` → `afterSteered` → `brain.steer` | unchanged (the CLI's own steer) | `live-steer`, client `steer` |
| Phone: stop | `POST /runs/{id}/cancel` → `cancelRun` | the CLI's interrupt, process kept (§5) | runner `brain` (interruptOnCancel) |
| Phone: "Nova sessão", sessions list | `POST/GET …/sessions` | unchanged; a boundary starts a new CLI session (§2) | `cli-session-bindings` |
| Phone: approval and question cards | `POST /approvals/{id}/…`, `/questions/{id}/answer` | unchanged: `tool_call` reaches the same gateway approvals | `cli-session-tool-catalog` |
| Phone: Review, Portal, Tasks, WhatsApp screens | their routes | unchanged; the agent work they start follows the rows above | rows above |
| Phone: push that opens a place | `PUSH_PLACE_KEYS` → `readPushData` → `hrefForPush` | unchanged: it opens the conversation, whose session the piece owns; widget and board ids now kept (they were dropped) | mobile `lib` (push payload) |
| Phone: reply written live, step chips | `agent.draft`, `agent.step`, `agent.tool` | the same events as off; a catalog call shows as the tool it called, searches and waits not at all | `cli-session-phone` |
| Phone and web: words for a step, audit rows | `toolActivity`, `auditPhrase` | the session's own tools worded (`send_message`, `await_event`, `edit_instructions`, the discovery trio); audit actions renamed to known verbs (`agent.instructions_changed`, `agent.instructions_restored`, `agent.cli_session_changed`) | client `cli-session-contract` |

## Addendum 2026-11-27: complete

### Every surface tested

Each row of the audit above that had only a general test now has its own under the switch
(`packages/engine/test/cli-session-surfaces.test.ts`): a live file's conversation (bound to the file, resumed by the
next message), a review decision (the thread the work was sent from, resumed by the next decision), the Portal (a
client's change through the portal tick to the task, resumed by the next change), a block's reply (where the block
is), a WhatsApp team member (their DM with the agent, through the real reply job) and a notice (a wait's result
resumes the session that waited). A sector card's "ask" button is covered by the block's path it shares.

### A push opens the session its message belongs to

A push about a message of an earlier session of its conversation carries that session (`sessionId`, `first` for the
conversation's first one; `earlierSessionOf` in `conversation-sessions.ts`, which also places the late reply of a run
held from the session before). The phone opens the conversation with that session over it, read only, at the
message (`?session=`, `SessionAtMessageSheet`, the late reply's sheet made general); the web the same
(`?session=` on the channel's page, `SessionAtMessage`). A message of the current session carries none and opens as
before. The CLI session itself isn't a place people open: it is the conversation's, whose sessions these are.

### A workspace with no computer of its own

`MACHINE_PROVISIONING=server`: the server starts each workspace's computer on its own host, so the CLI engine works
without the customer's computer. It reuses the provisioning of `external` (the same requests, the workspace's
managed computer, a single-use code, ready on its first hello) and the same runner and protocol people install: a
`SandboxLauncher` (`packages/adapters/src/sandbox-launcher.ts`) pairs `SERVER_SANDBOX_RUNNER` with the code from a
private file (`pair --enroll-file`, never an argument) and keeps `start` running, each workspace in its own folder
under `SERVER_SANDBOX_DIR` (mode 700). The runner then gives each agent its own folder and, when it runs as root on
Linux, its own OS user (system mode, ADR 0059), and kills each turn's process group, as on any computer. The
workers' `serverSandboxes` tick (`provisionServerSandboxes`) starts what is waiting and starts again a runner that
exited before saying hello, with a new code. It can't be set with `HOST_COMPUTER_TOKEN`. Where production and the
earlier design differ: the earlier design ran its agents' CLIs inside its own process; here they stay behind the
runner protocol, so a server sandbox and a person's computer are the same to the engine.

### New agents as CLI sessions, when the server says so

`CLI_SESSION_DEFAULT=on` makes an agent made from then on start with the switch on, unless its workspace turned that
off (`organization_settings.cli_session_default` false, `PUT …/cli-session-default` by who manages agents, audited).
Off by default: nothing changes on a server until its operator sets it. Existing agents never change.

### A one-time cleanup

`reviewAgentMemory` (`POST …/agents/{agentId}/memory-review`): the agent's active memory read in one batch by a
model with the reviewer's rules (facts only; a lasting rule belongs in the instructions, a how-to in a skill; merge
duplicates; archive the stale, the contradicted and the one-off; ids checked, each used once). A dry run by default;
applied, it archives (never deletes) and merges, audited as `agent.memory_reviewed`, and returns the rules and
how-tos as suggestions for the instructions and the skills. `pauseDuplicateRoutines`
(`POST …/routines/duplicates`): routines of one agent with the same prompt, target and trigger; applied, all but
the oldest are paused (`duplicate`). Both are tools for an operator or a manager; nothing runs them on its own.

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

## Addendum 2026-12-03: visual research, protected instructions & skills parity

A forensic audit against direct Claude Code sessions identified five pipeline regressions in CLI-session and runner tool delivery that degraded multi-modal research and creative deliverables (such as HTML/PDF moodboards):

1. **Protected instruction & house-skill delivery**: Agent instructions with internal `# ` headings were split by `contextSections`, leaving body sections unprotected in `leanSystem`. `demoteEmbeddedH1` now shifts embedded H1 headings (outside fenced code blocks) to `## `, `agentInstructions` joins workspace additions with `## Added by this workspace`, `leanSystem` truncates rather than dropping rank-0 instructions if budget is tight, and `jobSkills` resolves protected house skill bodies via `skillBodyOf` without requiring `useCount > 0`.
2. **Deliverable depth & PDF generation**: `# Chat format` replaces the blanket brevity rule with task-matched length, agents-DM Work instructions retain full findings/links/observations/artifact IDs in `Result`, `ask_agent` / `tell_agent` raise limits to 16,000 chars with optional `artifact_ids`, and PDF guidance directs visual/moodboard layouts to styled HTML printed via headless Chrome + `upload_file`.
3. **Research & visual tools upfront**: `DIRECT_TOOLS` and `ALWAYS_LOADED` now expose `image_search`, `browser_open`, `browser_do`, `browser_read`, `browser_screenshot`, `web_task` (and `run_code`, `create_artifact`, `upload_file` in `ALWAYS_LOADED`), `BRAIN_BUILTIN_TOOLS` enables `TodoWrite`, `Skill`, `Task`, and `Agent` (with `claudePermissionSettings` allowing them and deduplicating `Skill`), non-`cliSession` `claude_code` work turns receive resolved `jobSkills` as `--plugin-dir` skills, delegated turns preserve `# Available skills` in `system.txt` when omitted, and `searchTools` supports PT-BR ↔ EN synonyms.
4. **Media extraction & visual browser screenshots**: `web_fetch` (`extractPageMedia`) extracts deduplicated image/video URLs from HTML pages, `image_search` clearly flags Wikimedia-only fallback when Brave/SearXNG keys are unset, `web_task` favors complete gathering before finishing, and `browser_screenshot` attaches JPEG previews (`images`) for the model on protocol ≥ 17 (including shared signed-in browser profiles, with optional Drive persistence when `share: true`).

An orchestrator built on this gets its own ADR: who may start one, how its children's budgets add up, and how a
person sees and stops the whole tree.

## How to try it

`PUT /api/app/organizations/{orgId}/agents/{agentId}/cli-session` with `{ "on": true }` (and `"access"` if wanted) as
someone who manages the agent; the agent needs a computer brain (Claude Code, Codex, OpenCode or the Antigravity CLI)
on a connected computer. The interrupt and the skills need runner protocol 68; an older runner runs the rest.
`{ "on": false }` puts the agent back on the default path: the bindings stay and are simply not read.

## Addendum 2026-11-30: the network up front

`run_code`, `web_search` and `web_fetch` join `DIRECT_TOOLS`. Antigravity's and Codex's own terminal runs in a sandbox
with no network, and their notes send the model to `run_code` by name (`AGY_SANDBOX_NOTE`); behind `tool_call` the
model never saw it and answered "no network" on a plain download. Measured on production the same day, the same three
checkable tasks (code, a download, a workspace task) on four agents, each in a new session: an Antigravity agent failed
the download with the switch on and the tool behind the catalog.

## Addendum 2026-12-01: delivering files, as the lab does

`upload_file` joins `DIRECT_TOOLS`, and every CLI session's lean system carries `DELIVERY_RULE` ("# Delivering files",
kept among the first sections): a file the agent makes on its computer reaches the person only when it is attached, never
as a path or as its content pasted in the reply. The lab has the same rule in its developer instructions, with its
attach tool listed directly. Measured on production and the lab the same day with Gemini 4 Hydrogen (high), the same
five long tasks in two rounds, each in a new session, and two blind judges: the scores matched on four tasks, but on the
script task production's agent wrote and tested the script in its own terminal, then pasted the code and named a path
in its folder (6.5 against the lab's 8.8), with `upload_file` behind `tool_call` and no rule asking for it.

## Addendum 2026-12-05: a routine's firing starts its own session

Asked by the owner: a faster DougBot, with nothing broken. The addendum of 2026-11-26 gave a routine one session for all
its firings. Measured on production (sizes and times only): one agent's routine every 15 minutes resumed the same
session, read about 600k tokens a turn (213k a call on average, 466k at its peak, growing ~1.6k a firing), ~68 million
tokens a day, 30% of all the input, and each call took ~5 s against ~3.4 s under 60k.

**Decision.** A routine's firing (its brief, `meta.routineBrief`, or a routine calling the agent in a conversation,
`meta.routine`) binds a **new** session every time (`routineFiringSession` in `brains/select.ts`). It stays bound to the
routine, so its turns keep the lean system text, the skills and the event log (`cliSessionTurn` needs a binding), and
the binding follows the latest firing. The brief already carries what a firing needs (the routine's prompt, its state
and its delivery, `routine-brief.ts`, `routine-room.ts`, ADR 0053), and the new session's first turn gets the routine's
short handoff (`renderRoutineHandoff`). A pause of the same run (an approval, an answer) still resumes its own session:
`run.brainSessionId` is read first. Tasks, files and conversations keep their sessions as before.

**Measured** (`cli-session-pieces.test.ts`, "ten routine firings"): ten firings through a fake CLI that keeps what each
session read, four calls a turn and the production's growth of 1.6k tokens a firing. Before: 692,140 input tokens, the
tenth firing reading 129,136. After: 93,136, every firing ~9,300 (−87%). In production the first turn of a session is
the system text and the brief (tens of thousands of tokens, not the 213k a resumed call read).

**What isn't done, and why.**

- No routine declares that it continues the previous firing's work, so none keeps its session and the ~60k cap for one
  that would is not needed. A routine that needs it later gets a field of its own and that cap, never the old default.
- Conversations keep their session as they were. A restart above ~150k tokens has no safe mechanism for Claude Code
  today: its compaction is the CLI's own (`compactionModeOf` is `native`, which the pre-turn plan leaves alone, ADR
  doug-0093) and the 150k cut was removed by doug-0093 on purpose. Codex (`events`) and Antigravity (`handoff`) already
  compact or rotate at 80% of the window, or of `agents.context_tokens` when it is set. Recorded here for a later
  decision.
- Review of a routine's work (§6) counts turns per session; one firing rarely reaches the review's threshold, as before
  2026-11-26 when a routine's runs were never bound.

## Addendum 2026-12-05: less weight on every call

Every CLI turn makes 3 to 8 model calls, and each one carries the session's system text and the bridge's `tools/list`. Production sent 34–54 KB of tools and, in the system text, the same catalog's names twice. This addendum cuts what repeats, and measures what is left.

- **Measured.** A session's first turn keeps `cliSystem` on a `context` step: the characters of the text sent, of each `# ` section, the sections the lean cut left out, the update block and "# This turn". Each `tools/list` the bridge answers keeps `toolsList`: how many tools, their characters, their descriptions' and the heaviest eight (once per run and size; `cli-session/weight.ts`). Sizes only, never text.
- **The catalog by group.** `tool_search`'s description no longer names every tool behind it (up to 800 names, 4.6–14 KB): it counts them by group, the connector's name or the scope's group (`toolGroupLabel`), "Catalog: 412 tools (Asana 40, Files (Drive) 9, …)". A group's name finds its tools in the search.
- **"# What you can do" in fewer words.** For an agent with `cli_session`, `describeCapabilities(…, { compact: true })`: the tools its CLI lists directly (`listedByName`) aren't named again, a connected app past 12 tools is a count and how to search it, every guidance line says the same rule in fewer words, and "## Your means" goes (its tool list and "# Conduct" say it).
- **Left to the tool.** "# Reacting" is left out of the lean text: `react` is listed directly with the same rule. The Drive inputs every saving tool shares (`shared_drive`, `folder`, `draft`) and the descriptions of `upload_file`, `request_secret` and `ask_user` say the same in fewer words.
- **What changes last.** The lean text puts the sections that follow the state of things ("Where you are", "Keeping your word", "Not set up yet", …) after the rest, so a new session's text starts with what every session of the agent shares and the provider's cached prefix reaches further.

Nothing is hidden from the direct list in this round; which tools stay direct is decided after an A/B. `packages/engine/test/cli-session-weight.test.ts` measures a typical agent and the Doug with the fixtures and holds the ceilings.

## Addendum 2026-12-06: a routine resumes its session up to a cap

**Context.** With a session per firing (addendum 2026-12-05), production's routine every 15 minutes read far less a
call (`maxContext` p50 141k → 47k) and 32% fewer tokens a run, but each run took 61% longer (p50 14.3 s → 23 s): the
turn went from 4 model calls to 6. The steps show why (tool names and order only, commands compared by hash): resumed,
every firing ran the same 3 commands, the same length each time, a recipe the session had learned; a new session ran
4 to 5 different commands every firing, finding its way again, and lost the provider's cached prefix.

**Decision.**

- **The cap.** A firing resumes the routine's bound session while it holds less than `ROUTINE_SESSION_CAP` (60k
  tokens), and binds a new one past it (`routineBinding`, `routineSessionSize`, `routineResumes` in
  `brains/select.ts`). The size is the session's own budget (`brain_sessions.last_used_tokens`, the last call's
  occupancy) or, without it, the largest `maxContext` of a call of its latest run; unknown starts afresh, as on
  2026-12-05. The binding must still be resumable (`boundSession`: same computer and account, not busy, no "Nova
  sessão"). With production's ~47k a new session and ~1.6k of growth a firing, about one firing in eight starts a session.
- **The last firing's steps in the new session.** A new session of a routine gets, in its handoff, the steps of the
  latest finished run of the same agent and routine (`lastFiringSteps` in `history/handoff.ts`): its commands whole up
  to 600 characters, the code `run_code` ran, credentials redacted as every captured step (`work-steps.ts`), at most
  3,000 of the handoff's 8,000 characters (`ROUTINE_STEPS_CHARACTERS`), headed to reuse them instead of looking for
  the way again. The state the CLI fetched isn't copied there: what it read changes every firing; the way to read it
  doesn't.
- **A fix on the way.** The history scope checked a routine room's key against `a:<agent>|r:` while the key is
  `routine|a:<agent>|r:<routine>` (`routineRoomKey`), so no routine room's history or handoff was ever read: a routine's
  new session never got its handoff. It reads `routineRoomKey(agent, "")` now (`history/queries.ts`).
- Conversations, tasks and files don't change; neither does a pause of the same run.

**Measured** (`cli-session-pieces.test.ts`, "ten routine firings"): the same ten firings run twice through a fake CLI
in production's shape (~45k of system text and tools on every call, 1.6k of growth a firing, 6 calls a turn on a new
session and 4 on a resumed one). Front A, a session per firing: 60 calls, 2,843,704 input tokens, 483,284 of them past
the cached prefix, largest call 47k. This addendum: 8 of 10 firings resumed, 44 calls (−27%), 2,349,464 tokens (−17%),
123,284 past the cache (−74%), largest call 61k (under the cap plus one firing).

## Addendum 2026-12-06: the heaviest tools, and bounds left to the gateway

After the cut of 2026-12-05 production's routine still listed 43 tools in 50.7 KB, `browser_do` (5.1 KB), `hand_off` (4.4 KB) and `run_code` (3.4 KB) first.

- **The heaviest descriptions say each rule once, in fewer words.** `browser_do`, `hand_off`, `run_code`, `create_artifact`, `upload_file`, `create_issue`, `update_issue`, `request_approval`, `request_secret`, `ask_user`, `ask_choices`, `ask_agent`, `tell_agent`, `remember`, `browser_open`, and the `why` every request for a person carries. A step's or a field's long example goes when the refusal of a call that misses it already says it: `hand_off`'s `proposals` name each kind's fields once (a proposal missing one is told which), and `fill_contact`'s `fields` are one map whose names the description lists, instead of fifteen properties (`screenStepOf` keeps only those names).
- **Bounds that tell the model nothing are left out of the listing.** `mcpListing` drops `minLength` 1 and any `maxLength` from 4,000 up (`listedSchema`, `LISTED_MAX_LENGTH_FROM`). The Tool Gateway still checks each call against the tool's own schema, and its refusal names the bound ("too long (at most 8000 characters)"). Bounds that guide (a 200-character summary, a 40-character `why`, an id's 36) stay.
- **The browser, the desktop and the computer go only where the agent has them.** As before, a tool the agent's scopes or the run's policy don't allow is neither listed nor found by the search; the weight test now holds that for an agent with no computer.

Measured with the weight test's fixtures (now with tasks and `request_approval`, as most agents have): a typical agent's list 33,390 → 29,946 characters with its computer, 25,883 → 23,676 without one, 37,837 → 32,499 with the browser in a routine's run; the Doug's 33,403 → 29,959. An A/B on Haiku (Claude Code, the bridge's real list, 9 requests that use the browser, `run_code` and `hand_off`, 5 runs each) went from 41 to 44 right calls of 45, and from 15 to 10 calls refused by a schema.

## Addendum 2026-12-06: a conversation's session up to a cap

**Context.** The cap of the routines (addendum above) left conversations as they were. In production one Claude Code DM
read 338k tokens a call (11 calls, 47 s). Over 14 days of interactive computer turns, the model's time per call (p50)
holds at ~3.6–3.9 s from 20k to 100k of context, then 5.3 s at 100–120k, 7.3 s at 140–160k and 10.2 s past 160k;
a run grows its session by 7.6k tokens (p50), 14.6k (p75). Claude Code compacts on its own only near its window, too
late for speed, and the engine can't ask it to compact earlier (`native`, doug-0093 §5).

**Decision.**

- **The cap.** A DM, a mention's thread, a task's or a file's conversation resumes its session while it holds less
  than `CONVERSATION_SESSION_CAP` (80k tokens); past it the next run starts a new session (`conversationResumes`,
  start reason `session-cap`, in `brains/select.ts`; the bound path of a CLI-session agent and the conversation path of
  any other). At 80k the run after a resume stays under the ~100k knee at p75 growth; a new session with its handoff
  starts at ~56k (p50 measured). The size is the same one the routines read (`sessionSize`: `brain_sessions.last_used_tokens`
  or the latest run's largest `maxContext`); an unknown size keeps the session.
- **Only between runs.** A run keeps its session to its end: `sessionFor` reads `run.brainSessionId` first, so a pause
  (an approval, an answer, a wait) and every turn of a long run resume the same session whatever its size.
- **Only where the engine can't shrink the session.** Claude Code (`native`) and the brains that report no compaction
  (`unsupported`: Cursor, OpenCode, Grok) are capped (`conversationCapped`). Codex (`events`) and Antigravity
  (`handoff`) keep doug-0093's pre-turn compaction or rotation at 80% of their window.
- **The handoff.** The new session gets the replacement handoff (doug-0092: the newest messages, older excerpts, the
  captured steps of the last runs), plus, for this reason only, a line saying the previous session was closed for
  its size, the conversation's saved summary (`thread_summary`, read as it is, no model call, at most 2,000
  characters) and the goals (`set_goal`) of the agent's last runs here with how each stands (at most 1,000), both taken
  from the recent messages' budget (`renderReplacementHandoff`'s `capped`, `buildReplacementHandoff`'s `capped`). The
  step records the reason `session_cap`.

**Why this isn't the cut doug-0093 removed.** That cut summed every call's tokens of a turn (a five-call turn of 30k
"reached" 150k) and also dropped a session after an hour idle, so sessions restarted without being large and lost the
provider's cache for nothing. This cap reads occupancy, the largest context one call read, applies only at a run's
start, and leaves the brains that compact themselves alone.

**Measured** (`conversation-session-cap.test.ts`, "twenty messages"): twenty messages of one conversation through a
fake CLI in production's shape (~45k of system text and tools on every call, 7.6k of growth a run, 3 calls a resumed
turn and 4 a new one, an 8k-token handoff, Claude Code's own compaction at 160k, each call timed by the measured p50 of
its context). Before (no cap): 19 of 20 resumed, 61 calls, 5,890,655 input tokens, 285 s of model time, largest call
159k. With the cap: 15 resumed, 65 calls (+4), 4,224,726 tokens (−28%), 247 s (−13%), largest call 82k.

**Risks.** A new session re-reads what it needs: one more call on about 1 run in 5 of a long conversation (4 of 19 here). What the old
session knew beyond the handoff (32,000 characters) is reached through `history_search`/`history_read`. A reply in
flight when the next message comes keeps its session (`busy` → `parallel-work`, as before).

## Addendum 2026-12-06: a routine's report never behind ToolSearch

Our tools outside the runner's `ALWAYS_LOADED` wait behind Claude Code's ToolSearch. Since a routine resumes its session
up to a cap, each new session of it (one every few firings) spent its first call finding `hand_off`: 5 routine runs of
the 68 after 05:20 on 2026-12-06 searched, all on their first call, for `hand_off` (3), `create_issue`, `update_issue` and
the mail tools. `hand_off`, `create_issue` and `update_issue`, listed directly in a CLI session (`DIRECT_TOOLS`), are
always loaded now. No vain search happened (`toolHunt.vain` 0 in every run): the "hunt" counted before was the key
`transcript.toolHunt`, which every API run with tool calls writes.

## Addendum 2026-12-15 — Recall in a bound session

Keep the executor's authorized recall block on the first turn of each request, including resumed sessions.
Use block metadata to select it so text in outside records cannot select additional sections. Keep it out of the
cached system and binding. A turn continuing the same request already has that evidence. The rules for activity
and outside apps in ADR 0167 still apply.

## Addendum 2026-12-15: a ToolSearch that misses says where the tool is

**Context.** A session on Claude Code has two searches. Ours, `tool_search` (§4), reads every tool of the run. Claude
Code's own `ToolSearch` reads only what the bridge listed, so a connected app's tool, kept behind `tool_call`, is never
there. An agent with Slack and Google Drive connected and allowed searched with `ToolSearch`, read "No matching deferred
tools found" and told the person it had neither (issue #685). In this instance's own transcripts 88 such searches came
back empty, most of them `select:` with the exact name of a connector's tool; most agents then found our search, some gave
up. With words it is worse: "slack list messages" matched `vault_list`.

**Decision.** The runner registers a `PostToolUse` hook on `ToolSearch` in the `initialize` it sends each Claude Code as
it starts (`startControl` in `apps/server/runner/brain.ts`), and answers it over the same control protocol
(`apps/server/runner/tool-search.ts`): an empty answer, a `select:` with names missing or, in a CLI session, any search by
words gets one line naming the exact next call (`tool_describe` with those names, or `tool_search` with those words; in
a run that isn't a CLI session, `find_tools`). No shell runs, so it is the same on every system, and it holds in the
`chat` and delegated modes too, where every other control request stays refused and `disableAllHooks` is set. A CLI that
refuses `initialize` works as before, without the hook. "# What you can do" and the notice of an app just connected name
the right search as well, for computers whose runner hasn't updated yet.

**Not done.** Listing the connectors' tools to Claude Code as deferred: their names would be in every session (what
the addendum of 2026-12-05 cut), and where Claude Code turns ToolSearch off (some models, a plan on another address) every
schema would come with them.

**Measured** with Claude Code 2.1.346: the same time to `init` (0.22 s and 0.23 s) and the same input tokens with and
without the hook; after an empty `select:mcp__agentes__slack_send_message` the next calls were `tool_describe` and
`tool_call`, in a work turn and in a chat one.

## Addendum 2026-12-15 (2): every allowed tool is reachable, and what isn't is said

**Context.** Pointing a session at `tool_search` (the addendum above) was not enough: what it searched was the list the
other runs get, where an app of more than 40 tools is two directory entries (`slack_find_tools`, `slack_use_tool`).
Its real tools were in no answer, so a big app looked absent however the agent asked. In ten days this instance
counted 57 calls of a tool "unknown" to a run, many of a tool the agent did have, or of an app whose listing had just
failed.

**Decision.**

- **The catalog is the tools themselves.** A CLI session's `tool_search`, `tool_describe` and `tool_call` read what the
  agent may call, each tool by its own name, never a directory (`reach` in `tools/gateway.ts`, `allBridgeTools` in
  `run-tools.ts`). The list Claude Code gets at its start weighs the same.
- **A name is understood as it was written**: with the harness's prefix, without the app's, with `-`, `_`, `.` or
  camelCase (`closestTool`), only when it can mean one tool.
- **Both searches read words the same way** (`tools/tool-words.ts`): camelCase parts, Portuguese and English ways to say
  one thing, words that begin alike. An app's name lists all of its tools by name.
- **A search says what it lacks.** An app it names that has no tools is listed again first; then why it still has none,
  that it isn't allowed for this agent, that it isn't connected or asks to be reconnected, or that it has new tools an
  admin hasn't turned on. Only of connections the agent holds and the run's person may use.
- **Arguments in the usual shapes are read**: as a JSON text, under `args`/`input`/`parameters`, or beside the name; and
  our own tools take the field names models write for them (`FIELD_ALIASES`, held to the real tools by
  `apps/server/test/own-tool-fields.test.ts`).
- **Tools that would share a name stay apart.** A name is cut at 64 characters and its signs become `_`; two that came
  out the same were one tool, and the other vanished. Each gets a mark of its own (`exposedToolNames`), and what an
  admin denied or allowed by the shared name holds for both (`ToolDefinition.sharedName`).

Nothing about permission changed: `tool_call` goes through the gateway's `invoke` as before, with its scopes, approvals
and policy.

**Measured.** With this instance's 971 connected tools and 231 questions in both languages, the right tool is in the
first five for 209 (107 before) in a CLI session and 207 (107 before) in the other runs' `find_tools`; the dictionary was
tuned on 191 of them, and on the 40 hard paraphrases kept apart it went from 21 to 26 and from 25 to 29. Over real HTTP
servers of 4, 40, 41 and 170 tools, every tool is found by the words of its name in either kind of run
(`connected-tools-live.test.ts`). With Claude Code on its smallest model and a server of 170 tools, nine of nine requests
in Portuguese reached the right tool.

**Not done.** Searching by meaning (embeddings): the hard paraphrases are what it would add, at the cost of a call a
search.

The same tool of two accounts of one app (`photos_3_get_posts`, `photos_get_posts`) is never offered as "the exact
name" of the other: an account that stopped working had its calls pointed at somebody else's (`otherAccount` in
`tools/directory.ts`). The error says it is another account.

## Addendum 2026-12-20: a tool called by its own name says how to run it

**Context.** An agent with Supabase connected and allowed called `mcp__agentes__supabase_list_projects`, a name it had
read in its instructions, and Claude Code answered "No such tool available" (issue #817). In a CLI session a connected
app's tools run through `tool_call`, so Claude Code doesn't list them and refuses the call by itself: our server never
hears of it, and the hook on `ToolSearch` (addendum 2026-12-15) has no search to answer. The agent told the person the
connector was broken while its page said, rightly, that it was active.

**Decision.** The runner registers a second hook, `PostToolBatch`, the only one Claude Code runs after such a call. When
a round called a tool of ours that isn't listed, the answer names the exact `tool_call` (or `use_tool`, in a run that
isn't a CLI session). Every other round gets an empty answer. Whether the agent may use the tool stays the gateway's to
say. Another server's tools and Claude Code's own are left alone.

**Checked** against the real Claude Code 2.1.175 and 2.1.351 with a stand-in for the model's API that calls the unlisted
name: the error is the reported one, `PreToolUse`, `PostToolUse` and `PostToolUseFailure` don't run, and the words of
`PostToolBatch` are in the model's next request.

## Addendum 2026-12-23: every session of an agent opens on the same text

A person on a US$20 plan spent 92% of a five-hour window on the right hand alone. Measured on a real Claude Max plan,
the opening was most of it: tools, then the system text, are what a provider caches, and one different line in either
makes a new session write all of it again. An opening is now the same for every conversation of an agent:

- **The listing carries no id of the conversation.** `run_code`'s description names `<session-uuid>`, and the turn
  says what it stands for (`brains/prompt.ts`).
- **What is a person's or a conversation's own is read at the start of the conversation**, never in the system text
  (`opensConversation` in `cli-session/lean.ts`): who the agent talks to and what they may do, their computer, what
  isn't set up, reminders, where it is. `CliSessionDelivered.opening` keeps it, so a brain that takes no conversation
  apart, and one that compacted, get the same words again. Nothing of one person is ever in another's session.
- **A right hand's run with nobody behind it** (a notice, another agent) reads the same block, with "Nobody" for the
  person, on a computer brain.
- **The clients' board** is two sections: the rule, and today's state, which a CLI session asks `portal_board` for.
- **The right hand has one version of "# What you can do"**: a short question no longer swaps the catalog for a small
  one and back.
- **A section back to a version the session already holds is pointed at** ("Applies again"), not written again.
  Only for the brains that report a compaction (`SAYS_COMPACTION`); the others are pointed at the system text alone.
- **Small talk** (`isSmallTalk`) says so in the turn and gets one line, no tool call; it and a short question think at
  low effort on Claude Code, which keeps the prompt cache.
- **The handoff of a new session is lean** where the agent holds `history_search` and `history_read`.
- **`CONVERSATION_SESSION_CAP` holds for every computer brain.** Codex and Antigravity compact at 80% of a window of
  270k to 1M tokens, so a conversation reread past 80k was most of what they spent.

Measured with eight real messages to the right hand in a workspace it already answered that hour, three runs each
(medians; fresh + 0.1 × cache read + 1.25 × cache write + output): 167,327 effective tokens before, 77,844 after; 47.0 s
before, 42.6 s after; 10 of 10 checks in every run. `packages/engine/test/shared-opening.test.ts` holds the opening to
one text for an owner, a member, a channel and nobody.

## Addendum 2026-12-23 (2): no listing nobody uses, and no answer written twice

Read call by call against another agent product on the same plan and the same tasks, two more things spent the plan:

- **Claude Code's own listing.** Every new session writes, uncached, the list of the skills and sub-agents that ship
  with Claude Code. Those about its own terminal (keyboard shortcuts, status line, its settings, its schedules) mean
  nothing to an agent in a chat: they are off for a session's work turns (`CLI_LISTING_SETTINGS` in the runner's
  `brain.ts`), and the useful ones keep their name without the description. A turn with the person's own MCP servers and a delegated task
  keep the whole list. The skills a workspace gives an agent are never touched.
- **An answer held and written again.** A reply held back at the end of a turn was told "end your turn without any
  text and it is posted as it is". Claude Code doesn't allow that ending: it asks for visible text, and the model wrote
  the whole answer again, which went out joined to the first. The way out is now the silence word (`heldNudge`; also
  what `pass` and `react` ask for), and with no judge, a reply that is the held one written again goes out alone
  (`restatesHeld`). `packages/engine/test/kept-replies.test.ts` holds both.

## Addendum 2026-12-23 (3): only the files a person needs

`DELIVERY_RULE` said to attach every file the agent made or changed. Asked for figures in the chat, an agent then also
wrote a document that repeated its reply and uploaded its working script: about a third of the tokens it wrote, and the
seconds they take. It now attaches what the person asked for or needs to have as a file; an answer that fits in the
reply goes there alone, and working files stay on the computer. A file that was asked for is delivered as before.

## Addendum 2026-12-24: say it once

Read message by message on a real plan, and in what production sent, these still wrote tokens the session, or the
provider's cache, already had:

- **A quick question's short text, then work.** A session opened on the short prompt of a quick answer took the work
  that followed by reading the whole difference uncached. `CliSessionDelivered.shortText` marks it, and the first turn
  with the full text starts a new session with a handoff (`outgrown` in `brains/select.ts`).
- **A short text while the full one is warm.** The full text costs a tenth when the provider still holds it, so the
  short one saves nothing and is thrown away at the next piece of work. A quick question reads the short text only when
  no session of the agent read the full one in the last 55 minutes and this conversation has none (`fullTextAtHand`).
- **The agent's memory in the system text.** It changes as the agent learns, and each change made every new session
  write the whole system text again. It opens the conversation instead (`opensConversation`), in an order that doesn't
  follow each item's use (`essentialMemory`).
- **"# This turn" repeating itself.** Who the person is, how they want replies, where the conversation is and how to
  check facts went with every message, and so did the memory lines already given. A block marked `ContextBlock.standing`
  is said once and again when its words change, and the turn's first line names what is unchanged; a memory line is given
  once per version (`cli-session/said.ts`, kept in `CliSessionDelivered.said`). A compaction or a failed turn makes them
  be said again, and a brain that doesn't report its compactions is always told everything. A line for one turn is
  never standing.

- **The whole memory for one new line.** Each thing the agent learned sent the full essential memory, some 8,000
  characters, into every open conversation; in two weeks of production one turn in five carried a context update, half
  of them about that size or more. The session now keeps which items it holds (`cli-session/held-memory.ts`,
  `CliSessionDelivered.memory`) and is told the new lines, the ones whose words changed and the ones no longer true.
  What it saved itself in the conversation (its receipts) isn't told back.
- **A thread that goes on with the channel's session.** The thread's binding started with nothing delivered, so the
  resumed session read the whole context again, in a system text that could differ from the one the provider held.
  `bindSession` carries `delivered`, and `keepDelivered` writes it on every conversation bound to the session.
- **Tools almost nobody uses, read on every step.** Counted over 2,670 runs of two weeks in production: Claude Code's
  helper agents ran in 3 and its file searches in 16, for 4,400 tokens of every call. An agent that doesn't program
  starts without them (`EVERYDAY_BUILTIN_TOOLS` in `apps/server/runner/brain.ts`); a programmer's turn, one held open
  for code or one in a checkout keeps the full set. Of ours, `create_issue`, `update_issue`, `image_search`,
  `request_approval`, `finish_stage`, `edit_instructions`, `send_message` and `await_event` are named and read when
  needed (`ALWAYS_LOADED`, `upFront`). What an agent has to think of by itself stays in full: memory, skills,
  teammates, questions to the person, reactions.

Also: `run_code`'s description names the conversation's session as `$DOUGBOT_SESSION` and the server fills it in as
the code runs, so no turn has to say what it stands for (this replaces the `<session-uuid>` of 2026-12-23); and the
video guide is no longer called for by the word "short".

Measured on a real Claude plan with Opus 5.6 against OpenBot, runs of both interleaved, both with a warm cache, means
(cost at the API's prices; effective tokens: input, output, a tenth of cache reads, 1.25 of cache writes):

| Task | Runs of each | DougBot | OpenBot |
|---|---|---|---|
| Nine short messages over the same files | 6 | 30 s, US$ 0.185, 42.7k | 40 s, US$ 0.211, 57.9k |
| Memory across conversations | 4 | 45 s, US$ 0.283, 63.8k | 64 s, US$ 0.328, 91.5k |
| A long task | 3 | 157 s (median 107), US$ 0.425, 47.1k | 194 s (median 171), US$ 0.451, 56.4k |
| Eighteen defects in a code folder | 8 | 50 s, US$ 0.264, 33.4k | 51 s, US$ 0.269, 37.0k |

Both got every check right in all of them, so the last one is a tie: it is the model's own work, three calls on each
side. The nine messages cost US$ 0.257 before this addendum.

## Addendum 2026-12-24 (2): the agent's text never depends on which apps answered

After that addendum reached production, a conversation cost there what it cost before. "# What you can do" wrote each
connected app's tools as its server had listed them by then: names, counts, or "its tools didn't load just now". A
listing goes cold after an hour, a deploy forgets all of them, and a prompt waits 40 ms for one. So the first
conversation wrote one text and the next another, and the provider wrote the agent's 31,000 tokens again. In two weeks
208 of the 1,028 conversations started while the cache was warm had that section changed.

- A CLI session's text names the connected apps the agent may use and nothing of their listings (`appsLine` in
  `capabilities.ts`); `tool_search` already waits for the app it names and says when its server doesn't answer.
- `tool_search`'s description says the same in every run: it counted the catalog by group, and the tools come before
  everything else the provider caches.
- The media tools stay in the text from the last catalog kept while the service is slow; a call still reads the prices again.
- `create_issue` and `update_issue` are loaded from the start again: named only, each task took two more steps, 3 s.
