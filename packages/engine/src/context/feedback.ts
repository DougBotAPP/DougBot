import type { PubSub } from "@dougbot/adapters";
import { and, asc, type Database, eq, gte, inArray, isNotNull, isNull, lte, schema, sql } from "@dougbot/db";
import { invalidateChannelLatest } from "../cache";
import { requireChannelAccess } from "../channels";
import { NotFoundError, ValidationError } from "../errors";
import { publishChannelEvent } from "../events";
import type { Judge } from "../judge";
import { getMessage, groupReactions } from "../messages";
import { notifyReaction } from "../notification-producers";
import { enqueue } from "../outbox";
import type { Approval } from "../tools/gateway";
import {
  type ConsolidateResult,
  changesPermissions,
  checkContent,
  consolidateItem,
  looksLikeSecret,
  type MemoryJudging,
} from "./items";
import { recordOutcome } from "./outcomes";
import { proposeFromItem } from "./proposals";

const { messageReactions, contextUsage, contextItems, messages } = schema;

const excerpt = (t: string, n = 120) => (t.length > n ? `${t.slice(0, n - 1)}…` : t).replace(/\s+/g, " ");

/**
 * A refused approval teaches the agent (with the reason) and is recorded as
 * an outcome. Verified: a person decided. Called after the decision commits.
 */
export async function learnFromRefusal(
  deps: { db: Database; pubsub?: PubSub; judge?: Judge; memory?: MemoryJudging },
  approval: Approval,
): Promise<ConsolidateResult | null> {
  if (approval.status !== "refused") return null;
  const outcome = await recordOutcome(deps.db, {
    orgId: approval.orgId,
    kind: "approval_refused",
    agentId: approval.agentId,
    runId: approval.runId,
    subject: `${approval.tool}`,
    summary: `${approval.title}${approval.reason ? ` — ${approval.reason}` : ""}`,
    source: "approval",
    channelId: approval.channelId,
    threadRootId: approval.threadRootId,
  });
  const reason = approval.reason?.trim();
  if (reason && (looksLikeSecret(reason) || (await changesPermissions(deps.judge, approval.orgId, reason))))
    return null;
  const at = new Date().toISOString();
  const res = await consolidateItem(
    deps.db,
    {
      orgId: approval.orgId,
      kind: "lesson",
      scopeType: "agent",
      scopeId: approval.agentId,
      agentId: approval.agentId,
      subject: `refused ${approval.tool} ${reason ?? ""}`,
      content: reason
        ? `"${excerpt(approval.title)}" was refused: ${excerpt(reason, 300)}`
        : `"${excerpt(approval.title)}" was refused by a person.`,
      sourceIds: [approval.id, outcome.id],
      channelIds: [approval.channelId],
      trust: "high",
      evidence: [
        { type: "human", ref: approval.id, at },
        { type: "outcome", ref: outcome.id, at },
      ],
      confidence: 0.9,
      userControlled: true,
    },
    deps.memory ?? { judge: deps.judge },
  );
  await proposeFromItem(deps, res.item);
  return res;
}

// Keep the full correction for search and expand. The earlier reply is only
// context and cannot close the quote early (e.g. a JSON field in the reply).
export function correctionContent(reply: string, correction: string) {
  return `A person corrected "${excerpt(reply).replaceAll('"', "”")}": ${correction}`;
}

const UUIDV7_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const PARTITION_SLACK_MS = 60_000;

function uuidv7TimestampMs(id: string): number | null {
  if (!UUIDV7_RE.test(id)) return null;
  const ms = Number.parseInt(id.slice(0, 8) + id.slice(9, 13), 16);
  return Number.isFinite(ms) ? ms : null;
}

function messagePartitionBounds(ids: readonly string[]): { min: Date; max: Date } | null {
  let min = Number.POSITIVE_INFINITY;
  let max = Number.NEGATIVE_INFINITY;
  for (const id of ids) {
    const ms = uuidv7TimestampMs(id);
    if (ms === null) return null;
    if (ms < min) min = ms;
    if (ms > max) max = ms;
  }
  return Number.isFinite(min)
    ? { min: new Date(min - PARTITION_SLACK_MS), max: new Date(max + PARTITION_SLACK_MS) }
    : null;
}

export interface CorrectionFeedbackItem {
  id: string;
  agentId: string | null;
  createdByKind: string;
  createdById: string | null;
}

