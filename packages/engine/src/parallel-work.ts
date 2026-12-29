import type { PubSub } from "@dougbot/adapters";
import { and, asc, type Database, type Executor, eq, inArray, or, schema, sql } from "@dougbot/db";
import { transcriptKeys } from "./authority";
import { effectiveBusyMessageModeInTx } from "./busy-mode";
import { markOrgResource } from "./cache";
import { publishChannelEvent } from "./events";
import { cutText, cutTextEnd } from "./format";
import type { Message, ReplyRef } from "./messages";
import { holdsMessages } from "./run-hold";
import {
  ACTIVE_RUN_STATUSES,
  othersHere,
  queueOnRun,
  removeUnread,
  type SiblingHeader,
  type SiblingRef,
  sentSince,
} from "./run-inbox";
import { inChannelRun, inCurrentSession } from "./run-scope";
import { type AgentRun, addRunStep, replyThreadOf, runStateColumns } from "./runs";
import { redactCredentials, scrubSignIns } from "./tool-detail";
import { untrustedBlock } from "./untrusted";

const { agentRuns, messages } = schema;

/**
 * Parallel work (docs/adr/doug-0038-parallel-work.md, amended by docs/adr/doug-0091-steer-like-lab.md): when an agent
 * has multiple active runs in one conversation (for instance, one paused on an approval and another answering a new
 * request), deterministic quote-to-sibling routing (`moveToSibling`) moves replies that quote a sibling run to that
 * run's inbox, and `alongsideHere` keeps each session aware of its siblings so they don't collide.
 */

export { MAX_PARALLEL_RUNS } from "./run-inbox";

/** SQL: an active run of the same agent in the same conversation as `run` (`heldHere` reads the conversation so). */
function sameConversation(
  run: Pick<AgentRun, "orgId" | "agentId" | "channelId" | "threadRootId" | "triggerMessageId">,
) {
  return and(
    eq(agentRuns.orgId, run.orgId),
    eq(agentRuns.agentId, run.agentId),
    eq(agentRuns.channelId, run.channelId),
    eq(agentRuns.background, false),
    inArray(agentRuns.status, [...ACTIVE_RUN_STATUSES]),
    or(eq(agentRuns.threadRootId, run.threadRootId), replyThreadOf(run) ? undefined : inChannelRun(sql`${agentRuns}`)),
  );
}

/** How many runs of the agent are active in this conversation, `run` included. */
export async function activeHere(
  db: Executor,
  run: Pick<AgentRun, "orgId" | "agentId" | "channelId" | "threadRootId" | "triggerMessageId">,
): Promise<number> {
  const [row] = await db
    .select({ n: sql<number>`count(*)`.mapWith(Number) })
    .from(agentRuns)
    .where(sameConversation(run));
  return row?.n ?? 0;
}

/** Delivery only consults wait state. Never write this projection back to a run. */
export const deliveryColumns = () => ({
  ...runStateColumns,
  transcript: sql<AgentRun["transcript"]>`case when ${agentRuns.status} in ('waiting_input','waiting_approval')
    then ${transcriptKeys("waitingForBrain", "pending", "outage")} end`,
});

/** Selection and trigger text come from the same statement, even when the request is just a steering note. */
export async function siblingRuns(db: Executor, run: SiblingRef, read?: SiblingHeader[]) {
  const rows = read ?? (await othersHere(db, run, "tasks")).runs;
  return rows.flatMap((row) =>
    row.task !== undefined &&
    row.id !== run.id &&
    !row.background &&
    row.orgId === run.orgId &&
    row.agentId === run.agentId &&
    row.channelId === run.channelId
      ? [{ run: row, task: row.task }]
      : [],
  );
}

/** The run a quote reply points at: the run that wrote the quoted message, or the one it asked. Null for none. */
export async function quotedRunId(db: Executor, message: Pick<Message, "orgId" | "meta">): Promise<string | null> {
  const quoted = (message.meta.replyTo as ReplyRef | undefined)?.messageId;
  if (typeof quoted !== "string") return null;
  const [row] = await db
    .select({ runId: messages.agentRunId })
    .from(messages)
    .where(and(eq(messages.orgId, message.orgId), eq(messages.id, quoted)))
    .limit(1);
  if (row?.runId) return row.runId;
  const [asked] = await db
    .select({ id: agentRuns.id })
    .from(agentRuns)
    .where(and(eq(agentRuns.orgId, message.orgId), eq(agentRuns.triggerMessageId, quoted)))
    .orderBy(sql`${agentRuns.createdAt} desc`)
    .limit(1);
  return asked?.id ?? null;
}

