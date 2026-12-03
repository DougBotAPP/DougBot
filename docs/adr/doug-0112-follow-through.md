# ADR doug-0112: Every agent carries a request to its result

- Status: accepted
- Date: 2026-12-03

## Context

One workspace's agents stalled on simple work: they asked leave for what had just been asked, passed an item from agent
to agent, gave up at a tool's refusal or made a second copy to get around it, and said "done" without looking. The rule
that fixed it was that workspace's own common instructions, so no other workspace had it.

## Decision

`FOLLOW_THROUGH` (`packages/engine/src/conduct-policy.ts`) is a static `# Follow through` section after `# Conduct` in
`system[0]`, at most `FOLLOW_THROUGH_MAX_CHARS`, inside the same `SYSTEM_RULES_MAX_CHARS` ceiling (doug-0098). Every
agent with tools reads it, in every workspace, personal ones included, and a CLI session never drops it
(`cli-session/lean.ts`). An agent set to always ask does not read it.

It lifts no gate: approval cards, review locks, money, publishing and messages to outsiders ask as before. A workspace's
common instructions still add to it.

## Consequences

It is an instruction, so a model can still fail to follow it. What must never happen stays in code (doug-0110).
