# doug-0109: A cheap API model thinks as an OpenCode CLI session where a computer can

Status: accepted, 2026-12-02 · This instance's own · Builds on doug-0068 (an agent as a CLI session), doug-0080 (a runner
in a box), ADR 0132 (OpenCode's free tier), ADR 0186 (OpenDesign Go), ADR doug-0094 (turn failover) and ADR 0059
(accounts, never the workspace's key on a computer)

## Context

A benchmark of 2026-12-01 ran every model as a CLI session on a computer, the lab's architecture (`agents.cli_session`,
doug-0068, on a runner in a box, doug-0080): five long agent tasks, two rounds, blind judges. DeepSeek V4.1 Flash, run
through OpenCode's CLI, scored 8.73 out of 10 at about US$ 0.02 a task; Sonnet scored 8.90 at US$ 0.08 and Opus 9.07 at
US$ 0.28. The same model as an agent on the API, where this server runs the loop itself (the Model Gateway, the
compatible adapter, the executor's tool loop), did much worse: arithmetic mistakes and little initiative. An API agent
has no lean context, no tool catalog to search, no session that is the CLI's own: the things the CLI session gave the
other models.

What the benchmark settles, and what it doesn't:

- It settles that the model is good enough when a CLI session runs it, at a price (the figure above counts tokens at the
  model's prices; the lab ran it on OpenCode's free tier, which costs nothing) that makes it the natural everyday model.
- It was scored in the lab's own app. On 2026-11-30 this server's CLI session came within half a point of the lab's for
  Claude Code and Antigravity models (the same suite, two blind judges); it has **not** been scored here for OpenCode
  with DeepSeek. This record ships the switch and its safety nets; the first thing to measure with it on is that same
  suite on one agent, before anyone sets a workspace to it.

What this server's computers offer today (a read of its own database, 2026-12-02): OpenCode 2.x on every computer, and
the free DeepSeek V4.1 Flash listed (`opencode/deepseek-v4.1-flash-free`) on four of six; the other two list only a
provider of their person's own, so a model that isn't listed there can't be counted on.

## Decision

An agent whose API model is DeepSeek V4.1 Flash thinks as **OpenCode's CLI session on its computer**, on OpenCode's free
model of it, instead of through the API's loop, **when its workspace (or its own switch) says so** and its computer can
run it. Otherwise nothing changes. Off until someone turns it on, and never for an agent a person chose otherwise.

### 1. Which models, and which harness

- **Models are measured, not guessed.** `LAB_MODELS` (`packages/providers/src/plans.ts`) lists the models run on this
  path and the free model OpenCode serves for each: today only DeepSeek V4.1 Flash, under the names the maker, OpenDesign
  Go, Command Code, OpenRouter and a workspace's own endpoint give it (`labModelOf`; V4 Flash and V4 Pro are other
  models, and "Automático" picks per task, so none map). A model joins by running the suite on it, never by its price.
- **The harness is OpenCode.** The lab measured it; it is the one CLI here that serves a free model with no key and
  isolates it (`apps/server/runner/brain-opencode.ts`: its own config and folders, `enabled_providers: ["opencode"]`,
  none of the computer's sign-ins, every tool allowed but access outside the agent's folder); its ACP integration,
  steering (OpenCode 2) and cancel are already the CLI-session engine's (doug-0068 §11), with one difference from the
  lab to measure: its skills reach it through `load_skill`, not as `SKILL.md` files, which are Claude Code's.
  - **OpenDesign Go is not a harness.** It is an inference provider reached with one key over Chat Completions
    (ADR 0186): there is no CLI of it for the runner to drive. Its DeepSeek V4.1 Flash stays an API-path model, and its
    names count as the measured model above. It could feed OpenCode later as an OpenAI-compatible provider (a paid
    route, §7), not as a brain of its own.
  - **Claude Code, Codex, Antigravity, Grok Build and Cursor** run their makers' models or a plan's (Claude Code can
    take a coding plan's Anthropic-compatible endpoint, `plans.ts`, ADR 0059 §8): none has been scored with DeepSeek
    here, and each needs the person's own account on the computer. OpenCode is the measured one.

### 2. A stored conversion, not a guess at each run

Moving an agent changes its row, so it is visible (agent list, brain page, audit) and its CLI session binds to one brain
(doug-0068 §2). `convert` in `packages/engine/src/cli-session/lab-path.ts`, one conditional update:

- `brain = opencode`, `brain_model = opencode/deepseek-v4.1-flash-free`, no account, `cli_session = true`;
- `lab_from` (jsonb) keeps what it was (brain, model, account, CLI-session switch, who moved it: `agent`, `workspace` or
  `apply`, and when), to put it back;
- its API `model` and `credential_id` stay on the row: the workspace's key never reaches a computer. They answer when the
  computer can't (§5), a WhatsApp number's reply to a stranger (doug-0068's exception) and anything else that reads the
  agent's API model.

### 3. The switches, each beating the one before it, all off until turned on

1. The server: `LAB_PATH_DEFAULT` (`off`, default, or `free`), for a workspace that hasn't chosen.
2. The workspace: `organization_settings.lab_path` (`off`, `free`, null = follow the server), by who manages agents.
   An agent on a measured model moves at its **next run** (`withLabPath`, in `executeRun` right where the agent is
   read), or all at once with `apply`.
3. The agent: its own switch, by who manages it, moves it now whatever the workspace says. An agent put back on the
   API (or on another brain, account or model, by the AI panel or any `setAgentBrain`) is `lab_optout`: the workspace
   never moves it again; its own switch lifts that. The switch off on an agent nothing moved sets the same refusal, so
   an existing agent that should stay on the API is kept there before the workspace is turned on.

Turning it on says where the words go: OpenCode's free models are served with no key and **what an agent sends them may
be used to train them** (check OpenCode's current terms), so `free` and an agent's `on` need `acknowledge: true`
(`lab_path.acknowledge`, 400, the sentence in `LAB_DATA_USE`), recorded in the audit. Off needs nothing.

**Off means off.** When the mode that applies goes off, the agents the default moved (`workspace`, `apply`) go back to
the API: at once when a person sets the workspace's mode (`releaseDefaultMoves`), at each agent's next run when it is
the server's default that went off (`withLabPath`). An agent a person moved with its own switch stays until they put it
back (turning its switch on for one the default moved makes it theirs). An agent whose API model stops being a measured
one goes back at its next run: the lab path is that model run there.

### 4. Who can be moved

`labPlan`: not the team's right hand (it thinks as ADR 0137 says), an agent on the API brain with a measured model and no
person's "back to the API", with a computer that is online or asleep (it wakes), runs OpenCode (runner protocol 39, the
tool on, the CLI found) and, where the computer lists the models its OpenCode can run, lists the free one
(`model_missing`). A refusal says why (`GET …/lab-path`, 409 `lab_path.unavailable` with `reason`).

### 5. When OpenCode can't think, the API model answers that run

The lab's own claim is that the CLI is better, not that it is always there. For an agent on the lab path, a run that
OpenCode can't take **before any work** is answered by the agent's own API model, through the Model Gateway (budget and
usage recorded as always): the free tier's limit, no CLI or a runner too old, the tool off, no computer, a computer gone
past the outage grace, a provider failing before work (`PRE_WORK_FAILOVER_CAUSES`), and the model not offered there
(a retired free model: the runner's "OpenCode here doesn't offer …" is `model_not_found`). Not after the turn worked (its
session is where the work is: it waits as any plan's limit does), not twice in a run, not for a queued wait, and only with
a key for that model (`labFallsBack`, `lab-fallback.ts`). It is quiet: a `context` step `brainFallback` with `labPath`
says so on the run's trail, and the next run tries OpenCode again. A run resumed after falling back stays on the API
(its transcript is the API's). The agent is ready (`agentAiState`) while either can think.

The free tier never moves an agent onto someone's paid plan: with no account, `moveToNextAccount` has nothing to move
from. `freeTierOnly` takes every sign-in of the computer out of the turn (OpenCode's own provider alone), on a computer
anyone connected, so the person who connected it pays nothing for another's agent.

### 6. How an owner turns it on

An API like the CLI-session switch (doug-0068), no screen yet:

```
# the workspace, then the agents that can move now
PUT  /api/app/organizations/{orgId}/lab-path                  {"workspace":"free","acknowledge":true}
POST /api/app/organizations/{orgId}/lab-path/apply
# one agent, whatever the workspace says; off puts it back
GET  /api/app/organizations/{orgId}/agents/{agentId}/lab-path
PUT  /api/app/organizations/{orgId}/agents/{agentId}/lab-path {"on":true,"acknowledge":true}
```

or `LAB_PATH_DEFAULT=free` for a server whose owner accepts it for every workspace that hasn't chosen. Audited as
`agent.lab_path_changed` (with `via`, `why` and `acknowledged`) and `organization.lab_path_changed`. The agent then shows
as an OpenCode agent on the free model, in a CLI session (`GET …/agents/{id}/brain`, `…/cli-session`).

To start: set one agent, run the suite on it beside the same model on the API, and widen only if it holds.

### 7. Left out, on purpose

- **A paid route.** `LAB_PATH_MODES` has room for it: OpenCode with the person's own key (an OpenCode Go account,
  ADR 0059 §8, whose key stays on their computer) or an OpenDesign key as a provider of OpenCode. The workspace's own
  DeepSeek key is never sent to a computer, so it is not a route.
- **A screen.** The apps already draw an OpenCode agent on a free model (ADR 0132); a card in Settings and on the
  agent's page is a later change, with the notice of §3 in it.
- **More models, Automático, the right hand.** A model is added to `LAB_MODELS` after its own run of the suite.

## Consequences

- Off by default: nothing changes for any agent until a workspace's manager, the agent's, or the server's operator says so.
- The agent gets a shell in its own folder on its computer, which an API agent never had: the access level of doug-0068
  §10 (`cli_access`, default `full`) applies as for any CLI-session agent, and the box of doug-0080 is what keeps the
  computer safe. Set it to `workspace` or `ask` before moving an agent that shouldn't.
- The free tier is shared: its limit is per address, so every OpenCode agent behind one address spends one quota. A
  limit before work is the API's cost for that run; after work the run waits. The runner notices a limit by its silence
  window (`OPENCODE_SILENCE_MS`, 5 minutes: OpenCode 1.x says nothing over ACP while it waits one out; how 2.x says it
  is not measured here), so that run's API answer can come that much late. Free models are retired from time to time:
  the model-list check and the fallback keep an agent answering, and `LAB_MODELS` is a code change when one goes.
- What an agent sends the free model may train it. That is the reason for the acknowledgement and for the default.
- A CLI turn holds one of the server's slots and one lane of its agent (doug-0068 §7), unlike an API turn.
- A run that falls back to the API costs what it did before, and has no lean context for that run.
- WhatsApp's reply to a stranger and the router, summaries and judges are unchanged: they never ran as the agent's
  brain.
- One query per run (the mode) for an agent on a measured model with a computer, or on the lab path by the default;
  none for any other agent.

## Alternatives considered

- **Make the API loop lean.** The tool loop, the catalog and the session are the engine's whole run pipeline; the lab
  already has them measured in a CLI. Rebuilding them for a cheap model on the API is the larger and unmeasured change.
- **Choose the harness at each run.** No stored state, but the agent's brain, its session binding and its audit would
  change under the person's eyes; a stored conversion with its `lab_from` is visible and undone by one call.
- **Free on by default.** It sends workspaces' words to a third party that may train on them without anyone saying so.
- **A paid route first.** Needs the person's key on their computer and a provider config in the runner; the measured
  path is the free one, and the paid one is its own change.
- **OpenDesign (or another aggregator) as the harness.** It sells model access, not an agent loop; see §1.
