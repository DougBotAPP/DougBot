/**
 * The room each pushed page asks for on a big screen, pure and unit-tested (docs/adr/doug-0237-big-screens.md). A page
 * not named here is one of reading, settings or a form and stands in a centred column (`READING_WIDTH`).
 */

/** What is worked on across its whole width: on an iPhone Duo open it takes both of the book's pages. */
export const SPREAD: ReadonlySet<string> = new Set([
  "board/[id]",
  "canvas/[id]",
  "kanban/[id]",
  "media/index",
  "portal/client/[id]",
  "review/[id]",
  "review/edit/[id]",
  "slides/[id]",
  "slides-show/[id]",
  "spreadsheet/[id]",
  "table",
  "wiki-map",
]);

/** What fills the page it has, a page of a book or an iPad's. */
export const FULL: ReadonlySet<string> = new Set([
  "(tabs)",
  "agent/[id]",
  "block/[id]",
  "chat/[channelId]",
  "central",
  "connectors/[id]",
  "dashboards",
  "document/[id]",
  "drive/index",
  "issues/index",
  "kanban/index",
  "me/scan",
  "me/team-server",
  "marketplace",
  "media/[id]",
  "media/new",
  "review/index",
  "slide-layout/[id]",
  "slide-text/[id]",
  "team",
  "whatsapp/[account]",
  "whatsapp/chat",
]);

/** What opens over the page and leaves it there: the stack's sheets and modals (`app/(app)/_layout.tsx`). */
export const OVER: ReadonlySet<string> = new Set([
  "agent-info/[id]",
  "agent-switch/[id]",
  "alert/[id]",
  "answer-map",
  "approval/[id]",
  "browser-profile/[profileId]",
  "call",
  "call-invite",
  "call-invite-agent",
  "call-start",
  "chart",
  "code",
  "computer-setup",
  "computer/[agentId]",
  "consultation/[id]",
  "file-share",
  "file/[id]",
  "images",
  "join-requests",
  "me/add-workspace",
  "new",
  "new-channel",
  "new-chat",
  "phone-call",
  "push-ask",
  "scroll-test",
  "settings-sheet",
  "settings/vault-sheet",
  "share-to",
  "switch-computer/[machineId]",
  "usage-sheet",
  "whatsapp/media",
  "whatsapp/new",
  "whatsapp/photo",
  "wiki-new",
  "workspaces-sheet",
]);

export type Room = "full" | "reading" | "sheet" | "window";

export function roomOf(name: string, presentation?: string): Room {
  if (presentation === "formSheet") return "sheet";
  if (presentation && presentation !== "card") return "window";
  return FULL.has(name) || SPREAD.has(name) ? "full" : "reading";
}
