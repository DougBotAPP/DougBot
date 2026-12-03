# doug-0113: An API agent whose key is refused thinks on its computer's plan

Status: accepted, 2026-12-03. This instance's own. Extends doug-0094 (turn failover) and doug-0003.

## Context

In 48 hours of production, most failed runs were API agents whose provider refused the key for lack of credit. They had
no `backup_models`, and doug-0094 never looks at plans for them, so the work was lost beside signed-in accounts with room.

## Decision

- When the key is refused (billing or authentication) before the run did or said anything, and no backup model takes
  it, the run starts again on the first usable account of the agent's **own** computer (`apiPlanStandIn` in
  `packages/engine/src/brains/api-plan-stand-in.ts`): signed in, below its limit, serving everyone or the agent's owner.
- Its transcript is cleared first, so context is built for that brain; the new one keeps `planStandIn`, so a resumed run
  stays there. The agent's stored brain never changes; its next run tries the key first.
- Never the right hand (its own stand-ins), a pinned agent, a mission's turn, a computer where each agent is an OS user,
  or a budget or person limit. Between the refusal and the retry the choice is in memory: lost, the key is tried again.
- A billing refusal also starts the provider cooldown, so backups with the same key and model are skipped.

A plan agent still never falls to a paid API key (doug-0094).
