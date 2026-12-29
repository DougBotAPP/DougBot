import type { PubSub, RateLimiter } from "@dougbot/adapters";
import { retryInSeconds } from "@dougbot/adapters";
import { and, asc, type Database, desc, type Executor, eq, gt, inArray, isNull, schema, sql } from "@dougbot/db";
import { batchRows } from "../batch-by-id";
import { ForbiddenError, NotFoundError, TooManyError, ValidationError } from "../errors";
import { publishChannelEvent, publishMessageCreated } from "../events";
import { insertMessageWithRuns, messageView } from "../messages";
import { standingRefusal } from "../standing";
import { UUID } from "../uuid";
import { cleanName, INTEGRATION_LIMITS, type IntegrationPrincipal } from "./apps";
import { appAuthorOf } from "./author";

const { channels, messages } = schema;

/**
 * Limits of an integration app's own calls (ADR 0251), on top of its token: everything it calls, and what it posts.
 * Per app, so one busy relay never slows another.
 */
export const INTEGRATION_RATE = {
  callsMinute: { limit: 120, windowMs: 60_000 },
  callsDay: { limit: 10_000, windowMs: 86_400_000 },
  postsMinute: { limit: 30, windowMs: 60_000 },
  postsDay: { limit: 2_000, windowMs: 86_400_000 },
  /** Calls with a token that names no app, per address. */
  badTokenMinute: { limit: 30, windowMs: 60_000 },
} as const;

export interface TrafficDeps {
  db: Database;
  pubsub: PubSub;
  rateLimiter: RateLimiter;
  /** Wakes the in-process workers after a post (the agent starts sooner than at the next poll). */
  wakeWorkers?: () => void;
}

/** Counts one call of the app against `rules` (keys `integration:<what>:<app>`); throws `rate_limited` past them. */
export async function consumeIntegration(
  limiter: RateLimiter,
  appId: string,
  rules: readonly (readonly [string, { limit: number; windowMs: number }])[],
) {
  for (const [what, rule] of rules) {
    const r = await limiter.consume(`integration:${what}:${appId}`, rule);
    if (!r.allowed) {
      throw new TooManyError("Too many requests from this app", "rate_limited", {
        retryAfter: retryInSeconds(r.resetAt),
      });
    }
  }
}

/** Counts one request of the app (the public API's and `/mcp`'s), per minute and per day. */
export const consumeIntegrationCall = (limiter: RateLimiter, appId: string) =>
  consumeIntegration(limiter, appId, [
    ["m", INTEGRATION_RATE.callsMinute],
    ["d", INTEGRATION_RATE.callsDay],
  ]);

/** Nothing is read or posted while the workspace is paused, suspended or being deleted. */
export async function assertAppMayWork(db: Database, p: IntegrationPrincipal) {
  const refusal = await standingRefusal(db, p.orgId);
  if (refusal) throw refusal;
}

export interface AppChannel {
  id: string;
  name: string;
  topic: string;
  can_post: boolean;
}

/** The channels the app was given, by name. */
export async function appChannels(db: Database, p: IntegrationPrincipal): Promise<AppChannel[]> {
  const ids = [...p.channels.keys()];
  if (!ids.length) return [];
  const rows = await db
    .select({ id: channels.id, name: channels.name, topic: channels.topic })
    .from(channels)
    .where(and(eq(channels.orgId, p.orgId), inArray(channels.id, ids), isNull(channels.archivedAt)))
    .orderBy(asc(channels.name));
  return rows.map((r) => ({ ...r, can_post: p.channels.get(r.id)?.canPost === true }));
}

const HIDDEN_TEXT = /(?![\n\t])[\p{Cc}\p{Cf}]/gu;

export interface AppPostInput {
  channelId: string;
  /** A top-level message of that channel: the reply goes in its thread. */
  threadId?: string | null;
  text: string;
  /** The outside person's display name, shown beside the app's name as "from name". */
  sender?: string | null;
  /** The same key from the same app within a day posts once (a retry after a lost answer). */
  idempotencyKey?: string | null;
}

export interface AppMessage {
  id: string;
  channel_id: string;
  thread_id: string | null;
  author: { type: "person" | "agent" | "app"; id: string | null; name: string };
  /** For an app's own messages: the outside sender it passed. */
  sender: string | null;
  text: string;
  /** The message an agent's reply answers (its run's trigger), when it is one. */
  in_reply_to: string | null;
  created_at: string;
}

