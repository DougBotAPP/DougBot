import { afterEach, expect, test } from "bun:test";
import { schema } from "@dougbot/db";
import { createChannel, listMessages } from "../src";
import { AGENT_ONLY_NOTICES, QUIET_NOTICES } from "../src/notices";
import { type Fixture, setup } from "./fixtures";

let f: Fixture;
afterEach(async () => f?.close());

test("b0b154d71e e1cfe9ce01 each thread keeps its own latest three visible replies and independent activity", async () => {
  f = await setup();
  const { db, general, org, owner, agent } = f;
  const orgId = org.id;
  const channelId = general.id;
  const author = { orgId, channelId, authorType: "agent" as const, authorAgentId: agent.id };
  const at = (i: number) => new Date(1_750_000_000_000 + i);
  const sizes = [0, 1, 2, 3, 4, 9, 20, 601];
  const roots = sizes.map((_, i) => ({ ...author, id: Bun.randomUUIDv7(), createdAt: at(i), body: `root ${i}` }));
  await db.insert(schema.messages).values(roots);
  for (const [i, root] of roots.entries()) {
    const reply = { ...author, threadId: root.id };
    const visible = Array.from({ length: sizes[i] ?? 0 }, (_, j) => ({
      ...reply,
      id: `00000000-0000-4000-8000-${String(i * 1000 + j).padStart(12, "0")}`,
      createdAt: at(1000 * (i + 1) + Math.floor(j / 3)),
      body: String(j),
    }));
    // Equal timestamps and reverse insertion order force the ID tie-breaker, including at the cutoff.
    if (visible.length) await db.insert(schema.messages).values(visible.reverse());
    await db.insert(schema.messages).values([
      ...[...AGENT_ONLY_NOTICES, ...QUIET_NOTICES].map((kind) => ({
        ...reply,
        body: kind,
        createdAt: at(9000),
        meta: { notice: { kind } },
      })),
      { ...reply, body: "anchor", createdAt: at(9001), meta: { longWork: { silent: true } } },
      { ...reply, body: "gone", createdAt: at(9002), deletedAt: at(9003) },
    ]);
  }
  for (const limit of [1, 2, 4, 8, 200]) {
    const page = await listMessages(db, owner.id, orgId, channelId, { includeReplies: true, limit });
    expect(page.map((r) => r.id)).toEqual(roots.slice(-limit).map((r) => r.id));
    for (const root of page) {
      const i = roots.findIndex((r) => r.id === root.id);
      const n = sizes[i] ?? 0;
      expect(root.replies?.count).toBe(n);
      expect(root.replies?.lastAt).toBe(n ? at(1000 * (i + 1) + Math.floor((n - 1) / 3)).toISOString() : null);
      expect(root.replies?.latest.map((m) => [m.threadId, m.body])).toEqual(
        Array.from({ length: Math.min(n, 3) }, (_, j) => [root.id, String(Math.max(n - 3, 0) + j)]),
      );
    }
  }
}, 30000);

test("a reply pointing to a root in another channel stays out of that channel's preview and counts", async () => {
  f = await setup();
  const { db, org, owner, general } = f;
  const orgId = org.id;
  const other = await createChannel(db, owner.id, orgId, { name: "other", visibility: "private" });
  const author = { orgId, channelId: general.id, authorType: "person" as const, authorUserId: owner.id };
  for (const n of [0, 1, 3, 4]) {
    const threadId = Bun.randomUUIDv7();
    await db.insert(schema.messages).values({ ...author, id: threadId, body: "root" });
    const reply = { ...author, threadId };
    await db
      .insert(schema.messages)
      .values([
        ...Array.from({ length: n }, () => ({ ...reply, body: "local" })),
        { ...reply, body: "elsewhere", channelId: other.id },
      ]);
    const result = await listMessages(db, owner.id, orgId, general.id, { includeReplies: true });
    const preview = result.find((m) => m.id === threadId)?.replies;
    expect(preview?.count).toBe(n);
    expect(preview?.latest.map((m) => m.body)).toEqual(Array(Math.min(n, 3)).fill("local"));
  }
});

test("media attached to a reply is visible without moving the thread activity or counting twice", async () => {
  f = await setup();
  const { db, org, owner, general, agent } = f;
  const author = { orgId: org.id, channelId: general.id, authorType: "agent" as const, authorAgentId: agent.id };
  const at = (i: number) => new Date(1_750_000_000_000 + i);
  for (const n of [1, 2, 3, 7]) {
    const threadId = Bun.randomUUIDv7();
    await db.insert(schema.messages).values({ ...author, id: threadId, createdAt: at(n), body: "root" });
    const replies = Array.from({ length: n }, (_, i) => {
      const id = Bun.randomUUIDv7();
      return [
        { ...author, id, threadId, body: String(i), createdAt: at(2 * i + 10) },
        { ...author, id: Bun.randomUUIDv7(), threadId, body: "", meta: { mediaAfter: id }, createdAt: at(2 * i + 11) },
      ];
    }).flat();
    await db.insert(schema.messages).values(replies);
    const page = await listMessages(db, owner.id, org.id, general.id, { includeReplies: true });
    const preview = page.find((m) => m.id === threadId)?.replies;
    expect(preview?.count).toBe(n);
    expect(preview?.lastAt).toBe(at(2 * n + 8).toISOString());
    expect(preview?.latest.map((m) => m.id)).toEqual(replies.slice(-3).map((m) => m.id));
  }
});
