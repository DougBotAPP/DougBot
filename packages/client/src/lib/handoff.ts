/**
 * Another AI took the conversation over on this reply (`meta.handoff`, docs/adr/doug-0092-history-recall-and-session-
 * handoff.md, addendum 2026-12-18): the AI of the conversation's last run and this one's, named as the server wrote them.
 * The line under the reply says so; null for anything else.
 */
export function handoffOf(meta: unknown): { from: string; to: string } | null {
  const value = (meta as { handoff?: unknown } | null | undefined)?.handoff as
    | { from?: unknown; to?: unknown }
    | undefined;
  if (!value || typeof value.from !== "string" || typeof value.to !== "string") return null;
  const from = value.from.trim().slice(0, 80);
  const to = value.to.trim().slice(0, 80);
  return from && to && from !== to ? { from, to } : null;
}
