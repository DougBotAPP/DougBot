import { afterEach, beforeEach, expect, test } from "bun:test";
import { createFakeEmailSender } from "@dougbot/adapters";
import { countQueries, type Database, eq, schema } from "@dougbot/db";
import { createTestDatabase } from "@dougbot/db/testing";
import {
  ACCOUNT_CONTACT_JOB,
  consolidateRunAt,
  enableAccountContacts,
  enqueueAccountContact,
  enqueueAccountContacts,
  enqueueConsolidations,
  enqueueWaitlistContacts,
  joinPartnerWaitlist,
  PARTNER_WAITLIST_CONTACT_JOB,
  saveAccountContact,
  savePartnerWaitlistContact,
} from "../src";

import { waitForWriter } from "./wait-for-writer";

let db: Database;
let close: () => Promise<void>;
const { users, waitlistEntries, outbox } = schema;
const cloud = "https://app.agentes.chat";
const local = "https://chat.example.com";
const now = new Date("2028-02-29T23:59:59.999Z");
beforeEach(async () => {
  ({ db, close } = await createTestDatabase());
});
afterEach(async () => {
  enableAccountContacts(local, {});
  await close();
});
const jobs = (kind: string) => db.select().from(outbox).where(eq(outbox.kind, kind)).orderBy(outbox.dedupeKey);

test("8a681b6dd1: a server that no longer syncs accounts never delivers an old job, even after deletion", async () => {
  const sender = createFakeEmailSender();
  const account = { userId: "one", email: "one@example.com" };
  await db.insert(users).values({ id: account.userId, name: "One", email: account.email });
  enableAccountContacts(cloud, sender);
  await enqueueAccountContact(db, account.userId);
  expect(await jobs(ACCOUNT_CONTACT_JOB)).toHaveLength(1);
  for (const origin of [local, "https://agentes.chat.example.com", cloud]) {
    enableAccountContacts(origin, origin === cloud ? {} : sender);
    for (const removed of [false, true]) {
      if (removed) await db.delete(users);
      await saveAccountContact(db, sender, account);
      expect(sender.contacts).toEqual([]);
      if (removed) await db.insert(users).values({ id: account.userId, name: "One", email: account.email });
    }
  }
});

test("4ac5d1365f: every accepted partner edit reaches the contact even when successive submissions share a millisecond", async () => {
  const sender = createFakeEmailSender();
  for (const delta of [0, 0, 1, 1, 2, 2]) {
    const name = `Partner ${sender.contacts.length}`;
    await joinPartnerWaitlist(
      db,
      { email: " P@EXAMPLE.COM ", name, whatsapp: "+5511912345678" },
      new Date(+now + delta),
    );
    const pending = (await jobs(PARTNER_WAITLIST_CONTACT_JOB)).filter((j) => j.status === "pending");
    expect(pending).toHaveLength(1);
    const [job] = pending;
    if (!job) throw new Error("Missing partner change");
    await savePartnerWaitlistContact(db, sender, String(job.payload.entryId));
    expect(sender.contacts.at(-1)?.properties.partner_name).toBe(name);
    await db.update(outbox).set({ status: "done" }).where(eq(outbox.id, job.id));
  }
  expect(await db.select().from(waitlistEntries)).toEqual([]);
});

test("8a681b6dd1: account backfill visits each state once and preserves outstanding jobs across restarts", async () => {
  const sender = createFakeEmailSender();
  enableAccountContacts(cloud, sender);
  const rows = Array.from({ length: 257 }, (_, i) => ({
    id: `id:${i}`,
    name: `N${i}`,
    email: `${i}@example.com`,
    locale: [null, "pt-BR", "en", "fr"][i % 4] ?? null,
    blockedAt: i % 5 ? null : now,
    deletionDueAt: i % 7 ? null : now,
  }));
  await db.insert(users).values(rows);
  const expected = new Map<string, Record<string, unknown>>();
  for (const change of [
    {},
    { locale: "de" },
    { blockedAt: now },
    { blockedAt: null, deletionDueAt: null, locale: null },
  ]) {
    if (Object.keys(change).length) await db.update(users).set(change);
    for (const row of rows) {
      Object.assign(row, change);
      expected.set(
        `account.contact:${row.id}:${row.blockedAt || row.deletionDueAt ? "off" : `on:${row.locale ?? ""}`}`,
        { userId: row.id, email: row.email },
      );
    }
    for (const again of [false, true]) {
      const before = await jobs(ACCOUNT_CONTACT_JOB);
      const { queries, result } = await countQueries(() => enqueueAccountContacts(db));
      expect(result).toBe(rows.length);
      const all = await jobs(ACCOUNT_CONTACT_JOB);
      expect(new Map(all.map((j) => [j.dedupeKey, j.payload]))).toEqual(expected);
      expect(all.every((j) => j.orgId === null && j.maxAttempts === 8 && j.attempts === 0)).toBe(true);
      if (again) expect(all).toEqual(before);
      expect(queries).toBe(1);
    }
    await db.update(outbox).set({ status: "done" });
  }
});