const IDEMPOTENCY_MS = 86_400_000;

/**
 * Posts as the app (ADR 0251): its channel with `canPost`, text up to `INTEGRATION_LIMITS.text`, hidden characters
 * out. Agents answer as for a person's message (mentions, the router, runs), but nobody is behind it: the run keeps a
 * routine's bounds for outside text, and nothing in it teaches or grants (`ownTyped`). Returns the message and the
 * agents that started on it.
 */
export async function postAsApp(deps: TrafficDeps, p: IntegrationPrincipal, input: AppPostInput) {
  if (!p.channels.get(input.channelId)?.canPost) {
    throw new ForbiddenError("This app can't post in that channel", "integration.channel_post");
  }
  const text = input.text.replace(HIDDEN_TEXT, "").trim();
  if (!text) throw new ValidationError("The message is empty", "message.empty");
  if (text.length > INTEGRATION_LIMITS.text) {
    throw new ValidationError(`At most ${INTEGRATION_LIMITS.text} characters`, "message.too_long", {
      max: INTEGRATION_LIMITS.text,
    });
  }
  const sender = input.sender ? cleanName(input.sender, INTEGRATION_LIMITS.sender) || null : null;
  const key = input.idempotencyKey?.trim().slice(0, 64) || null;
  if (key) {
    const [already] = await deps.db
      .select()
      .from(messages)
      .where(
        and(
          eq(messages.orgId, p.orgId),
          eq(messages.channelId, input.channelId),
          eq(messages.authorType, "app"),
          gt(messages.createdAt, new Date(Date.now() - IDEMPOTENCY_MS)),
          sql`${messages.meta} -> 'app' ->> 'id' = ${p.appId}::text`,
          sql`${messages.meta} -> 'app' ->> 'key' = ${key}::text`,
        ),
      )
      .limit(1);
    // ponytail: two posts with one key at the same instant can both land; a unique row per key if that shows up.
    if (already) return { message: toAppMessage(already), runs: [] as { agentId: string }[], duplicate: true };
  }
  await consumeIntegration(deps.rateLimiter, p.appId, [
    ["pm", INTEGRATION_RATE.postsMinute],
    ["pd", INTEGRATION_RATE.postsDay],
  ]);
  const { message, runs, steered } = await insertMessageWithRuns(
    deps.db,
    {
      orgId: p.orgId,
      channelId: input.channelId,
      threadId: input.threadId ?? null,
      author: { type: "app", appId: p.appId },
      body: text,
      origin: "integration",
      // Outside text (ADR 0117): what reads it treats it as such, and so does the run it starts (`fedByRoutine`).
      meta: {
        app: { id: p.appId, name: p.name, color: p.color, ...(sender ? { sender } : {}), ...(key ? { key } : {}) },
        readOutside: true,
      },
    },
    { startRuns: true },
  );
  const view = messageView(message);
  await publishMessageCreated(deps.pubsub, view);
  const answering = [
    ...runs.map((r) => ({ agentId: r.agentId, runId: r.id })),
    ...steered.map((s) => ({ agentId: s.agentId, runId: s.id })),
  ];
  if (answering.length > 0) {
    await publishChannelEvent(deps.pubsub, {
      type: "message.routed",
      channelId: input.channelId,
      messageId: message.id,
      seenBy: [...new Set([...message.mentionedAgentIds, ...answering.map((r) => r.agentId)])],
      pickedBy: answering.map((r) => r.agentId),
      runs: answering,
      strategy: "mention",
    });
  }
  for (const run of runs) {
    await publishChannelEvent(deps.pubsub, {
      type: "agent.thinking",
      channelId: input.channelId,
      threadId: message.threadId,
      agentId: run.agentId,
      runId: run.id,
    });
  }
  deps.wakeWorkers?.();
  return {
    message: toAppMessage(message),
    runs: answering.map((r) => ({ agentId: r.agentId })),
    duplicate: false,
  };
}

type AppRow = Pick<
  typeof messages.$inferSelect,
  "id" | "channelId" | "threadId" | "createdAt" | "body" | "authorType" | "authorUserId" | "authorAgentId" | "meta"
