# doug-0160: Agents on several computers of one account, working in one conversation

Status: accepted, 2026-12-08. This instance's own. Amends ADR 0025 (connected computers) and the rule of external
provisioning that a brought computer is never an agent's home (`setWorkspaceComputers`); builds on ADR 0034 and 0095
(`ask_agent`, `tell_agent`), ADR 0074 (the router), doug-0036 (the Drive) and doug-0076 (measuring a computer).

## Context

- A person with a PC and a notebook wants to split a large piece of work between the two: one agent on each computer,
  in the same channel, each doing its part at the same time.
- Agents already talk to each other in a channel (`tell_agent`, `ask_agent`, mentions), and each agent already has a
  home computer (`agents.machine_id`). What was missing was knowing where each one runs: no prompt, router, tool or
  screen said which computer an agent works on, so the lead of a channel couldn't send the build to the PC and the
  tests to the notebook, and people couldn't see that the conversation spans two computers.
- Where the workspace has its own computer (`MACHINE_PROVISIONING` not `off`), a computer a person brought was never an
  agent's home: the two-computer case couldn't be set up at all there.
- One person often has several workspaces (ADR 0183), each with its own computers. A computer connected in one of them
  was invisible from the others.

## Decision

### 1. A brought computer can be the home of its pairer's agents

`mayBeHomeFor(machine, actorId, administrator)` in `packages/engine/src/machines.ts`: a computer may be an agent's home
when the old rule says so (`mayBeHome`), or when the person setting it is an administrator, or when that person paired
the computer. `setAgentComputerTarget` uses it and refuses the rest with `device.not_home` as before; the AI picker
(`candidateMachines` in `brain-settings.ts`) offers a member only the brought computers they paired. The team cache is
dropped when a home changes.

### 2. Every place an agent reads its team says where each teammate works

One reading, `agentMachines(db, orgId, agentIds)` in `packages/engine/src/machine-channels.ts`: each agent's home with
its name, system, whether it is online, how many runs it has going and the measured limit when one was applied
(doug-0076), and whether the computer was brought from another workspace (§4). It feeds:

- `loadTeam` (`machineId`) and "# Your team" (`computer: NAME`, only when the team spans two or more computers; that
  block may be cached, so it names the computer and never its state).
- "# Your teammates now" and "# Where you are", which are read every turn: each agent here with its computer, online or
  not and how busy, and, when the conversation's agents span two or more computers, "# Computers in this conversation"
  (`multiMachinePrompt`): which agent is on which computer, and that large work is split with `tell_agent` and
  `ask_agent` in parallel, with files handed over as Drive files (`artifact_ids`), each part naming its computer.
- The channel lead's instructions gain one line when its channel spans computers (`channelLeadPrompt`,
  `MULTI_MACHINE_LEAD_LINE`).
- The router's candidates (`RoutingCandidate.machine`) and Jev's routing request (`computer`), only when they span two
  or more computers, so "on the notebook" picks the agent there.
- `find_agent` takes `machine` (a computer's name, or its start, or its id) and `online_only`, and says where each agent
  works when they span computers.
- `tell_agent` and `ask_agent` return the colleague's computer in `data.machine`, and say it in words when it isn't the
  caller's own.

Nothing changes for a team on one computer: every addition is shown only from two computers up.

### 3. The apps show it

`listChannelMembers` returns each agent's `machine` (`id`, `name`, `os`, `online`, `linked`). The rule both apps share
is `packages/client/src/lib/channel-machines.ts` (`channelComputers`, `spansComputers`, `agentComputer`): nothing shows
until the agents span two computers. The web shows the computers as labels in the channel's header
(`components/computer/CrossMachine.tsx`, `ChannelComputers`) and the computer beside each agent in the members column
(`AgentComputerBadge`); the phone says it on the agent's line in the channel's members sheet.

### 4. A person's own computers across their workspaces

`listAccountPersonalMachines` lists the computers a person paired in any workspace they are an active member of (their
own, `belongs_to_workspace = false`), each with its workspace and whether it is this workspace's (`native`), brought
here already (`linked`) or can be (`available`). `account_machine_links` (made at boot by `EXTRA_COLUMNS`; erased by a
workspace reset) records a computer brought into another workspace: `linkAccountMachine` refuses someone else's computer
as not found and one already in this workspace (`machine_link.same_workspace`); `unlinkAccountMachine` is for whoever
brought it or an administrator. Both are audited (`machine.linked`, `machine.unlinked`).

A link is checked again on every read (`resolveOrgMachine`, `linkHolds`): the person must still be an active member of
both workspaces and still own the computer, which must still be in its workspace. Leaving either workspace, or the
computer changing hands, ends what the link shows without anyone deleting it.

Routes: `GET /api/app/account/machines?orgId=`, `GET`/`POST /api/app/organizations/{orgId}/machine-links` and
`DELETE …/machine-links/{machineId}`. Clients `useAccountMachines`, `useMachineLinks`, `useLinkMachine`; the web's
Settings › Devices (`AccountComputersCard`) and the phone's (`features/devices/AccountComputers.tsx`) bring or take one
out in one tap.

### What a link does not do yet

A brought computer is seen in the other workspace (name, state, `linked` in the prompts and the apps), but agents of
that workspace don't run on it. `agents` reaches its computer through a foreign key on `(org_id, machine_id)`, and the
hub routes and the runner learns its agents per workspace (`machineAgents(db, orgId, machineId)`, the `agents` frame of
the socket's workspace): running another workspace's agent on it needs the runner to serve several workspaces on one
socket, a protocol change of its own. Until then, the two-computer case is two computers in one workspace (§1), which
works end to end; the links are its view across workspaces.

## Consequences

- A person can pair a PC and a notebook, give each an agent and have the channel's lead split the work between them,
  with every agent knowing where its colleagues run.
- More prompt text only where it matters (two or more computers); the team block stays cacheable.
- The external-provisioning rule is narrower: a brought computer is a home for the agents its pairer (or an administrator) puts
  on it, never for someone else's.
- One new table, outside the numbered migrations, classified for workspace resets.
