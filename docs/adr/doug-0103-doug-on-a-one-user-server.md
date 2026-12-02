# doug-0103: The Doug works on a workspace computer that runs every agent as one user

Status: accepted, 2026-11-30. This instance's own. Changes ADR 0175 (the right hand's computer) for one case.

## Context

ADR 0175 gives the right hand (the Doug) a place of its own per person on the workspace's own computer, and one
shared place for what the workspace reads, and only where that computer runs each agent as its own OS user
(`--system`). On a computer that runs every agent as one user it had no computer at all (`not_system`).

That case is common here: `--system` needs systemd built with `BPF_FRAMEWORK`, which Ubuntu's isn't, so an Ubuntu
server (this instance's own, among them) can only run the simple mode. There the Doug ran no command on the server:
asked to download a client's videos, it went through a person's Mac (doug-0100) instead, slowly, with the files on
that person's disk. The owner decided that, on such a server, the Doug should work on the server itself even though
its place there can't be kept apart from the other agents.

## Decision

1. **The shared seat on a one-user workspace computer.** `seatOn` (`packages/engine/src/right-hand-seats.ts`) gives
   the workspace's shared seat on its own computer whatever its mode; a person's own seat still needs `--system`
   (`not_system` otherwise: a person opening "their" Doug screen there is still refused).
2. **Every run that would have a seat uses the shared one there.** `runSeat` maps a person's own seat to the shared
   one when the workspace's own computer runs every agent as one user (`homeRunsOneUser`), so a person's private
   conversation with the Doug works in the same place as the channels. A run nobody asked for in a person's own
   conversation still has none.
3. **The Doug is told.** `seatState` says `oneUser`, and its prompt (`RIGHT_HAND_COMPUTER.oneUser` in
   `right-hand-prompt.ts`) says the place is the whole workspace's, private conversations included, that the other
   agents on that computer read its files, that a site signed in there is signed in for every conversation, and that
   work on files belongs there rather than on a person's own computer.
4. Persons' own computers keep doug-0100's rule: only a person's own seat, never the shared one.

## Consequences

- On an Ubuntu server the Doug runs commands, downloads and browses on the server.
- What it keeps there (files, browser sign-ins) is readable by every agent on that computer, of every workspace that
  computer serves, as their own folders already are in the simple mode (SELF_HOSTING.md). Whoever wants persons' places
  kept apart runs the workspace's computer with `--system` (Debian 13, or a Debian VM on an Ubuntu host).

## Addendum 2026-11-30: the right hand runs the operation

At the owner's request ("he is the owner of the operation"), two blocks go:

- **Every run works in the shared place on a one-user server.** `runSeat` returns the shared seat for every run of
  the right hand where the workspace's computer runs every agent as one user, a routine's report to one person's
  conversation included. Before, those runs had no computer at all (8 failed morning rounds in a week). No person's own
  place exists there to keep apart; the command policy and the audit log still hold every command.
- **It gives agents what the work needs.** `workspace_action set_agent_app` gives or takes an agent's connected app
  (`connector:*`) or a built-in ability (computer, browser, desktop, Drive, tasks, wiki, Vault, everything), the same
  `setAgentScopes` the agent's page calls, with Undo, at once when the person behind the run may manage agents and a
  card for whoever may otherwise. Approvals of sensitive actions don't change.

Its prompt also points it to `web_task` for website work wherever it has a computer.

The check that holds a change for a card when the conversation relayed outside content (`runReadOutside`, ADR 0117)
now reads the same window the run's context reads: after a "Nova sessão" (doug-0056), what came before the boundary
is out of the run's context and no longer counts. Measured in production the same day: in the owner's own DM, full of
web work from earlier days, `set_agent_app` always fell to a card; in a fresh session it applies at once, and an
outside read in the current session still holds it for a card.