// A vote on a later reply is weak evidence, not proof of causation. Count only
// the correcting person's current votes in this channel, once per run and sign.
// Removed reactions, deleted replies and agent reactions contribute nothing.
export async function correctionFeedback(
  db: Database,
  orgId: string,
  agentId: string,
  channelId: string,
  ids: string[],
  prefetched?: readonly CorrectionFeedbackItem[],
) {
  const scores = new Map<string, number>();
  if (!ids.length) return scores;
  const wanted = new Set(ids);
  const entries: { id: string; createdById: string }[] = [];
  if (prefetched) {
    const seen = new Set<string>();
    for (const item of prefetched) {
      if (
        wanted.has(item.id) &&
        !seen.has(item.id) &&
        item.agentId === agentId &&
        item.createdByKind === "person" &&
        item.createdById
      ) {
        seen.add(item.id);
        entries.push({ id: item.id, createdById: item.createdById });
      }
    }
  } else {
    const rows = await db
      .select({ id: contextItems.id, createdById: contextItems.createdById })
      .from(contextItems)
      .where(
        and(
          eq(contextItems.orgId, orgId),
          eq(contextItems.agentId, agentId),
          eq(contextItems.createdByKind, "person"),
          isNotNull(contextItems.createdById),
          inArray(contextItems.id, ids),
        ),
      );
    for (const row of rows) {
      if (row.createdById) entries.push({ id: row.id, createdById: row.createdById });
    }
  }
  if (entries.length === 0) return scores;

  // Step 1: Probe `message_reactions` via its covering partial index for human +1/-1 votes.
  // Early-returns when no correcting person voted, avoiding all `messages` partitions and `context_usage`.
  const userIds = [...new Set(entries.map((e) => e.createdById))];
  const votes = await db
    .select({
      messageId: messageReactions.messageId,
      userId: messageReactions.userId,
      reaction: messageReactions.reaction,
    })
    .from(messageReactions)
    .where(
      and(
        eq(messageReactions.orgId, orgId),
        isNotNull(messageReactions.userId),
        inArray(messageReactions.userId, userIds),
        inArray(messageReactions.reaction, ["+1", "-1"]),
      ),
    );
  if (votes.length === 0) return scores;

  const votesByMsgUser = new Map<string, { pos: boolean; neg: boolean }>();
  const msgIdSet = new Set<string>();
  for (const v of votes) {
    if (!v.userId) continue;
    msgIdSet.add(v.messageId);
    const key = `${v.messageId}\0${v.userId}`;
    let entry = votesByMsgUser.get(key);
    if (!entry) {
      entry = { pos: false, neg: false };
      votesByMsgUser.set(key, entry);
    }
    if (v.reaction === "+1") entry.pos = true;
    else if (v.reaction === "-1") entry.neg = true;
  }
  const msgIds = [...msgIdSet];
  if (msgIds.length === 0) return scores;

  // Step 2: Derive UUIDv7 `[minTs - 60s, maxTs + 60s]` bounds to prune `messages` partitions and join only `context_usage`.
  const bounds = messagePartitionBounds(msgIds);
  const itemIds = entries.map((e) => e.id);
  const usedRows = await db
    .select({
      itemId: contextUsage.itemId,
      runId: contextUsage.runId,
      messageId: messages.id,
    })
    .from(messages)
    .innerJoin(
      contextUsage,
      and(
        eq(contextUsage.orgId, orgId),
        eq(contextUsage.runId, messages.agentRunId),
        inArray(contextUsage.itemId, itemIds),
      ),
    )
    .where(
      and(
        eq(messages.orgId, orgId),
        eq(messages.channelId, channelId),
        eq(messages.authorAgentId, agentId),
        isNull(messages.deletedAt),
        isNotNull(messages.agentRunId),
        inArray(messages.id, msgIds),
        ...(bounds ? [gte(messages.createdAt, bounds.min), lte(messages.createdAt, bounds.max)] : []),
      ),
    );

  const creatorByItem = new Map(entries.map((e) => [e.id, e.createdById]));
  const runsByItem = new Map<string, { pos: Set<string>; neg: Set<string> }>();
  for (const row of usedRows) {
    const creator = creatorByItem.get(row.itemId);
    if (!creator) continue;
    const vote = votesByMsgUser.get(`${row.messageId}\0${creator}`);
    if (!vote) continue;
    let counts = runsByItem.get(row.itemId);
    if (!counts) {
      counts = { pos: new Set<string>(), neg: new Set<string>() };
      runsByItem.set(row.itemId, counts);
    }
    if (vote.pos) counts.pos.add(row.runId);
    if (vote.neg) counts.neg.add(row.runId);
  }
  for (const [id, { pos, neg }] of runsByItem) {
    const positive = pos.size;
    const negative = neg.size;
    scores.set(id, (0.02 * (positive - negative)) / (positive + negative + 2));
  }
  return scores;
}

/**
 * A person corrects an agent's reply ("edits to an agent's output"): stored
 * as a verified lesson for that agent, with the reply and the correction as
 * sources.
 */
