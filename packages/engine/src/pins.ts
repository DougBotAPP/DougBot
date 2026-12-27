import type { PubSub } from "@dougbot/adapters";
import { and, count, type Database, desc, eq, getTableColumns, gte, isNull, lt, schema, sql } from "@dougbot/db";
import { caches, invalidateChannelLatest } from "./cache";
import { requireChannelAccess } from "./channels";
import { ForbiddenError, NotFoundError, ValidationError } from "./errors";
import { publishChannelEvent } from "./events";
import { getMessage, type Message, type MessageView, withMessageDetails } from "./messages";
import { can } from "./organizations";

const { messagePins, messages } = schema;

/**
 * Pinned messages of a channel or DM. Anyone who can post there pins and
 * unpins; everyone who reads it sees the pins (`message.pinned`,
 * `message.unpinned` live).
 */

/** Pins a channel holds at most. */
export const MAX_PINS_PER_CHANNEL = 100;

export interface PinDeps {
  db: Database;
  pubsub?: PubSub;
}

export interface PinView {
  messageId: string;
  channelId: string;
  /** The message's thread (null: the main timeline). */
  threadId: string | null;
  /** Null when that person was deleted. */
  pinnedByUserId: string | null;
  pinnedAt: string;
  message: MessageView;
}

async function requirePinChannel(db: Database, actorId: string, orgId: string, channelId: string, write: boolean) {
  const { channel, membership } = await requireChannelAccess(db, actorId, orgId, channelId);
  if (write && !can(membership, "post")) throw new ForbiddenError();
  return channel;
}

/** A message of this channel, not deleted. */
async function requireMessageIn(db: Database, orgId: string, channelId: string, messageId: string) {
  const message = await getMessage(db, orgId, messageId);
  if (!message || message.channelId !== channelId || message.deletedAt) throw new NotFoundError("Message not found");
  return message;
}

/** Pins a message (idempotent: pinning it again keeps the first pin). */
export async function pinMessage(
  deps: PinDeps,
  actorId: string,
  orgId: string,
  channelId: string,
  messageId: string,
): Promise<PinView> {
  const { db } = deps;
  await requirePinChannel(db, actorId, orgId, channelId, true);
  const message = await requireMessageIn(db, orgId, channelId, messageId);
  const [existing] = await db
    .select()
    .from(messagePins)
    .where(and(eq(messagePins.channelId, channelId), eq(messagePins.messageId, messageId)));
  if (existing) return pinViewForMessage(db, orgId, existing, message);
  const [{ n } = { n: 0 }] = await db
    .select({ n: count() })
    .from(messagePins)
    .where(and(eq(messagePins.orgId, orgId), eq(messagePins.channelId, channelId)));
  if (Number(n) >= MAX_PINS_PER_CHANNEL) {
    throw new ValidationError(`A conversation holds at most ${MAX_PINS_PER_CHANNEL} pins`, "pins.limit", {
      max: MAX_PINS_PER_CHANNEL,
    });
  }
  const [row] = await db
    .insert(messagePins)
    .values({ orgId, channelId, messageId, messageCreatedAt: message.createdAt, pinnedByUserId: actorId })
    .onConflictDoNothing()
    .returning();
  const pin =
    row ??
    (
      await db
        .select()
        .from(messagePins)
        .where(and(eq(messagePins.channelId, channelId), eq(messagePins.messageId, messageId)))
    )[0];
  if (!pin) throw new Error("pin insert returned nothing");
  if (row) {
    caches.channelPins.delete(`${orgId}:${channelId}`);
    invalidateChannelLatest(orgId, channelId);
    await publishChannelEvent(deps.pubsub, {
      type: "message.pinned",
      channelId,
      messageId,
      threadId: message.threadId,
      pinnedByUserId: actorId,
      pinnedAt: row.createdAt.toISOString(),
    });
  }
  return pinViewForMessage(db, orgId, pin, message);
}

