import { afterEach, expect, test } from "bun:test";
import { eq, schema, sql } from "@dougbot/db";
import {
  clearCaches,
  enableCaches,
  listMessages,
  listPins,
  MAX_PINS_PER_CHANNEL,
  pinMessage,
  unpinMessage,
} from "../src";
import { type Fixture, setup } from "./fixtures";

let f: Fixture;
afterEach(async () => {
  enableCaches(false);
  await f?.close();
});

test("6ce703e93a pin markers reflect transaction-local changes and survive rollback at every cache temperature", async () => {
  f = await setup();
  const { db, org, owner, general } = f;
  const orgId = org.id,
    channelId = general.id;
  const messageId = Bun.randomUUIDv7();
  const createdAt = new Date();
  await db.insert(schema.messages).values({
    id: messageId,
    createdAt: sql`${createdAt.toISOString()}::timestamptz + interval '999 microseconds'`,
    orgId,
    channelId,
    body: "test",
    authorType: "person",
    authorUserId: owner.id,
  });
  const pin = { orgId, channelId, messageId, messageCreatedAt: createdAt, pinnedByUserId: owner.id };
  const read = async (connection: typeof db) =>
    (await listMessages(connection, owner.id, orgId, channelId, { includeReplies: true })).find(
      (m) => m.id === messageId,
    )?.pinned === true;
  for (const pinned of [false, true]) {
    if (pinned) await db.insert(schema.messagePins).values(pin);
    for (const cache of ["off", "cold", "warm"]) {
      clearCaches();
      enableCaches(cache !== "off");
      if (cache === "warm") expect(await read(db)).toBe(pinned);
      const rollback = new Error("rollback pin change");
      await expect(
        db.transaction(async (tx) => {
          if (pinned) await tx.delete(schema.messagePins).where(eq(schema.messagePins.messageId, messageId));
          else await tx.insert(schema.messagePins).values(pin);
          expect(await read(tx)).toBe(!pinned);
          throw rollback;
        }),
      ).rejects.toBe(rollback);
      expect(await read(db)).toBe(pinned);
      expect((await listPins(db, owner.id, orgId, channelId)).map((p) => p.message.id)).toEqual(
        pinned ? [messageId] : [],
      );
    }
  }
});

test("only the available slots can be pinned concurrently and retries never consume a slot", async () => {
  f = await setup();
  const { db, org, owner, general } = f;
  const channelId = general.id,
    orgId = org.id;
  const messages = Array.from({ length: MAX_PINS_PER_CHANNEL + 5 }, (_, i) => ({
    id: Bun.randomUUIDv7(),
    createdAt: new Date(),
    channelId,
    orgId,
    authorType: "person" as const,
    authorUserId: owner.id,
    body: String(i),
  }));
  await db.insert(schema.messages).values(messages);
  const pin = (id: string) => pinMessage(f, owner.id, orgId, channelId, id);
  const stored = () => db.select().from(schema.messagePins).where(eq(schema.messagePins.channelId, channelId));
  for (const available of [1, 2, 4]) {
    await db.delete(schema.messagePins).where(eq(schema.messagePins.channelId, channelId));
    const fixed = messages.slice(0, MAX_PINS_PER_CHANNEL - available);
    await db.insert(schema.messagePins).values(
      fixed.map((m) => ({
        channelId,
        orgId,
        messageId: m.id,
        messageCreatedAt: m.createdAt,
        pinnedByUserId: owner.id,
      })),
    );
    const targets = messages.slice(fixed.length);
    const attempts = await Promise.allSettled([...targets, ...targets].map((m) => pin(m.id)));
    expect(await stored()).toHaveLength(MAX_PINS_PER_CHANNEL);
    const accepted = new Set<string>();
    for (const attempt of attempts) {
      if (attempt.status === "fulfilled") accepted.add(attempt.value.messageId);
      else expect(attempt.reason).toMatchObject({ code: "pins.limit" });
    }
    expect(accepted.size).toBe(available);
    expect(attempts.filter((a) => a.status === "fulfilled")).toHaveLength(2 * available);
    for (const id of accepted) await unpinMessage(f, owner.id, orgId, channelId, id);
    expect(await stored()).toHaveLength(fixed.length);
  }
}, 30000);
