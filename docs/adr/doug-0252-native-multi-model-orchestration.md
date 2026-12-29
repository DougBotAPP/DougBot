# Native multi-model orchestration

Accepted, 2026-12-29

## Context

An agent may need a second model to verify a change while it continues its own work. The consultation protocol
already carries a request, a chain of callers and a return address. The engine can use those records for the
orchestrator proposed in [the CLI session decision](doug-0068-agent-as-cli-session.md), sections 7 and 8.

## Decision

Offer five built-in tools through the Tool Gateway, discoverable on demand. The run policy treats delegation,
steering and cancellation like contacting another agent. Capability and status calls are reads. The gateway audits
every call with the actor, run, tool and outcome. It omits free text, arguments and results from the audit.

Each task gets a private agent conversation, a fresh run and a consultation. Its public task ID is the consultation
ID. A unique lane key distinguishes this protocol from ordinary questions that may join another run. The trigger
message carries the role, mode, isolation request and resolved target in its metadata. PostgreSQL commits the
conversation, message, consultation, run and outbox job together. The existing dispatch lock serializes task
admission. If no lane is available the transaction rolls back, so a failed tool call leaves no pending work.

An agent can copy itself or reach a teammate within the usual audience, agent settings, standing, budget and
stretch limits. Each self-copy consumes a level of the consultation chain. The child receives a self-contained
assignment. Even when both runs use the same agent, the assignment is an incoming message. An independent
reviewer starts with its own conversation and checks the evidence itself.

The capability list uses active accounts on the agent's computer within the workspace. An owner-only account
requires both the requesting person and the agent's owner to match its creator. A run with no person may choose
only workspace accounts. Catalogs supply the available models and effort levels. The executor checks the target
again on startup and resume and applies it to a run-local copy of the agent. The existing model gateway and account
policy still govern execution. A child retains its agent's tools and access.

Both isolation modes separate conversation and session state. Shared work uses the existing workspace.
Worktree mode records the request and instructs the child to use a separate checkout and report the branch and
commit, stopping before edits if unavailable. The engine does not create a checkout or provision an OS user.
The runner remains responsible for filesystem isolation.

Only the original parent run and agent in the same organization can inspect, steer or cancel a child. Status
returns a bounded, untrusted summary and IDs of files versioned by the run. Steering uses the run inbox and live
turn transport. A pending decision remains with the person. Unread steering expires with its target. A stop uses
the normal cancellation path, including the worker interrupt and pending card closure.

Asynchronous dispatch returns immediately. Wait mode subscribes to the child conversation before checking state
and returns on a run ending or pausing, caller interruption, or a bounded timeout. A timeout leaves the child active.
In either mode the consultation finish hook closes the open row and claims delivery once. A native result can return
while siblings still work. The existing notice and inbox mechanism wakes the parent without polling, including
when a child failed or supplied no usable answer.
