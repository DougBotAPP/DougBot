import { afterEach, expect, test } from "bun:test";
import { countQueries, eq, schema } from "@dougbot/db";
import type { IntegrationPrincipal } from "../src/integrations/apps";
import { type AppMessage, appMessageById, readAsApp } from "../src/integrations/traffic";
import { mentionRun, setupEach } from "./fixtures";

const setup = setupEach(afterEach);
const { messages } = schema;

test("69bd0ec353: each cursor page and concurrent delivery project the same people, apps, agents and triggers", async () => {
  const f = await setup();
  const { db, org, agent, owner, general } = f;
  const orgId = org.id,
    channelId = general.id;
  const app = { id: crypto.randomUUID(), name: "Relay", color: "blue", sender: "Mia" };
  const p: IntegrationPrincipal = {
    kind: "integration",
    appId: app.id,
    orgId,
    name: app.name,
    color: app.color,
    channels: new Map([[channelId, { canPost: true }]]),
  };
  const ids = Array.from({ length: 145 }, () => Bun.randomUUIDv7()).sort();
  const run = await mentionRun(f, ids[0] ?? "");
  const expected: AppMessage[] = [];
  const createdAt = new Date();
  const entries = ids.map((id, i) => {
    const mask = i < 16 ? i : 0;
    const author =
      i % 3 === 0
        ? { type: "person" as const, id: owner.id, name: owner.name }
        : i % 3 === 1
          ? { type: "agent" as const, id: agent.id, name: agent.name }
          : { type: "app" as const, id: app.id, name: app.name };
    const threadId = i % 5 ? null : run.triggerMessageId;
    const body = mask & 1 ? "" : `message-${i}`;
    const meta = {
      app,
      artifacts: [{ note: "unused" }],
      ...(mask & 2 ? { notice: {} } : {}),
      ...(mask & 4 ? { confidential: true } : {}),
    };
    if (!mask)
      expected.push({
        id,
        channel_id: channelId,
        thread_id: threadId,
        author,
        sender: author.type === "app" ? app.sender : null,
        text: body,
        in_reply_to: author.type === "agent" ? run.triggerMessageId : null,
        created_at: createdAt.toISOString(),
      });
    return {
      id,
      orgId,
      channelId,
      threadId,
      body,
      createdAt,
      meta,
      authorType: author.type,
      authorUserId: author.type === "person" ? owner.id : null,
      authorAgentId: author.type === "agent" ? agent.id : null,
      agentRunId: author.type === "agent" ? run.id : null,
      deletedAt: mask & 8 ? createdAt : null,
    };
  });
  await db.insert(messages).values(entries);
  for (const limit of [0, 1, 7, 50, 100, 150]) {
    const n = Math.max(1, Math.min(100, limit));
    const page = await readAsApp(db, p, { limit });
    expect(page.messages).toEqual(expected.slice(-n));
    expect(page.next_cursor).toBe(expected.at(-1)?.id ?? null);
    for (const i of [0, 1, 12, 99, 127, 128]) {
      const after = expected[i]?.id;
      const more = await readAsApp(db, p, { limit, after });
      const want = expected.slice(i + 1, i + 1 + n);
      expect(more.messages).toEqual(want);
      expect(more.next_cursor).toBe(want.at(-1)?.id ?? after ?? null);
    }
  }
  const byId = new Map(expected.map((m) => [m.id, m]));
  const requests = [
    ...ids,
    ...ids
      .slice()
      .reverse()
      .map((id) => id.toUpperCase()),
    crypto.randomUUID(),
  ];
  const { result, queries } = await countQueries(() =>
    Promise.all(requests.map((id) => appMessageById(db, orgId, id))),
  );
  expect(result).toEqual(requests.map((id) => byId.get(id.toLowerCase()) ?? null));
  expect(queries).toBe(1);
  expect((await countQueries(() => readAsApp(db, p, {}))).queries).toBe(1);
}, 30000);

test("webhook batches isolate workspaces, leave duplicate IDs unresolved and forget past reads", async () => {
  const { db, org, owner, general } = await setup();
  const orgId = org.id,
    id = Bun.randomUUIDv7();
  const base = {
    id,
    orgId,
    channelId: general.id,
    authorType: "person" as const,
    authorUserId: owner.id,
    body: "first",
  };
  const now = Date.now();
  await db.insert(messages).values({ ...base, createdAt: new Date(now) });
  const get = (org = orgId) => appMessageById(db, org, id);
  for (const count of [1, 3, 20]) {
    const values = await Promise.all(Array.from({ length: count }, (_, i) => get(i % 2 ? crypto.randomUUID() : orgId)));
    expect(values.map((m) => m?.text)).toEqual(values.map((_, i) => (i % 2 ? undefined : "first")));
    if (count > 2) expect(values[0]?.author).not.toBe(values[2]?.author);
  }
  await db.update(messages).set({ body: "edited" }).where(eq(messages.id, id));
  expect((await get())?.text).toBe("edited");
  await db.insert(messages).values({ ...base, createdAt: new Date(now + 10), body: "different" });
  expect(await get()).toBeNull();
  await db.update(messages).set({ deletedAt: new Date() }).where(eq(messages.id, id));
  expect(await get()).toBeNull();
});

test("app messages with missing authors and malformed app labels have the same fallback in both reads", async () => {
  const { db, org, general } = await setup();
  const orgId = org.id,
    channelId = general.id;
  const p: IntegrationPrincipal = {
    kind: "integration",
    appId: crypto.randomUUID(),
    orgId,
    name: "Relay",
    color: "blue",
    channels: new Map([[channelId, { canPost: false }]]),
  };
  const rows = (["app", "person", "agent"] as const).flatMap((authorType) =>
    [null, 1, "", {}, { name: "name" }, { id: "id", name: 9 }].map((app) => ({
      orgId,
      channelId,
      authorType,
      body: "text",
      meta: { app },
    })),
  );
  await db.insert(messages).values(rows);
  const page = await readAsApp(db, p, {});
  expect(page.messages.length).toBe(rows.length);
  for (const m of page.messages) {
    expect(m.author).toEqual({ id: null, name: "", type: m.author.type });
    expect(m.sender).toBeNull();
  }
  expect(await Promise.all(page.messages.map((m) => appMessageById(db, orgId, m.id)))).toEqual(page.messages);
});
