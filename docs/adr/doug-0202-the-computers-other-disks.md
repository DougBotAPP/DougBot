# doug-0202: An agent knows the other disks of a person's computer

Status: accepted, 2026-12-17. This instance's own. Adds to folder access on a person's computer
([0025](0025-connected-computers.md)) and to [doug-0044](doug-0044-bastidores.md).

## Context

On a Mac with several disks or partitions, the agent worked only where DougBot was installed and never got to the files
on the others. Four things added up to that:

- The agent was told that only its own folder is open and anything else is refused. It could ask for a folder with
  `request_folder_access`, but that takes an exact path, and nothing ever said another disk was there.
- An agent that guessed (`/Volumes`, the whole home, a disk that isn't there) had its guess shown to the person as a
  question whose "Allow" then failed, since the runner never opens those.
- `cp` from a disk into the agent's own folder was refused as work outside it, though that refusal's own advice is to
  copy the file in.
- macOS asks before a program reads a removable or network disk, and DougBot's app gave it no reason to show.

## Decision

1. **The runner lists the computer's other disks and the server tells the agent.** `apps/server/runner/disks.ts` reads
   the system's own list of mounts and `statfs`: never a folder, so listing asks macOS for nothing. Left out: the
   system's disk, what the Finder hides, installer images. The list goes in `hello.disks`, and again in a `pong` when a
   disk is plugged in or taken out. Both fields are optional, so the protocol's number stays.
2. **It is kept in `machines.disks`** and read by the agent in what it knows of the computer: each disk's name, path and
   size, and that it may ask for one, or for a folder on it. A folder it was allowed on a disk that isn't connected says
   so. Free space is only in `computer_status`: a number that moves would undo the prompt's cache.
3. **Permission does not change.** Seeing that a disk exists opens nothing: the person still allows it, once, in
   DougBot's app on that computer.
4. **A request that could never be allowed never reaches the person.** The runner refuses it to the agent (`unaskable`
   in `apps/server/runner/access.ts`) and says which disks there are.
5. **`cp` into the agent's folder may read from outside it.** Only the target counts, as with any other command that
   only reads. An option that names the target (`-t`, `--target-directory`) is checked by its value, for `cp`, `mv` and
   `ln`.
6. **The desktop app says why it reads a removable or network disk**, in each of its languages.

## Consequences

- A disk's name and path reach the server and the model, as folder names already do. Control characters in one leave the
  disk out, since a disk's name is whatever its owner, or whoever lent it, wrote.
- The list comes from the runner: a Mac gets it with the app's next update. Until then the agent is told nothing about
  disks, never that there are none.
- A runner in its box on Linux sees only what the box shows it, and a computer in system mode is the agents' own:
  neither reports disks.
