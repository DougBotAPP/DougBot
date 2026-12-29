export const ROUTINE_EVENTS = [
  "sentry.issue_created",
  "github.pr_opened",
  "issue.created",
  "issue.status_changed",
  "issue.assigned",
  "issue.overdue",
  "deploy.succeeded",
  /** A comment or reply on a file in Frame.io (its webhook, `webhooks.ts`). */
  "frameio.comment_created",
  /** A file finished uploading to Frame.io, a new version of one included. */
  "frameio.file_uploaded",
  /** New mail in a watched mailbox folder (only through an `email` trigger: it needs a watch). */
  "email.received",
  /** A call to the routine's own address (only through a `webhook` trigger: ADR 0106). */
  "webhook.received",
  /** A message to the workspace's Telegram bot: a private chat with it, or one that mentions or answers it (ADR 0170). */
  "telegram.message",
  /** Kanban board events (ADR doug-0089). */
  "kanban.card_created",
  "kanban.card_moved",
  "kanban.card_updated",
  "kanban.card_stale",
  "kanban.card_due_soon",
  /** WhatsApp proactive events (ADR doug-0089). */
  "whatsapp.message_received",
  "whatsapp.needs_person",
  "whatsapp.chat_unanswered",
  /** Calendar proactive events (ADR doug-0089). */
  "calendar.event_starting_soon",
  "calendar.event_ended",
  /** Approval portal proactive events (ADR doug-0089). */
  "portal.adjust_requested",
  "portal.post_approved",
  /**
   * A notification from a connected MCP server (docs/adr/doug-0159-mcp-events.md): only through the routine's
   * `mcp_event_subscriptions`, which say which server and which notifications.
   */
  "mcp.event",
] as const;
export type RoutineEvent = (typeof ROUTINE_EVENTS)[number];

/** The app sets up mail and webhook watches separately from ordinary events. */
export type AppRoutineEvent = Exclude<RoutineEvent, "email.received" | "webhook.received">;