/** Rolls the move back: the message stays in the first run's inbox. */
class NotMoved extends Error {}

/**
 * A message that went into one run (`pending_message_ids` or `after_message_ids`) quotes another of the agent's runs
 * at work there: it moves to that run's inbox while still unread in the first, respecting the target run's
 * `busyMessageMode`. Null: read already, or the other run no longer takes messages; it stays where it was.
 */
export async function moveToSibling(
  db: Database,
  pubsub: PubSub | undefined,
  from: AgentRun,
  targetId: string,
  message: Message,
): Promise<AgentRun | null> {
  if (targetId === from.id || message.orgId !== from.orgId || message.channelId !== from.channelId) return null;
  const to = await db
    .transaction(async (tx) => {
      // Lock both ends in the same order even when two simultaneous replies cross.
      const pair = await tx
        .select(deliveryColumns())
        .from(agentRuns)
        .where(
          and(sameConversation(from), inArray(agentRuns.id, [from.id, targetId]), inCurrentSession(sql`${agentRuns}`)),
        )
        .orderBy(asc(agentRuns.id))
        .for("no key update");
      const target = pair.find((r) => r.id === targetId);
      if (pair.length !== 2 || !target || (await holdsMessages(tx, target))) return null;
      if (!(await removeUnread(tx, from, message.id))) return null;
      const after =
        target.status === "running" &&
        message.meta?.steerNow !== true &&
        (message.meta?.queueAfter === true ||
          (await effectiveBusyMessageModeInTx(tx, target.orgId, target.agentId)) === "queue");
      if (!(await queueOnRun(tx, target.id, message.id, { after }))) throw new NotMoved();
      await steeredInto(tx, message, from.id, target.id);
      return target;
    })
    .catch((e) => {
      if (e instanceof NotMoved) return null;
      throw e;
    });
  if (!to) return null;
  await addRunStep(db, from, "context", {
    redispatchedMessageIds: [message.id],
    reason: "sibling",
    toRunId: to.id,
  }).catch(() => undefined);
  await publishChannelEvent(pubsub, {
    type: "agent.run.redispatched",
    channelId: from.channelId,
    threadId: replyThreadOf(from),
    agentId: from.agentId,
    runId: from.id,
    newRunId: to.id,
    messageIds: [message.id],
  });
  return to;
}

/** The message's `steeredRunIds` names the run that has it now, never the one it left (receipts, the router). */
async function steeredInto(
  tx: Executor,
  message: Pick<Message, "id" | "orgId" | "createdAt">,
  from: string,
  to: string,
) {
  const runs = sql`(coalesce(${messages.meta}->'steeredRunIds', '[]'::jsonb) - ${from}::text - ${to}::text) || jsonb_build_array(${to}::text)`;
  await tx
    .update(messages)
    .set({ meta: sql`jsonb_set(${messages.meta}, '{steeredRunIds}', ${runs})` })
    .where(and(eq(messages.orgId, message.orgId), eq(messages.id, message.id), sentSince(message)));
  markOrgResource(message.orgId, "steeredMessages");
}

/** Corrections are appended to a request. Mask before cutting so the tail can't expose part of a credential. */
function taskExcerpt(task: string | null) {
  if (!task) return "(a task asked here)";
  const text = scrubSignIns(redactCredentials(task), "***").text.replace(/\s+/g, " ").trim();
  return text.length <= 300 ? text : `${cutText(text, 147)} … ${cutTextEnd(text, 150)}`;
}

/**
 * The context line of a run with siblings at work in the same conversation: what each other one works on, so the two
 * neither collide nor redo each other's work. Null when it works alone.
 */
export async function alongsideHere(db: Executor, run: SiblingRef, read?: SiblingHeader[]): Promise<string | null> {
  const others = await siblingRuns(db, run, read);
  if (others.length === 0) return null;
  return [
    "# Also at work here",
    untrustedBlock("your other active tasks here", others.map((o) => `- ${taskExcerpt(o.task)}`).join("\n")),
    "Your other sessions handle these tasks. Don't repeat them, answer for them or edit the same files or records concurrently. Mention any dependency.",
  ].join("\n");
}