> & {
  authorName?: string | null;
  trigger?: string | null;
};

// Keep attachments and the rest of the message metadata out of polls and webhook jobs.
function appRows(db: Executor) {
  return db
    .select({
      id: messages.id,
      channelId: messages.channelId,
      threadId: messages.threadId,
      createdAt: messages.createdAt,
      body: messages.body,
      authorType: messages.authorType,
      authorUserId: messages.authorUserId,
      authorAgentId: messages.authorAgentId,
      meta: sql`case when ${messages.authorType} = 'app' then jsonb_build_object('app', ${messages.meta}->'app') else '{}'::jsonb end`.mapWith(
        messages.meta,
      ),
      authorName: sql<string | null>`case
        when ${messages.authorUserId} is not null then (select u.name from users u where u.id = messages.author_user_id)
        when ${messages.authorAgentId} is not null then (select a.name from agents a where a.id = messages.author_agent_id and a.org_id = messages.org_id) end`,
      trigger: sql<string | null>`(select r.trigger_message_id from agent_runs r
        where r.id = messages.agent_run_id and r.org_id = messages.org_id)`,
    })
    .from(messages);
}

function toAppMessage(m: AppRow): AppMessage {
  const type = m.authorType;
  const app = type === "app" ? appAuthorOf(m.meta) : null;
  const id = type === "person" ? m.authorUserId : type === "agent" ? m.authorAgentId : (app?.id ?? null);
  return {
    id: m.id,
    channel_id: m.channelId,
    thread_id: m.threadId,
    author: { type, id, name: app?.name ?? m.authorName ?? "" },
    sender: app?.sender ?? null,
    text: m.body,
    in_reply_to: m.trigger ?? null,
    created_at: m.createdAt.toISOString(),
  };
}

/** What a list may not show an app: a notice for an agent, a confidential thread's words, a deleted message. */
const readable = sql`${messages.deletedAt} is null and ${messages.meta} -> 'notice' is null
  and coalesce(${messages.meta} ->> 'confidential', '') <> 'true' and ${messages.body} <> ''`;

/**
 * New messages in the app's channels (or one of them), oldest first, after the message id `after` (a poll's cursor:
 * the last id it read). Without `after`, the latest `limit`. `next_cursor` is the last id returned.
 */
export async function readAsApp(
  db: Database,
  p: IntegrationPrincipal,
  input: { channelId?: string | null; after?: string | null; limit?: number },
) {
  if (input.channelId && !p.channels.has(input.channelId)) {
    throw new NotFoundError("This app doesn't read that channel", "integration.channel_read");
  }
  if (input.after && !UUID.test(input.after))
    throw new ValidationError("after must be a message id", "integration.cursor");
  const ids = input.channelId ? [input.channelId] : [...p.channels.keys()];
  const limit = Math.min(Math.max(input.limit ?? 50, 1), 100);
  if (!ids.length) return { messages: [] as AppMessage[], next_cursor: input.after ?? null };
  // UUIDv7 encodes creation time. Allow one minute of clock skew for partition pruning.
  const after = input.after;
  const rows = await appRows(db)
    .where(
      and(
        eq(messages.orgId, p.orgId),
        inArray(messages.channelId, ids),
        readable,
        after ? gt(messages.id, after) : undefined,
        after
          ? gt(messages.createdAt, new Date(Number.parseInt(after.replace(/-/g, "").slice(0, 12), 16) - 60_000))
          : undefined,
      ),
    )
    .orderBy(after ? asc(messages.id) : desc(messages.id))
    .limit(limit);
  const list = (after ? rows : rows.reverse()).map(toAppMessage);
  return { messages: list, next_cursor: list.at(-1)?.id ?? input.after ?? null };
}

const webhookRow = batchRows((db, orgId, ids) =>
  appRows(db).where(
    and(eq(messages.orgId, orgId), sql`${messages.id} = any(${`{${ids.join(",")}}`}::uuid[])`, readable),
  ),
);

/** Delivery jobs for the same workspace share a read. Ambiguous partitioned IDs have no single payload. */
export async function appMessageById(db: Database, orgId: string, messageId: string) {
  if (!UUID.test(messageId)) return null;
  const row = await webhookRow(db, orgId, messageId.toLowerCase());
  return row ? toAppMessage(row) : null;
}
