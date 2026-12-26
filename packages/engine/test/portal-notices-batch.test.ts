import { afterEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { eq, schema } from "@dougbot/db";
import { statementsDuring } from "@dougbot/db/testing";
import { PORTAL_NOTIFY_JOB, portalNotifyResumeKey, queuePortalNoticesFor } from "../src";
import { type Fixture, setup } from "./fixtures";

let f: Fixture;
afterEach(async () => {
  const cur = f;
  f = undefined as unknown as Fixture;
  await cur?.close();
});

test("queuePortalNoticesFor bulk-enqueues waiting posts in 2 SQL queries with exact dedupe and column parity", async () => {
  f = await setup();
  const now = new Date("2026-11-18T10:00:00.000Z");
  const waitingIds = Array.from({ length: 40 }, () => randomUUID());
  const toldId = randomUUID();
  const approvedId = randomUUID();

  await f.db.insert(schema.portalPosts).values([
    ...waitingIds.map((id, i) => ({
      id,
      orgId: f.org.id,
      client: `client-${i % 4}`,
      title: `Post ${i}`,
      type: "reel" as const,
      status: (i % 2 === 0 ? "sent" : "adjusted") as "sent" | "adjusted",
      version: (i % 3) + 1,
      caption: `Caption ${i}`,
    })),
    {
      id: toldId,
      orgId: f.org.id,
      client: "client-0",
      title: "Already told",
      type: "image" as const,
      status: "sent" as const,
      version: 1,
      caption: "",
    },
    {
      id: approvedId,
      orgId: f.org.id,
      client: "client-0",
      title: "Approved",
      type: "image" as const,
      status: "approved" as const,
      version: 1,
      caption: "",
    },
  ]);

  await f.db.insert(schema.portalNotices).values({
    orgId: f.org.id,
    client: "client-0",
    channel: "email",
    contactId: "c1",
    postId: toldId,
    version: 1,
    at: now,
  });

  let queued = 0;
  const stmts = await statementsDuring(async () => {
    queued = await queuePortalNoticesFor(f.db, f.org.id, now);
  });
  expect(queued).toBe(40);
  expect(stmts).toHaveLength(2);

  const jobs = await f.db.select().from(schema.outbox).where(eq(schema.outbox.kind, PORTAL_NOTIFY_JOB));
  expect(jobs).toHaveLength(40);
  for (const job of jobs) {
    expect(job.orgId).toBe(f.org.id);
    expect(job.status).toBe("pending");
    expect(job.maxAttempts).toBe(8);
    expect(job.payload.resumed).toBe(true);
    expect(job.dedupeKey).toBe(portalNotifyResumeKey(String(job.payload.postId), Number(job.payload.version), now));
  }

  // Same sweep timestamp again: `onConflictDoNothing` inserts 0 rows.
  let repeat = -1;
  const repeatStmts = await statementsDuring(async () => {
    repeat = await queuePortalNoticesFor(f.db, f.org.id, now);
  });
  expect(repeat).toBe(0);
  expect(repeatStmts).toHaveLength(2);
});