export async function correctAgentMessage(
  deps: { db: Database; pubsub?: PubSub; judge?: Judge; memory?: MemoryJudging },
  userId: string,
  orgId: string,
  messageId: string,
  correction: string,
): Promise<ConsolidateResult> {
  const message = await getMessage(deps.db, orgId, messageId);
  if (!message || message.deletedAt) throw new NotFoundError("Message not found");
  await requireChannelAccess(deps.db, userId, orgId, message.channelId);
  if (message.authorType !== "agent" || !message.authorAgentId)
    throw new ValidationError("Only agent replies can be corrected");
  const text = correction.trim();
  if (!text) throw new ValidationError("The correction is empty");
  checkContent(text);
  const res = await consolidateItem(
    deps.db,
    {
      orgId,
      kind: "lesson",
      scopeType: "agent",
      scopeId: message.authorAgentId,
      agentId: message.authorAgentId,
      subject: `correction ${excerpt(text, 80)}`,
      content: correctionContent(message.body, text),
      sourceIds: [message.id],
      channelIds: [message.channelId],
      trust: "high",
      evidence: [{ type: "human", ref: `${message.id}:${userId}`, at: new Date().toISOString() }],
      confidence: 0.85,
      userControlled: true,
      createdByKind: "person",
      createdById: userId,
    },
    deps.memory ?? { judge: deps.judge },
  );
  await proposeFromItem(deps, res.item);
  return res;
}

/** `+1`, `-1` or one emoji (no spaces, short). */
export const isValidReaction = (reaction: string) =>
  reaction === "+1" ||
  reaction === "-1" ||
  (/\p{Extended_Pictographic}/u.test(reaction) && !/\s/.test(reaction) && reaction.length <= 16);

/** How an agent's emoji is stored: 👍/👎 as `+1`/`-1`, like the app does for people. */
export const normalizeReaction = (emoji: string) => {
  const e = emoji.trim().replace(/\uFE0F/g, "");
  return e === "👍" ? "+1" : e === "👎" ? "-1" : emoji.trim();
};

/** Adds a reaction. 👍/👎 on an agent's reply adjust the relevance of the context it used, via a job. */
export async function addReaction(
  db: Database,
  userId: string,
  orgId: string,
  messageId: string,
  reaction: string,
  pubsub?: PubSub,
) {
  const message = await getMessage(db, orgId, messageId);
  if (!message || message.deletedAt) throw new NotFoundError("Message not found");
  await requireChannelAccess(db, userId, orgId, message.channelId);
  if (!isValidReaction(reaction)) throw new ValidationError("reaction must be +1, -1 or an emoji");
  const added = await db.transaction(async (tx) => {
    const inserted = await tx
      .insert(messageReactions)
      .values({ orgId, messageId, userId, reaction })
      .onConflictDoNothing()
      .returning({ messageId: messageReactions.messageId });
    if (inserted.length > 0 && message.authorType === "agent" && (reaction === "+1" || reaction === "-1")) {
      await enqueue(tx, { orgId, kind: "context.feedback", payload: { messageId, reaction } });
    }
    return inserted.length > 0;
  });
  const reactions = await listReactions(db, orgId, messageId);
  invalidateChannelLatest(orgId, message.channelId);
  await publishChannelEvent(pubsub, { type: "message.reactions", channelId: message.channelId, messageId, reactions });
  // The author of a person's message hears it; never of their own reaction.
  if (added && message.authorType === "person" && message.authorUserId !== userId) {
    await notifyReaction({ db, pubsub }, { orgId, messageId, userId }).catch(() => {});
  }
  return reactions;
}

export async function removeReaction(
  db: Database,
  userId: string,
  orgId: string,
  messageId: string,
  reaction: string,
  pubsub?: PubSub,
) {
  const message = await getMessage(db, orgId, messageId);
  if (!message || message.deletedAt) throw new NotFoundError("Message not found");
  await requireChannelAccess(db, userId, orgId, message.channelId);
  await db
    .delete(messageReactions)
    .where(
      and(
        eq(messageReactions.orgId, orgId),
        eq(messageReactions.messageId, messageId),
        eq(messageReactions.userId, userId),
        eq(messageReactions.reaction, reaction),
      ),
    );
  const reactions = await listReactions(db, orgId, messageId);
  invalidateChannelLatest(orgId, message.channelId);
  await publishChannelEvent(pubsub, { type: "message.reactions", channelId: message.channelId, messageId, reactions });
  return reactions;
}

/** Reactions visible to a person only while they can read the message's channel. */
export async function listMessageReactions(db: Database, userId: string, orgId: string, messageId: string) {
  const message = await getMessage(db, orgId, messageId);
  if (!message || message.deletedAt) throw new NotFoundError("Message not found");
  await requireChannelAccess(db, userId, orgId, message.channelId);
  return listReactions(db, orgId, messageId);
}

