# doug-0259: Work agents hand each other goes to the medium model

Status: accepted, 2026-12-31. Off by default. This instance's own. Amends doug-0093 (one model per agent on a plan) for
runs that answer another agent. Builds on doug-0258, which leaves this work out.

## Context

On a plan brain, Automático is the plan's large model for everything (doug-0093), so a session keeps its prompt cache.
Work one agent hands another therefore always ran on the large model. In one busy workspace over 30 days that work was
about 76% of what agents spent on each other, against 8.5% for questions a small model can answer.

## Decision

With `AGENT_HANDED_WORK_MEDIUM`, a run that answers another agent thinks on the medium tier of its plan
(`brainModelForTier`: by tier, so it follows the model list) when all of this holds:

- The agent is on Automático. A model a person picked is theirs.
- The brain is a plan's own (Claude Code, Codex). Another maker's coding plan has its own models, and API keys already
  have a judge that picks the tier per run (doug-0052).
- It isn't the right hand, a mission or a retried run, and the request, in the other agent's words, doesn't name what
  costs when it goes wrong: a deploy, a migration, security, an incident, an audit (`hardTask`, the same words that
  already ask for more effort). Those keep the large model.

The choice is made once and kept with the run, so a pause doesn't change it. A request in several steps still thinks
harder, on the medium tier. A person's own message keeps the large model.

The setting is `off`, `on`, or the ids of the workspaces it is on for, and `AGENT_TALK_LANE` now takes the same.

## Measured

`bun run eval:handed-work`: 12 invented jobs with files (reconciling payments, merging contacts, a log, pages to a new
brand, a post calendar and ads under rules, translations, two code changes, facts from notes that change), checked by
code. Three rounds, at the effort Automático gives ordinary work:

| | Right | Cost at API prices | Median |
| --- | --- | --- | --- |
| Medium | 36/36 | $1.95 | 12 s |
| Large | 36/36 | $3.96 | 13 s |

An earlier round failed three medium and one large answer on four cases that could be read two ways. They were
reworded, and both models then passed. The jobs are short: two or three tool calls, where real handed-over work often
takes more than fifteen, with a longer prompt and connected apps. They say the medium model is enough for this kind of
work, not for all of it, so it starts on one workspace.

## Consequences

- Half the price for the runs it reaches. An agent pinned to a model isn't reached, and in that workspace most were.
- Two agents' conversation that alternates ordinary and hard work changes model inside one session, and the next turn
  reads that session without its cache.
- "Produção" also means making a video or a post, so some ordinary work stays on the large model. About one request in
  eleven names it.
