# doug-0245 · Marketplace teams by business sector

Accepted on 2026-12-26. Extends [the Marketplace](doug-0114-marketplace-bots-skills.md).

## Decision

A sector is a curated operation. Its card installs the default project with a single click, and its details allow a different project name. The catalog, pinned playbook and scheduled reports share each specialist's indicator. Examples are fictional. The checklist records a person's own review on that device and grants no access.

Sector agents start with their own “always ask” setting and skip automatic app grants, including the owner's personal connections. This is a narrower starting point for these imports under ADRs 0099, 0159 and 0173. Sector schedules stay paused even if an older client requests an immediate start. Each reports internally to the installer's DM after activation. Users can review sources and permissions before enabling them.

## Retry behavior

A workspace lock serializes operation imports. Agents, skill assignments, pinned context, routines, the sidebar folder and audit rows commit together. Realtime events wait for commit. The installer, workspace, sector and normalized project name identify one installation while its lead is active. The lead's existing server-side Marketplace stamp keeps the original receipt across catalog syncs. A retry returns that receipt and preserves subsequent edits. The original Autopilot operation retains its repeatable project names and optional immediate start.
