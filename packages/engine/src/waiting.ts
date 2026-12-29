import { and, asc, type Executor, eq, isNotNull, isNull, or, schema, sql } from "@dougbot/db";
import type * as AppApi from "@dougbot/ui/app-api";
import { readableChannelsQuery } from "./channels";
import { cutText } from "./format";
import {
  inboxVisible,
  type NotificationDeps,
  type NotificationKind,
  type NotificationLatest,
  type NotificationSource,
} from "./notifications";
import { mayHaveRows } from "./org-rows";
import { requirePermission } from "./organizations";
import { uuidFromText } from "./uuid";

const { agents, notifications, channels } = schema;

/**
 * "Esperando você" (ADR 0172): everything that waits on one person in a workspace, read from their inbox's waiting
 * rows. Each flow that blocks on a person already writes one there and resolves it when the wait ends (a question
 * answered, an approval decided, a secret given), so this is a view of the inbox and never a second record.
 */
export interface WaitingItem extends AppApi.WaitingItem<NotificationKind, NotificationSource> {}

/** The most one list holds: a person with more waiting reads the oldest first. */
export const MAX_WAITING = 100;
const QUESTION_CHARS = 280;

/** A question is its own words; anything else leads with its name (the action, the secret) over the reason. */
const questionOf = (kind: string, latest: NotificationLatest) =>
  cutText(
    ((kind === "agent_question" ? latest.text : latest.title) ?? latest.text ?? latest.title ?? "")
      .replace(/\s+/g, " ")
      .trim(),
    QUESTION_CHARS,
  );

/** What a routine found (doug-0165) says besides its title: why, by when, card and reply. */
const alertParts = (kind: string, latest: NotificationLatest) =>
  kind === "routine_alert"
    ? {
        ...(latest.text ? { detail: latest.text } : {}),
        ...(latest.dueAt ? { dueAt: latest.dueAt } : {}),
        ...(latest.card ? { card: latest.card } : {}),
        ...(latest.reply ? { reply: latest.reply } : {}),
      }
    : {};

/**
 * What waits on the person, oldest first, with how many. The inbox's rule decides what they still see (not done, not
 * snoozed, an approval only while they may decide it); an item asked in a conversation stays only while they can
 * still read that conversation, but for a routine's alert, which only loses its link there. Two statements whatever the number of items.
 */
export async function listWaiting(
  deps: NotificationDeps,
  userId: string,
  orgId: string,
  options: { channelId?: string } = {},
): Promise<{ items: WaitingItem[]; count: number }> {
  const { db } = deps;
  await requirePermission(db, userId, orgId, "read");
  // Check visibility before the limit, including when a full page of older questions has lost its audience.
  const ref = sql`${notifications.source}->>'channelId'`;
  const visible = readableChannelsQuery(
    db,
    orgId,
    userId,
    sql`${channels.id} = ${uuidFromText(ref)} and ${channels.deletedAt} is null`,
  )
    .limit(1)
    .as("visible");
  const rows = await db
    .select({
      id: notifications.id,
      kind: notifications.kind,
      actors: notifications.actors,
      source: notifications.source,
      latest: notifications.latest,
      createdAt: notifications.createdAt,
      visible: visible.id,
    })
    .from(notifications)
    .leftJoinLateral(visible, sql`true`)
    .where(
      and(
        inboxVisible(orgId, userId, deps.now?.() ?? new Date()),
        sql`${notifications.waiting}`,
        options.channelId ? sql`lower(${ref}) = ${options.channelId.toLowerCase()}` : undefined,
        or(isNull(ref), isNotNull(visible.id), eq(notifications.kind, "routine_alert")),
      ),
    )
    .orderBy(asc(notifications.createdAt), asc(notifications.id))
    .limit(MAX_WAITING);
  const items = rows.map((r) => {
    let source = r.source;
    // Routine alerts remain the person's own, without a link into an inaccessible conversation.
    if (!r.visible && r.kind === "routine_alert") {
      const { channelId: _c, threadId: _t, messageId: _m, dmId: _d, ...rest } = source;
      source = rest;
    }
    return {
      id: r.id,
      kind: r.kind as NotificationKind,
      asker: r.actors[0] ?? null,
      source: source as NotificationSource,
      question: questionOf(r.kind, r.latest as NotificationLatest),
      ...alertParts(r.kind, r.latest as NotificationLatest),
      since: r.createdAt.toISOString(),
    };
  });
  return { items, count: items.length };
}

