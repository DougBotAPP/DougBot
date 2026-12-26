import { and, type Executor, eq, isNotNull, or, rowsOf, type SQL, schema, sql } from "@dougbot/db";
import { caches, cachesEnabled, hasOrgResource } from "../cache";
import { messagePartitionBounds, messagesCreatedAtIn } from "../message-partition";
import { routineBriefOf } from "../routine-brief";

/**
 * One CLI session per piece of work (docs/adr/doug-0068-agent-as-cli-session.md, addendum 2026-11-26). Every surface
 * that makes an agent work already puts that work in a conversation of its own: a task in its room or the thread it
 * holds, a file in its `file` channel, a routine in its room, a review decision in the thread the work was sent from,
 * a WhatsApp member in their conversation with the agent. The session is bound to the piece, not to where its message
 * happened to land, so a follow-up (a comment, a client's change in the Portal, the next firing) resumes it:
 *
 * - a task: its id, whichever of its conversations the run is in (`meta.issueId`, `run.issue_id`, or the task whose
 *   room or thread this is), so moving from its room to a thread it holds keeps the session;
 * - a live file: its id, from the file's own channel (an older app's "ask about this file" lands in the agent's DM
 *   and stays that conversation's);
 * - a routine: its id (`meta.routineBrief`, or `meta.routine` when it calls the agent in a conversation), one session
 *   for all its firings, its background run included;
 * - anything else: the conversation, as in §2.
 */

export type PieceKind = "task" | "file" | "routine" | "conversation";

export interface Piece {
  kind: PieceKind;
  /** What the binding's `conversation` holds: the piece's id, or the conversation's. */
  id: string;
}

type RunPiece = { orgId: string; channelId: string; issueId: string | null; triggerMessageId?: string };
type TriggerMeta = Record<string, unknown> | null | undefined;

const uuid = (v: unknown): string | null =>
  typeof v === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v) ? v : null;

function explicitPiece(run: RunPiece, meta: TriggerMeta): Piece | null {
  const brief = routineBriefOf(meta);
  if (brief && uuid(brief.routineId)) return { kind: "routine", id: brief.routineId };
  // A routine that calls the agent in a conversation (`meta.routine`): the routine's session too.
  const called = uuid((meta?.routine as { id?: unknown } | undefined)?.id);
  if (called) return { kind: "routine", id: called };
  const issueId = uuid(meta?.issueId) ?? run.issueId;
  return issueId ? { kind: "task", id: issueId } : null;
}

/** A trigger's metadata takes precedence over the task or file owning the conversation. Fetch all three
 * in one round trip when the trigger isn't already in hand. */
export async function pieceOf(db: Executor, run: RunPiece, conversation: string, meta?: TriggerMeta): Promise<Piece> {
  const trigger = meta === undefined && run.triggerMessageId;
  if (!trigger) {
    const known = explicitPiece(run, meta);
    if (known) return known;
  }
  const { issues, artifacts, messages } = schema;
  const [hasIssues, hasFileChannels] = cachesEnabled()
    ? await Promise.all([
        hasOrgResource(run.orgId, "issues", async () => {
          const [row] = await db.select({ id: issues.id }).from(issues).where(eq(issues.orgId, run.orgId)).limit(1);
          return Boolean(row);
        }),
        hasOrgResource(run.orgId, "fileChannels", async () => {
          const [row] = await db
            .select({ id: artifacts.id })
            .from(artifacts)
            .where(and(eq(artifacts.orgId, run.orgId), isNotNull(artifacts.conversationChannelId)))
            .limit(1);
          return Boolean(row);
        }),
      ])
    : [true, true];
  if (!trigger && !hasIssues && !hasFileChannels) {
    return { kind: "conversation", id: conversation };
  }
  const task = hasIssues
    ? db
        .select({ id: issues.id })
        .from(issues)
        .where(
          and(
            eq(issues.orgId, run.orgId),
            or(
              eq(issues.threadRootId, conversation),
              and(eq(issues.conversationChannelId, run.channelId), eq(issues.conversationRootId, conversation)),
              conversation === run.channelId ? eq(issues.conversationChannelId, run.channelId) : undefined,
            ),
          ),
        )
        .limit(1)
    : sql`null`;
  const file = hasFileChannels
    ? db
        .select({ id: artifacts.id })
        .from(artifacts)
        .where(and(eq(artifacts.orgId, run.orgId), eq(artifacts.conversationChannelId, run.channelId)))
        .limit(1)
    : sql`null`;
  const cachedTrigger =
    trigger && cachesEnabled() && !("rollback" in db)
      ? (caches.recentMessages.get(`${run.orgId}:${trigger}`) as { meta?: TriggerMeta } | undefined)
      : undefined;
  if (cachedTrigger) {
    const explicit = explicitPiece(run, cachedTrigger.meta);
    if (explicit) return explicit;
    if (!hasIssues && !hasFileChannels) return { kind: "conversation", id: conversation };
  }
  const selectTriggerMeta = (bound: SQL | undefined) =>
    db
      .select({ meta: messages.meta })
      .from(messages)
      .where(and(eq(messages.orgId, run.orgId), eq(messages.id, trigger as string), bound))
      .limit(1);
  const triggerBounds = trigger && !cachedTrigger ? messagePartitionBounds([trigger]) : null;
  const info =
    trigger && !cachedTrigger
      ? triggerBounds
        ? selectTriggerMeta(messagesCreatedAtIn(triggerBounds)).unionAll(selectTriggerMeta(undefined)).limit(1)
        : selectTriggerMeta(undefined)
      : sql`null`;
  const [row] = rowsOf<{ meta: TriggerMeta; task: string | null; file: string | null }>(
    await db.execute(sql`select (${info}) as meta, (${task}) as task, (${file}) as file`),
  );
  if (trigger && !cachedTrigger) {
    const explicit = explicitPiece(run, row?.meta);
    if (explicit) return explicit;
  }
  if (row?.task) return { kind: "task", id: row.task };
  if (row?.file) return { kind: "file", id: row.file };
  return { kind: "conversation", id: conversation };
}
