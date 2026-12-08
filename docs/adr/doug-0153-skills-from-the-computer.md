# ADR doug-0153: Skills from the person's computer

- Status: Accepted
- Date: 2026-12-07

## Context

A skill reaches the workspace by a GitHub link, a .zip of its folder, an agent's card or being written in the app
(ADR 0020). People who already work with Claude Code or Codex have their skills in folders on their own computer
(`~/.claude/skills`, `~/.codex/skills`, and `~/.agents/skills`, where skill installers put one skill for several CLIs).
To use them here they zipped each folder or pushed it to GitHub first, one by one, and people told us that was tedious.

The computer is usually connected already: its runner is how the person's agents work there (ADR 0025). The agents on
it never read those folders: a Claude Code turn starts with no settings sources (`--setting-sources ""`), so the
owner's own `CLAUDE.md`, skills and plugins cost no agent a token on every step and nothing planted in a checkout's
settings runs outside our checks (ADR 0117). That stays: what changes is how a skill gets into the workspace.

## Decision

1. Protocol 82 (`COMPUTER_SKILLS_PROTOCOL`, additive) gives the runner two read-only ops. `skills.find` lists every
   folder straight under `COMPUTER_SKILL_ROOTS` in the runner's home, with the first 8 KB of its `SKILL.md` (the
   frontmatter), its file count and bytes, at most 200 folders. `skills.read` returns one of those folders whole, in
   base64, up to 5 MB (`COMPUTER_SKILL_BYTES`, inside one frame). The folder must be one name straight under a root
   (`isComputerSkillFolder`, checked when the frame is parsed and again by the runner). The skill folder may be a link,
   as installers make them; inside it no link is followed, and `.git`, `node_modules` and caches are left out
   (`apps/server/runner/skill-folders.ts`). The contained runner already shows `~/.claude/skills` and
   `~/.codex/skills` read-only (doug-0080), so it needs nothing new.
2. A system-mode runner answers neither (`unsupported`): its home is root's and holds nobody's skills.
3. Only the person who connected the computer reads its folders, never an administrator: they are that person's own.
   The server lists the person's computers in the workspace with a state each (`ready`, `offline`, `outdated`,
   `system`) and each skill's name and description read from its frontmatter, a skill linked into several roots listed
   once, and whether it replaces one installed (`GET …/computer-skills`). Installing reads every folder picked and
   checks it before any is saved, as a GitHub link's picks are (`POST …/computer-skills`,
   `packages/engine/src/machine-skills.ts`). They are saved as uploads (`source: "upload"`), the team's or the person's
   own, by the same rules and limits as a .zip.
4. The apps make it one step. On the web, Instalar habilidade has a "Computador" tab that opens first when the
   computer has new skills, those already checked; the tabs are one word each ("Computador", "GitHub", "Enviar .zip",
   "Escrever"), so four fit a phone-wide dialog in Portuguese, and the strip slides sideways in a longer language. On
   the phone's own screen the tabs are a segmented control, where four don't fit, so it is a row over them that opens
   the same list in a sheet.

## Consequences

- A person with skills in Claude Code or Codex brings them in two clicks, files included.
- A skill brought this way doesn't follow its folder afterwards: it is a copy, updated by bringing it again. Following
  the folder, as a GitHub link is followed hourly, can come later with the computer's own changes.
- Nothing on the computer is read unless its owner opens the install and the computer is on.
- The agents keep working without the computer owner's personal settings, so a skill only reaches them through the
  workspace's library, where every agent and every person sees and governs it.