/** Unpins a message. Not pinned: nothing changes (no error). */
export async function unpinMessage(
  deps: PinDeps,
  actorId: string,
  orgId: string,
  channelId: string,
  messageId: string,
): Promise<void> {
  await requirePinChannel(deps.db, actorId, orgId, channelId, true);
  const removed = await deps.db
    .delete(messagePins)
    .where(
      and(eq(messagePins.orgId, orgId), eq(messagePins.channelId, channelId), eq(messagePins.messageId, messageId)),
    )
    .returning({ messageId: messagePins.messageId });
  if (removed.length > 0) {
    caches.channelPins.delete(`${orgId}:${channelId}`);
    invalidateChannelLatest(orgId, channelId);
    await publishChannelEvent(deps.pubsub, { type: "message.unpinned", channelId, messageId });
  }
}

/** A channel's pins, newest pin first (deleted messages left out). */
export async function listPins(db: Database, actorId: string, orgId: string, channelId: string): Promise<PinView[]> {
  await requirePinChannel(db, actorId, orgId, channelId, false);
  const rows = await db
    .select()
    .from(messagePins)
    .where(and(eq(messagePins.orgId, orgId), eq(messagePins.channelId, channelId)))
    .orderBy(desc(messagePins.createdAt), desc(messagePins.messageId))
    .limit(MAX_PINS_PER_CHANNEL);
  return pinViews(db, orgId, channelId, rows);
}

/** Single pin view reusing an already-loaded message row. */
async function pinViewForMessage(
  db: Database,
  orgId: string,
  pin: typeof messagePins.$inferSelect,
  message: Message,
): Promise<PinView> {
  const [view] = await withMessageDetails(db, orgId, [message]);
  if (!view) throw new NotFoundError("Message not found");
  return {
    messageId: pin.messageId,
    channelId: pin.channelId,
    threadId: view.threadId,
    pinnedByUserId: pin.pinnedByUserId,
    pinnedAt: pin.createdAt.toISOString(),
    message: view,
  };
}

/** Pins with their messages (VALUES join with static partition bounds, then list details). */
async function pinViews(
  db: Database,
  orgId: string,
  channelId: string,
  pins: (typeof messagePins.$inferSelect)[],
): Promise<PinView[]> {
  if (pins.length === 0) return [];
  let minMs = Number.POSITIVE_INFINITY;
  let maxMs = Number.NEGATIVE_INFINITY;
  const tuples = sql.join(
    pins.map((p) => {
      const loMs = p.messageCreatedAt.getTime();
      const hiMs = loMs + 1;
      if (loMs < minMs) minMs = loMs;
      if (hiMs > maxMs) maxMs = hiMs;
      return sql`(${p.messageId}::uuid, ${p.messageCreatedAt.toISOString()}::timestamptz, ${new Date(hiMs).toISOString()}::timestamptz)`;
    }),
    sql`, `,
  );
  const found = await db
    .select(getTableColumns(messages))
    .from(messages)
    .innerJoin(
      sql`(values ${tuples}) as p(id, lo, hi)`,
      and(eq(messages.id, sql`p.id`), gte(messages.createdAt, sql`p.lo`), lt(messages.createdAt, sql`p.hi`)),
    )
    .where(
      and(
        eq(messages.orgId, orgId),
        eq(messages.channelId, channelId),
        isNull(messages.deletedAt),
        gte(messages.createdAt, new Date(minMs)),
        lt(messages.createdAt, new Date(maxMs)),
      ),
    );
  const views = await withMessageDetails(db, orgId, found);
  const byId = new Map(views.map((v) => [v.id, v]));
  return pins.flatMap((p) => {
    const message = byId.get(p.messageId);
    if (!message) return [];
    return [
      {
        messageId: p.messageId,
        channelId: p.channelId,
        threadId: message.threadId,
        pinnedByUserId: p.pinnedByUserId,
        pinnedAt: p.createdAt.toISOString(),
        message,
      },
    ];
  });
}