/** Reactions on a message, in the order they were first given, with who reacted (people and agents). */
export async function listReactions(db: Database, orgId: string, messageId: string) {
  const rows = await db
    .select({ reaction: messageReactions.reaction, userId: messageReactions.userId, agentId: messageReactions.agentId })
    .from(messageReactions)
    .where(and(eq(messageReactions.orgId, orgId), eq(messageReactions.messageId, messageId)))
    .orderBy(asc(messageReactions.createdAt));
  return groupReactions(rows);
}

/**
 * A reaction by an agent (the `react` tool): an acknowledgement instead of a
 * reply. Never feedback: only people's 👍/👎 teach an agent (`context.feedback`).
 */
export async function addAgentReaction(
  db: Database,
  input: { orgId: string; agentId: string; messageId: string; reaction: string },
  pubsub?: PubSub,
  options: { notify?: boolean } = {},
) {
  const message = await getMessage(db, input.orgId, input.messageId);
  if (!message || message.deletedAt) throw new NotFoundError("Message not found");
  if (!isValidReaction(input.reaction)) throw new ValidationError("reaction must be one emoji");
  const inserted = await db
    .insert(messageReactions)
    .values({ orgId: input.orgId, messageId: input.messageId, agentId: input.agentId, reaction: input.reaction })
    .onConflictDoNothing()
    .returning({ messageId: messageReactions.messageId });
  const reactions = await listReactions(db, input.orgId, input.messageId);
  invalidateChannelLatest(input.orgId, message.channelId);
  await publishChannelEvent(pubsub, {
    type: "message.reactions",
    channelId: message.channelId,
    messageId: input.messageId,
    reactions,
  });
  // A person's message: its author hears the agent reacted.
  if (inserted.length > 0 && message.authorType === "person" && options.notify !== false) {
    await notifyReaction(
      { db, pubsub },
      { orgId: input.orgId, messageId: input.messageId, agentId: input.agentId },
    ).catch(() => {});
  }
  return { message, reactions };
}

/**
 * Job `context.feedback`: a 👍 raises (a 👎 lowers) the relevance of the
 * context items the run behind that reply used. The reaction also shows up
 * in the next reflection of the thread as human feedback.
 */
export async function applyReactionFeedback(
  db: Database,
  input: { orgId: string; messageId: string; reaction: string },
) {
  const [m] = await db
    .select({ runId: messages.agentRunId })
    .from(messages)
    .where(and(eq(messages.orgId, input.orgId), eq(messages.id, input.messageId)));
  if (!m?.runId) return 0;
  const used = await db
    .select({ itemId: contextUsage.itemId })
    .from(contextUsage)
    .where(eq(contextUsage.runId, m.runId));
  if (used.length === 0) return 0;
  const delta = input.reaction === "+1" ? 0.1 : -0.15;
  await db
    .update(contextItems)
    .set({ relevance: sql`least(1, greatest(0, ${contextItems.relevance} + ${delta}))`, updatedAt: new Date() })
    .where(
      and(
        eq(contextItems.orgId, input.orgId),
        inArray(
          contextItems.id,
          used.map((u) => u.itemId),
        ),
      ),
    );
  return used.length;
}

/**
 * Logs which items a run's context included (reactions' feedback reads it). Only `used` count as a use and raise
 * relevance: what matched the request or was opened with `expand` (ADR 0167). The rest, sent whatever the request
 * (the fixed core, rules), only stays fresh, so it doesn't decay away while every run reads it.
 */
export async function recordContextUse(
  db: Database,
  orgId: string,
  runId: string,
  itemIds: string[],
  used: string[] = itemIds,
) {
  if (itemIds.length === 0) return;
  const uniqueIds = [...new Set(itemIds)];
  const usedSet = new Set(used);
  const counted = uniqueIds.filter((id) => usedSet.has(id));
  const allLit = `{${uniqueIds.join(",")}}`;
  const countedLit = `{${counted.join(",")}}`;
  const now = new Date();
  // Single atomic CTE: logs usage and refreshes relevance/use_count/last_used_at in one round-trip.
  await db.execute(sql`
    with ins as (
      insert into ${contextUsage} (org_id, run_id, item_id)
      select ${orgId}::uuid, ${runId}::uuid, u.id
      from unnest(${allLit}::uuid[]) as u(id)
      on conflict do nothing
    )
    update ${contextItems}
    set
      use_count = case when ${contextItems.id} = any(${countedLit}::uuid[]) then ${contextItems.useCount} + 1 else ${contextItems.useCount} end,
      relevance = case when ${contextItems.id} = any(${countedLit}::uuid[]) then ${contextItems.relevance} + 0.05 * (1 - ${contextItems.relevance}) else ${contextItems.relevance} end,
      last_used_at = ${now}
    where ${contextItems.orgId} = ${orgId}::uuid and ${contextItems.id} = any(${allLit}::uuid[])
  `);
}
