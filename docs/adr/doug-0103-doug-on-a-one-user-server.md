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