test("b867104476: boot skips imports and preserves both the pending and confirmed keys across arbitrary retries", async () => {
  const rows = Array.from({ length: 317 }, (_, i) => ({
    id: crypto.randomUUID(),
    email: `${i}@example.com`,
    source: i % 3 ? "landing" : "import",
    confirmedAt: i % 2 ? null : now,
  }));
  const included = rows.filter((r) => r.source !== "import");
  const expected = new Map<string, Record<string, unknown>>();
  expect(await enqueueWaitlistContacts(db)).toBe(0);
  await db.insert(waitlistEntries).values(rows);
  for (const confirm of [false, true]) {
    if (confirm) await db.update(waitlistEntries).set({ confirmedAt: now });
    for (const row of included)
      expected.set(`waitlist.contact:${row.id}${confirm || row.confirmedAt ? "" : ":pending"}`, { entryId: row.id });
    for (let n = 0; n < 3; n++) {
      const { queries, result } = await countQueries(() => enqueueWaitlistContacts(db));
      expect(result).toBe(included.length);
      const all = await jobs("waitlist.contact");
      expect(new Map(all.map((j) => [j.dedupeKey, j.payload]))).toEqual(expected);
      expect(all.every((j) => j.orgId === null && j.status === "pending" && j.maxAttempts === 8)).toBe(true);
      expect(queries).toBe(1);
    }
  }
});

test("e32666e57f: overlapping sweeps keep the first schedule per UTC day and the exact six-hour spread", async () => {
  const workspaces = Array.from({ length: 301 }, (_, i) => ({ id: crypto.randomUUID(), name: `Org ${i}` }));
  const expected = new Map<string, Date>();
  expect(await enqueueConsolidations(db, now)).toBe(0);
  await db.insert(schema.organizations).values(workspaces);
  for (const offset of [0, 1, 1000, 86_400_000, 86_400_001]) {
    const at = new Date(+now + offset);
    for (const { id } of workspaces) {
      const key = `context.consolidate:${id}:${at.toISOString().slice(0, 10)}`;
      if (!expected.has(key)) expected.set(key, consolidateRunAt(id, at));
    }
    const { queries, result } = await countQueries(() =>
      Promise.all([enqueueConsolidations(db, at), enqueueConsolidations(db, at)]),
    );
    expect(result).toEqual([workspaces.length, workspaces.length]);
    expect(queries).toBe(2);
    const all = await jobs("context.consolidate");
    expect(all).toHaveLength(expected.size);
    expect(new Map(all.map((j) => [j.dedupeKey, j.nextAttemptAt]))).toEqual(expected);
    expect(
      all.every((j) => j.orgId && j.dedupeKey?.startsWith(`context.consolidate:${j.orgId}:`) && j.status === "pending"),
    ).toBe(true);
  }
});

test.skipIf(!process.env.TEST_DATABASE_URL)(
  "overlapping contact sweeps wait on uncommitted keys and cover a rollback",
  async () => {
    enableAccountContacts(cloud, createFakeEmailSender());
    const n = 81;
    const rows = Array.from({ length: n }, (_, i) => ({
      id: `user-${i}`,
      email: `user-${i}@example.com`,
      name: "person",
    }));
    await db.insert(users).values(rows);
    for (const rollback of [true, false]) {
      let other: Promise<number> | undefined;
      const cancelled = new Error("rollback");
      try {
        await db.transaction(async (tx) => {
          await enqueueAccountContacts(tx);
          other = enqueueAccountContacts(db);
          await waitForWriter(tx);
          if (rollback) throw cancelled;
        });
      } catch (error) {
        if (error !== cancelled) throw error;
      }
      expect(await other).toBe(n);
      expect((await jobs(ACCOUNT_CONTACT_JOB)).map((j) => j.payload.userId).sort()).toEqual(
        rows.map((r) => r.id).sort(),
      );
      await db.delete(outbox);
    }
  },
);
