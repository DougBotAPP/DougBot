# doug-0052: Automático is the rule; a front model and a planner are not worth it yet

Status: accepted. This instance's own. 2026-11-20. Builds on ADR 0087 (Automático's tiers per workspace), doug-0037
(the pace of a conversation: the first line in about a second) and doug-0003 (accounts standing in for each other).

## Context

Doug, the right hand, thought with Opus on every message. A greeting waited on the largest model, and so did a short
email. The owner asked for a smarter harness: a fast model for the first contact, a router that sends each request
to the model it needs (Sonnet, Opus, Gemini), Fable to plan the complex ones, and several sessions working at once,
hidden from the person.

Automático (`auto-model.ts`) already routed within one provider: before a run's first model call Jev picks the tier
(small, medium, large) and the effort, mapped to Haiku, Sonnet or Opus on Claude Code (or Codex's models, or the API
line of the agent's key). Agents made after it start on it (`NEW_AGENT_DEFAULTS`), but a brain switch with a fixed
model went to that brain's default, and 16 Claude Code agents in production, Doug among them, were pinned to Opus or
to the CLI's default.

Instead of building the smart mode on faith, it was measured: `bun run eval:routing` (`packages/engine/eval/routing/`)
answers 30 requests (6 each of conversation, research, documents, code on a small shop with hidden tests, and work in
several parts) four ways, on this computer's subscription sign-ins (Claude Code and the Antigravity CLI), as
production thinks, never API keys. Jev grades every answer blind (0 to 4).

## What the benchmark showed (one round, 30 requests each)

| | First words | Delivery | Cost at API prices | Grade | Hidden tests |
|---|---|---|---|---|---|
| A: Opus on everything | 7.2 s | 16.9 s | US$ 2.70 | 3.08 | 6/6 |
| B: Automático | 3.2 s | 13.1 s | US$ 1.39 | 3.10 | 6/6 |
| C: smart, Gemini 3.8 Flash in front | 6.3 s | 15.0 s | US$ 4.73 | 3.07 | 6/6 |
| D: smart, Haiku in front | 1.2 s | 14.4 s | US$ 4.25 | 2.96 | 6/6 |

Medians for the times. Cold starts on every side (production keeps Claude Code warm).

- Opus on everything buys no quality: Automático graded the same at half the plan and twice as fast. Conversations
  and documents on Haiku or Sonnet tie with Opus.
- Gemini through a Google sign-in is slow to start (4 to 9 s before its first words, against about 1 s for Haiku on
  Claude Code) and Gemini 4 Hydrogen is not offered there at all: the Antigravity CLI gives it only with a
  `GEMINI_API_KEY`, Application Default Credentials or an enterprise gateway.
- Fable planning and parts in parallel, joined by Sonnet, made work in several parts 4 to 5 times slower (110 to
  126 s against 27 s), 6 times as costly and worse graded (2.65 to 3.02 against 3.39): the joined answers were two to
  three times longer and opened on the seams ("joining the parts, I fixed these contradictions"). One model doing
  the whole request delivered a more coherent piece.
- Jev routes in 0.1 to 0.25 s, sensibly.
- Research is everyone's weak spot (2.4 to 2.6): the way it searches, not the model.

## Decision

1. Automático is the rule. Every Claude Code agent in production went to `brain_model = 'auto'` and
   `brain_effort = 'auto'` on 2026-11-20, each change an `agent.brain` audit row from `system` with its reason
   (antigravity, cursor, grok and opencode agents and those on another provider's endpoint have no Automático and
   kept theirs).
2. A brain switch lands on Automático where the brain has one (`AUTO_BRAINS`: the API, Claude Code, Codex), whatever
   the model was, and the effort with it unless one is chosen in the same change. A model someone picks stays theirs.
3. No front model and no planner for now. The first line in about a second already exists (`quick-ack.ts`,
   doug-0037), so a front model adds a second runtime for what Automático's small tier does; Fable stays a model
   people choose, never Automático's pick.

## Consequences

- People get Opus where Jev judges the work needs it, and the smaller models elsewhere: the same quality, about half
  the plan, faster answers. Anyone may still pin a model.
- The benchmark stays in the repository to measure the next idea (a warm front, Gemini 4 Hydrogen once the
  workspace has a way to it, a planner that hands back one coherent piece) before it is built. Run it with
  `--repeat 2` or more before a decision: one round is noisy below about 0.2 of a grade.
- Research quality is the next thing to improve, in the harness's search, not in the router.

## Addendum 2026-11-24: a floor under Automático, a "sim" is work, the rules said once

### Context

A week after Automático became the rule, people felt Doug and the team grow worse at getting things done, more so in
long conversations. The benchmark above had measured one message on its own, with a short persona as the whole
prompt, graded by Jev: none of the three things that changed under them in that week.

1. A short yes to the agent's own question ("Quer que eu crie os 3 posts?" … "sim") was small talk
   (`isSmallTalk`, doug-0037): the whole job it started ran on Haiku at low effort, with no tool-group judge.
2. The right hand's tier guide put statuses and hand-offs, most of what it does, on the small and medium tiers.
3. The rules every agent reads before anything about itself ("# How you work", "# How to reply") grew to 21,555
   characters; Doug's whole fixed prompt from 26,292 to 32,234 in that week, with rules that pulled against each other.
   A thread summary written earlier was also read as it was even when the messages after it no longer fit the
   history, leaving the middle of a long conversation out.

### Decision

1. A yes or a no (`isGoAheadWord`) right after an agent's question (`answersAgentQuestion`) is the go-ahead for work:
   both judges are asked, and the tier judge sizes the proposal it accepts (`acceptedProposal`), not the word. A
   greeting or a thanks stays small talk and reads nothing more.
2. A floor (`chooseAutoModel`'s `floor`, `atLeast`): a run with tools, and every run of the right hand, never thinks
   on the small tier. The right hand's guide sends coordinating, hand-offs, planning and anything in several steps to
   the large tier.
3. The rules are said once: 21,555 characters down to 14,555, the style lines cut or merged and every rule about
   doing the work kept (look first, act, finish, try another way, hand over only what needs a person, state only what
   a tool returned, safety). `test/prompt-budget.test.ts` holds them under 14,700 and `turns-eval`'s DM "oi" under
   46,000: a new rule makes room by cutting another.
4. A thread summary that ends before the oldest thread message read whole is rewritten before the run thinks
   (`RunContext.stats.firstShownAt`).

### Measured

`bun run eval:doug` (`packages/engine/eval/doug-bench.ts`) measures the right hand as production runs it: its own
system prompt and the Doug's instructions, a "sim/ok/isso/fechado/certo" to its own question, coordinating the team,
a long conversation, work in several parts and code under hidden tests. Three rounds of 12 cases, 36 answers each,
graded blind by Jev:

| | Grade (0–4) | Fully done | Stopped to ask | Hidden tests | Median delivery | Cost at API prices |
|---|---|---|---|---|---|---|
| Opus always (until 2026-11-20) | 3.16 ± 0.09 | 29/36 | 8 | 15/15 | 21.6 s | US$ 7.80 |
| Automático in production | 3.10 ± 0.07 | 32/36 | 10 | 15/15 | 13.4 s | US$ 3.49 |
| This change | 3.21 ± 0.07 | 36/36 | 6 | 15/15 | 20.0 s | US$ 6.13 |

Coordinating the team: 3.39 against 3.12 in production and 3.19 on Opus. The routers alone (`--route-only`, 33 work
requests, four runs): production sends 7 to 9 to Haiku, every "sim" among them; this change sends none, and 9 to
Opus where production sends 4.

### Consequences

- More of a plan's usage than Automático alone (about 1.75 times at API prices), less than Opus on everything.
- One message alone grades about the same on every model: what this changes shows in finishing the work, in
  coordinating and in long conversations. The next benchmark replays real conversations from production.
- `eval:routing` and `eval:doug` import the engine whole first: `auto-model` loaded alone starts an import cycle.

## Addendum (2026-11-29): fixed model per agent on plan brains (doug-0093)

See [doug-0093-stable-cli-session.md](./doug-0093-stable-cli-session.md). On computer/plan brains (`brainOf(agent.brain)
!== "model"`), "Automático" no longer calls `chooseAutoModel` per turn so prompt caches stay warm across turns without
tier-change cache splits: `brainModel === "auto"` resolves to the plan's fixed default model and `brainEffort === "auto"`
to the default effort. Per-turn smart routing stays active for API-key (`model`) brains; stand-ins on plan brains act
only for plan limits and provider errors.
