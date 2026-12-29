/**
 * Ordered changelog entry IDs (newest first), kept separate from the full bilingual history
 * (`changelog.ts`) so sidebar unread checks do not pull every release's prose into the initial shell.
 */
export const CHANGELOG_IDS = [
  "2026-12-24-agents-keep-their-word",
  "2026-12-24-password-card-waits",
  "2026-12-20-new-sounds",
  "2026-12-18-whatsapp-keep-draft",
  "2026-12-17-other-disks",
  "2026-12-13-routines-attention",
  "2026-12-10-conversation-tabs",
  "2026-12-09-approvals-in-words",
  "2026-12-09-whatsapp-direction",
  "2026-12-09-design-as-instagram",
  "2026-12-09-team-sectors",
  "2026-12-09-agent-settings-one-panel",
  "2026-12-09-routine-findings-home",
  "2026-12-09-long-pages",
  "2026-12-09-pinned-drag",
  "2026-12-09-agent-wallpaper",
  "2026-12-09-desktop-new-version",
  "2026-12-08-task-attachments",
] as const;

export type ChangelogId = (typeof CHANGELOG_IDS)[number];

/** How many IDs are newer than `lastSeen` (all of them when nothing was seen yet or `lastSeen` is unknown). */
export function unseenChangeIds(ids: readonly string[], lastSeen: string | null): number {
  if (!lastSeen) return ids.length;
  const at = ids.indexOf(lastSeen);
  return at === -1 ? ids.length : at;
}
