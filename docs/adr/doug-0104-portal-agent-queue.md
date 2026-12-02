# doug-0104: An agent put on a portal card gets the task at once, or waits its turn

Status: accepted, 2026-12-01

## Context

A card of the portal is also a task (ADR 9001 §11), and putting an agent first on it already started the agent on
it (`startPortalAgent`). Three things made it look like nothing happened:

- Every save of the card while the board's read was a step behind started the agent again: one card got three starts
  in 25 seconds.
- A task's start went around the agent's limit of work at once (`agents.task_limit`, doug-0090): every task began a
  run beside the others, and the only line was the computer's, in no particular order.
- Nothing told the person, and the card said nothing about the agent's work.

## Decision

- **Once per card and agent.** `startPortalAgent` starts nothing while the card's agent is on its task or the task
  waits in its queue (`portalTaskWork`). Putting the agent on the card again after it finished starts it again.
- **The agent's queue.** A portal card's start goes through `startOrJoinRun` (`askAgentToImplement`'s `queue`), so it
  parks like a mention when the agent is at its limit, and starts when a place frees.
- **By production day.** A parked portal task looks again later while the same agent has another parked portal task
  for an earlier production day, or the same day asked first (`portalTaskWaitsBehind`, in `deliverParked`).
- **The agent says so.** Right after the start, the agent tells the person who put it on the card, in their
  conversation, that it got the task and whether it is on it or where it is in line (`receivedLine`). It is written by
  code, outside any run, and wakes nobody.
- **The card says so.** `GET …/portal/tasks` gives each card's `work` (`portalAgentWork`: `working`, or `queued` with
  its `place`), and the boards show it on the card ("Rosa produzindo", "Na fila de Rosa · 2ª").

The production day orders the queue but holds nothing back: a card for next week starts now when the agent is free.
