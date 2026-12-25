import { afterEach, expect, test } from "bun:test";
import { eq, schema } from "@dougbot/db";
import {
  accessSubject,
  consolidateItem,
  consolidateOrg,
  createChannel,
  insertContextItem,
  type NewContextItem,
  proposeFromItem,
} from "../src";
import { findCandidates } from "../src/context/judgments";
import { type Fixture, setup } from "./fixtures";

let f: Fixture;
afterEach(() => f?.close());

async function scopes() {
  f = await setup();
  const pub = f.general.id;
  const priv = (await createChannel(f.db, f.owner.id, f.org.id, { name: "finance", visibility: "private" })).id;
  const data = (channelIds: string[], scopeId = pub): NewContextItem => ({
    orgId: f.org.id,
    kind: "fact",
    scopeType: "channel",
    scopeId,
    channelIds,
    subject: "billing contact",
    content: "The billing contact for this team is Maria.",
  });
  return { pub, priv, data };
}

test("3e8334d08e: word matching only changes a memory with the same set of source channels", async () => {
  const { pub, priv, data } = await scopes();
  const map = new Map<string, string>();
  const sets = [[], [pub], [priv], [pub, priv]];
  for (const list of [sets, [...sets].reverse()]) {
    for (const channels of list) {
      const key = channels.join();
      const input = data([...channels].reverse());
      const result = await consolidateItem(f.db, input);
      if (map.has(key)) {
        expect(result.action).toBe("merged");
        expect(result.item.id).toBe(map.get(key) ?? "");
      } else {
        expect(result.action).toBe("created");
        map.set(key, result.item.id);
      }
      expect([...result.item.channelIds].sort()).toEqual([...channels].sort());
    }
  }
  for (const channels of sets) {
    const change = await consolidateItem(f.db, { ...data(channels), content: "Send all invoices to Andre instead." });
    expect(change.action).toBe("superseded");
    expect(change.previous?.id).toBe(map.get(channels.join()) ?? "");
  }
});

test("714dbf07f0 e32666e57f: daily deduplication respects channel sets, tabs and unscoped items", async () => {
  const { pub, priv, data } = await scopes();
  const cases = [
    data([]),
    data([pub]),
    data([priv]),
    data([pub, priv]),
    data([pub], `${pub}:tab:first`),
    data([pub], `${pub}:tab:other`),
  ];
  for (const input of cases) {
    await insertContextItem(f.db, input);
    await insertContextItem(f.db, { ...input, channelIds: [...(input.channelIds ?? [])].reverse() });
  }
  await consolidateOrg(f.context, f.org.id);
  const active = await f.db.select().from(schema.contextItems).where(eq(schema.contextItems.status, "active"));
  const rows = active.filter((r) => r.content === cases[0]?.content);
  expect(rows).toHaveLength(cases.length);
  for (const item of cases) {
    const same = rows.filter(
      (r) =>
        r.scopeId === item.scopeId && [...r.channelIds].sort().join() === [...(item.channelIds ?? [])].sort().join(),
    );
    expect(same.map((r) => r.recurrence)).toEqual([2]);
  }
});

test("e32666e57f: every source and the strongest confidence survive a group of daily merges", async () => {
  const { pub, data } = await scopes();
  const sourceIds = Array.from({ length: 5 }, () => crypto.randomUUID());
  for (const [i, id] of sourceIds.entries()) {
    const row = await insertContextItem(f.db, {
      ...data([pub]),
      sourceIds: [id],
      trust: i === 1 ? "low" : "high",
      confidence: i === 1 ? 1 : 0.6,
    });
    await f.db
      .update(schema.contextItems)
      .set({ createdAt: new Date(Date.now() - 10000 + i) })
      .where(eq(schema.contextItems.id, row.id));
  }
  const result = await consolidateOrg(f.context, f.org.id);
  expect(result.merged).toBe(4);
  const rows = await f.db.select().from(schema.contextItems).where(eq(schema.contextItems.status, "active"));
  const row = rows.find((r) => r.content === data([pub]).content);
  if (!row) throw Error("missing survivor");
  expect(new Set(row.sourceIds)).toEqual(new Set(sourceIds));
  expect(row.recurrence).toBe(5);
  expect(row.confidence).toBe(1);
  expect(row.trust).toBe("low");
  expect(row.verified).toBe(false);
});

test("714dbf07f0: a write outside a tab cannot consume a tab's memory with matching words", async () => {
  const { pub, data } = await scopes();
  for (const tab of ["first", "other", null]) {
    const { action } = await consolidateItem(f.db, data([pub], tab ? `${pub}:tab:${tab}` : pub));
    expect(action).toBe("created");
  }
});

test("3e8334d08e: identical descriptions keep the holder and service distinct in every merge path", async () => {
  const { data } = await scopes();
  const rows = ["@dev billing", "@dev store", "@ops billing", "@ops store", ""].map((key) => ({
    ...data([]),
    scopeType: "org" as const,
    scopeId: f.org.id,
    subject: key ? accessSubject(key) : "billing contact",
  }));
  for (const input of rows) {
    expect(await findCandidates(f.db, input)).toHaveLength(0);
    expect((await consolidateItem(f.db, input)).action).toBe("created");
  }
  for (const input of rows) {
    expect(await findCandidates(f.db, input)).toHaveLength(1);
    expect((await consolidateItem(f.db, input)).action).toBe("merged");
  }
  await consolidateOrg(f.context, f.org.id);
  const active = await f.db.select().from(schema.contextItems).where(eq(schema.contextItems.status, "active"));
  expect(active.filter((r) => r.content === rows[0]?.content).map((r) => r.recurrence)).toEqual(rows.map(() => 2));
});

test("3e8334d08e: promotions require every source to remain public in this workspace", async () => {
  const { pub, priv, data } = await scopes();
  const isolated = await createChannel(f.db, f.owner.id, f.org.id, { name: "silo", visibility: "public" });
  await f.db.update(schema.channels).set({ isolated: true }).where(eq(schema.channels.id, isolated.id));
  for (const ids of [[priv], [pub, priv], [isolated.id], [crypto.randomUUID()], [pub], []]) {
    const row = await insertContextItem(f.db, {
      ...data(ids),
      scopeType: "org",
      scopeId: f.org.id,
      confidence: 1,
      content: `The delivery reference is ${crypto.randomUUID()}.`,
    });
    const [item] = await f.db
      .update(schema.contextItems)
      .set({ recurrence: 2 })
      .where(eq(schema.contextItems.id, row.id))
      .returning();
    if (!item) throw Error("missing item");
    expect(!!(await proposeFromItem(f, item)), ids.join()).toBe(ids.every((id) => id === pub));
  }
});
