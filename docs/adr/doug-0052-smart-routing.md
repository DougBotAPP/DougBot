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