/** What another agent asked a person and still waits, as an agent's prompt reads it. */
export interface WaitingOnPerson {
  agentName: string;
  channelId: string | null;
  question: string;
}

const MAX_IN_PROMPT = 8;

/**
 * What other agents asked this person and nobody answered yet: one statement, read before a turn that may ask them
 * something more. This conversation's come first, then the oldest, so the cap never drops the ones the prompt quotes.
 */
export async function waitingOnPerson(
  db: Executor,
  orgId: string,
  userId: string,
  exceptAgentId: string,
  channelId: string,
): Promise<WaitingOnPerson[]> {
  if (!(await mayHaveRows(db, orgId, "waitingNotifications"))) return [];
  const asker = uuidFromText(sql`${notifications.actors}->0->>'id'`);
  // A routine's private alert never competes for the places reserved for local questions.
  const conversation = sql<string | null>`case when ${notifications.kind} <> 'routine_alert'
    then lower(${notifications.source}->>'channelId') end`;
  const rows = await db
    .select({
      agentName: agents.name,
      kind: notifications.kind,
      channelId: conversation,
      latest: notifications.latest,
    })
    .from(notifications)
    .innerJoin(agents, and(eq(agents.orgId, notifications.orgId), eq(agents.id, asker)))
    .where(
      and(
        inboxVisible(orgId, userId, new Date()),
        sql`${notifications.waiting}`,
        sql`${notifications.actors}->0->>'type' = 'agent'`,
        sql`${agents.id}::text <> ${exceptAgentId.toLowerCase()}`,
      ),
    )
    .orderBy(
      sql`(${conversation} is distinct from ${channelId.toLowerCase()})`,
      asc(notifications.createdAt),
      asc(notifications.id),
    )
    .limit(MAX_IN_PROMPT + 1);
  return rows.map((r) => ({
    agentName: r.agentName,
    channelId: r.channelId,
    question: questionOf(r.kind, r.latest as NotificationLatest),
  }));
}

/**
 * "# Already waiting on this person", read on a turn that may ask them something; null with nothing waiting. Only
 * what was asked in this conversation is quoted: the rest is counted, since the people here may not read where it
 * was asked.
 */
export function waitingOnPersonBlock(rows: WaitingOnPerson[], channelId: string): string | null {
  if (rows.length === 0) return null;
  const hereId = channelId.toLowerCase();
  const asked = rows.filter((r) => r.channelId?.toLowerCase() === hereId);
  const here = asked.slice(0, MAX_IN_PROMPT);
  const elsewhere = rows.length - asked.length;
  const more = rows.length > MAX_IN_PROMPT ? "or more " : "";
  return [
    "# Already waiting on this person",
    "Other agents asked the person you answer for these, and nobody answered yet:",
    ...here.map((r) => `- ${r.agentName}, here: "${cutText(r.question, 200)}"`),
    // The read stops one past the cap, this conversation's first: past it, where the rest was asked is unknown.
    ...(asked.length > here.length ? ["- more, here or in other conversations"] : []),
    ...(elsewhere > 0 ? [`- ${elsewhere} ${more}in other conversations`] : []),
    "Don't pile a new question on these. If one of them already covers what you need, wait for its answer. If yours can wait, go on with what you can do and say what you need in your reply. Ask only what blocks you, in one question.",
  ].join("\n");
}
