import type { PubSub } from "@dougbot/adapters";
import { and, type Database, desc, eq, isNull, rowsOf, schema, sql } from "@dougbot/db";
import { invalidateChannelLatest } from "./cache";
import { requireChannelAccess } from "./channels";
import { ForbiddenError, NotFoundError, ValidationError } from "./errors";
import { publishChannelEvent } from "./events";
import { type MessageView, withMessageDetails } from "./messages";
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
  // Serialize admissions per conversation. Count in the next statement so READ COMMITTED
  // sees the pin that won the last slot. An existing pin is still a success at capacity.
  const { pin, message } = await db.transaction(async (tx) => {
    const [target] = await tx
      .select({
        message: messages,
        lock: sql`pg_advisory_xact_lock(hashtext('pins:' || ${messages.channelId}))`,
      })
      .from(messages)
      .where(
        and(
          eq(messages.orgId, orgId),
          eq(messages.channelId, channelId),
          eq(messages.id, messageId),
          isNull(messages.deletedAt),
        ),
      )
      .limit(1)
      .for("share");
    if (!target) throw new NotFoundError("Message not found");
    const { message } = target;
    const [added] = rowsOf<{ at: Date | string }>(
      await tx.execute(sql`
      insert into ${messagePins} (org_id, channel_id, message_id, message_created_at, pinned_by_user_id)
      select ${orgId}::uuid, ${channelId}::uuid, ${messageId}::uuid, ${message.createdAt.toISOString()}::timestamptz, ${actorId}
      where (select count(*) from ${messagePins} where org_id = ${orgId}::uuid and channel_id = ${channelId}::uuid) < ${MAX_PINS_PER_CHANNEL}
      on conflict do nothing returning created_at as at`),
    );
    if (added) return { message, pin: { createdAt: new Date(added.at), pinnedByUserId: actorId, added: true } };
    const [existing] = await tx
      .select()
      .from(messagePins)
      .where(
        and(eq(messagePins.orgId, orgId), eq(messagePins.channelId, channelId), eq(messagePins.messageId, messageId)),
      );
    if (!existing)
      throw new ValidationError(`A conversation holds at most ${MAX_PINS_PER_CHANNEL} pins`, "pins.limit", {
        max: MAX_PINS_PER_CHANNEL,
      });
    return { message, pin: { ...existing, added: false } };
  });
  if (pin.added) {
    invalidateChannelLatest(orgId, channelId);
    await publishChannelEvent(deps.pubsub, {
      type: "message.pinned",
      channelId,
      messageId,
      threadId: message.threadId,
      pinnedByUserId: actorId,
      pinnedAt: pin.createdAt.toISOString(),
    });
  }
  const [view] = await withMessageDetails(db, orgId, [message]);
  if (!view) throw new NotFoundError("Message not found");
  return pinView(pin, view);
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
    invalidateChannelLatest(orgId, channelId);
    await publishChannelEvent(deps.pubsub, { type: "message.unpinned", channelId, messageId });
  }
}

/** A channel's pins, newest pin first (deleted messages left out). */
export async function listPins(db: Database, actorId: string, orgId: string, channelId: string): Promise<PinView[]> {
  await requirePinChannel(db, actorId, orgId, channelId, false);
  // Pins remember a millisecond, messages retain PostgreSQL microseconds (messageAt).
  const start = sql`date_trunc('milliseconds', ${messagePins.messageCreatedAt})`;
  const rows = await db
    .select({ pin: messagePins, message: messages })
    .from(messagePins)
    .innerJoin(
      messages,
      and(
        eq(messages.orgId, messagePins.orgId),
        eq(messages.channelId, messagePins.channelId),
        eq(messages.id, messagePins.messageId),
        isNull(messages.deletedAt),
        sql`${messages.createdAt} >= ${start} and ${messages.createdAt} < ${start} + interval '1 millisecond'`,
      ),
    )
    .where(and(eq(messagePins.orgId, orgId), eq(messagePins.channelId, channelId)))
    .orderBy(desc(messagePins.createdAt), desc(messagePins.messageId))
    .limit(MAX_PINS_PER_CHANNEL);
  const views = await withMessageDetails(
    db,
    orgId,
    rows.map((r) => r.message),
  );
  return views.map((view, i) => {
    const row = rows[i];
    if (!row || row.pin.messageId !== view.id) throw new Error("Missing pin for message");
    return pinView(row.pin, view);
  });
}

function pinView(
  pin: Pick<typeof messagePins.$inferSelect, "createdAt" | "pinnedByUserId">,
  message: MessageView,
): PinView {
  return {
    messageId: message.id,
    channelId: message.channelId,
    threadId: message.threadId,
    pinnedByUserId: pin.pinnedByUserId,
    pinnedAt: pin.createdAt.toISOString(),
    message,
  };
}
