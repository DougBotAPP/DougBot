# doug-0216. Let's Get Cooking — coordinated development missions

Status: proposed, 2026-12-19. The personal planning queue and engine rules are implemented separately.

## Problem

One change to an API can require changes to a storefront and a mobile client. Three
passing test suites can still describe three incompatible revisions. At the same
time, an unrelated project should keep making progress. People should be able to
review the entire change from a mission thread without operating another console.

## Personal planning

Let's Get Cooking opens directly from navigation or from Tasks → Missions. A member groups their
own proposed missions by active task project. Each planning entry belongs to one
workspace and member. The entry references the original mission and project.
It contains no copies of titles, conversation text, paths or credentials.
The API checks the current owner, channel access and proposal state at read and
write time. Archived projects fall out of the view. Their proposals can be
reassigned. Removing an entry leaves the mission untouched.

The database serializes changes to the same proposal with a row lock. Adding it
twice to the same project preserves its position. Simultaneous attempts to put
it in different active projects conflict. An identity column orders each list.
After mutation the client fetches the current session's queue again.

Planning is intentionally independent of execution. This list never calls a
runner or starts a mission. Task projects convey no repository grants, and the
same proposal moving between computers cannot produce a runner reservation here.

## Single-mission launch

The Execution tab groups the same proposals and open missions by project.
A person selects one proposal, reviews the computer, executor, autonomy and
plan, and approves one start. The separate POST endpoint
`/organizations/{orgId}/missions/{missionId}/cooking-start` uses the ordinary
mission start. Inside a transaction it locks the proposed mission, checks
the owner, channel, current queue entry, active project, plan version, title,
agent, executor, command policy and connected computer before activation.
A concurrent approval loses the conditional status change. Runner calls happen
after commit. The UI reloads the server state even after an ambiguous failure.
An active mission means its plan has started, not that a task is running.
The queue never changes the mission's working folder or grants access.

## Automated execution design

Keep Missions as the unit of work. A delivery groups an ordered, immutable list of
missions in one organization. Each mission belongs to exactly one project and
repository. Independent missions need no delivery. Keep existing executor paths
unchanged. This proposed mode has no external orchestration dependency.

1. The server authenticates the member, checks mission and channel visibility,
   resolves project membership and explicit repository grants and calculates a
   canonical checkout ID. An empty grant list denies access. Never accept paths,
   grants, policy, evidence or author IDs from model text. Do not share filenames,
   messages, artifacts or runner credentials between organizations.
2. In a transaction, lock the runner pool, read its stable FIFO queue, live
   reservations and cursor, call `scheduleDevelopment`, then persist admissions
   and the cursor together. Send work only after commit. A paused project drains
   existing tasks. A full project retains its queued writers' priority. Only
   immutable reads of the same project and repository may share a checkout.
3. Require an idempotent claim and a monotonically increasing fencing token per
   reservation. Recheck permission and base on claim. A disconnected runner keeps
   its checkout reserved until termination is confirmed. Reject stale completions.
   Preserve patches and logs on interruption. Reconnect by attempt and event offset.
4. Use an isolated, disposable runner with a clean source snapshot and explicit
   resource limits. Exclude secrets, host configuration, setup hooks, unrelated
   repositories and outbound access by default. Never inherit automatic setup,
   environment copying or commit behavior from other mission executors.
5. Store append-only, server-sequenced check and reviewer records. Bind them to the
   organization, project, repository, mission, attempt, base, patch digest and policy
   revision. Recompute the digest from captured content. Verify artifact ownership
   and retention. `changeReadiness` requires each mandatory check to finish with
   exit zero and evidence. At least one authorized non-author approves after the last
   check. Each unresolved objection blocks independently.
6. Run the integration suite on the exact ordered set in a delivery. The latest
   matching run must pass with a retained artifact. `deliveryReadiness` evaluates
   the entire set. Missing or foreign members block it. Changed requirements issue
   a new manifest version. A fresh snapshot is required for every decision.
7. Awaiting owner is informational. Check authorization, current base and evidence
   again at every close or conclude path. Any eventual publish operation needs a
   separate explicit decision for the action and revisions. Multi-repository
   publication is not atomic. Record per-repository outcomes and stop on failure.

## Consequences and rollout

Migration 0283 stores personal planning entries. The GET and POST routes under
`/organizations/{orgId}/missions/cooking` have no runner side effects. The engine
exports deterministic admission and review rules. Persisted reservations, isolation
and authorization are prerequisites for enabling automated dispatch. Start disabled and
exercise two concurrent dispatchers, dropped connections, stale reports, revoked
grants, changed bases, cancellation and partial publication on disposable projects.
A read-only trial must show why each mission waits without exposing another
tenant's activity. Disabling dispatch must leave existing evidence recoverable.

## Running the preview

Open Let's Get Cooking from Conversations or Tools, select a project, write a goal and
request a plan. Review the plan before starting a mission. The workspace has a private
board, notes, per-project queue settings and limits on the number of projects each
lead can run concurrently. Migrations 0284 through 0288 store those settings,
reservations and specialist choices. Hiding the entry in settings only changes local
navigation for this account and workspace.

Ordinary planning does not require a second machine. The optional split execution
path requires a trusted operator to provision two computers paired by the same owner.
Set DOUG_COOKING_TARGET to a JSON object containing orgId, ownerId, modelHost
(the original machine UUID), machineId (the separate runner UUID), agents (a list of
approved agent UUIDs), and repos (a list of allowed directory identifiers).
The model sign-in stays on its original machine. Commands require explicit approval.
The separate runner must enforce isolation, reject paths outside its filtered copies
and provide the cooking-check-source validation command. Do not point it at a live
checkout or give it deployment credentials.

Leave catalog unset unless the operator also provides the optional broker. With
catalog set to true, /run/cooking/catalog.json supplies an array of id, name and
ready fields. A POST to /prepare on /run/cooking/broker.sock requests a copy by
id and project name. The broker must validate identifiers, filter secrets, prevent
path traversal and mark a prepared copy ready before returning success. This PR
does not install a host service, configure accounts or provide a production runner.

Temporary specialists return advice or proposed source for the leader to review.
They have no filesystem tools. Optional Jev routing can classify the requested model
tier or effort using categorical metadata. Local defaults apply without a judge.
This preview does not automatically merge, publish, deploy or write back to a repository.
