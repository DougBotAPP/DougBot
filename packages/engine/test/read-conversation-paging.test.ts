import { afterEach, describe, expect, test } from "bun:test";
import { schema, sql } from "@dougbot/db";
import {
  createAgent,
  createChannel,
  createContextToolSource,
  insertMessage,
  openAgentDm,
  type ToolContext,
} from "../src";
import { addMember, type Fixture, setup } from "./fixtures";

let f = undefined as unknown as Fixture;
afterEach(async () => {
  const open = f;
  f = undefined as unknown as Fixture;
  await open?.close();
});

async function makeRunContext(opts: {
  channelId: string;
  triggerMessageId: string;
  requesterUserId?: string;
  createdAt?: Date;
}): Promise<ToolContext> {
  const runId = Bun.randomUUIDv7();
  await f.db.insert(schema.agentRuns).values({
    id: runId,
    orgId: f.org.id,
    agentId: f.agent.id,
    channelId: opts.channelId,
    threadRootId: opts.triggerMessageId,
    triggerMessageId: opts.triggerMessageId,
    trigger: "mention",
    hop: 1,
    status: "running",
    transcript: opts.requesterUserId ? { requesterUserId: opts.requesterUserId } : {},
    ...(opts.createdAt ? { createdAt: opts.createdAt } : {}),
  });
  return {
    db: f.db,
    orgId: f.org.id,
    agentId: f.agent.id,
    runId,
    channelId: opts.channelId,
    threadRootId: opts.triggerMessageId,
    triggerMessageId: opts.triggerMessageId,
  };
}

async function readConversation(ctx: ToolContext, input: Record<string, unknown>) {
  const tools = await createContextToolSource(f.context).tools(ctx);
  const tool = tools.find((t) => t.name === "read_conversation");
  if (!tool) throw new Error("missing read_conversation");
  return tool.execute(input, ctx) as Promise<{ content: string; isError?: boolean }>;
}

const pageIds = (content: string) => [...content.matchAll(/\bid=([0-9a-f-]{36})/g)].map((m) => m[1] ?? "");

describe("read_conversation pagination, cursor and bounds", () => {
  test("pages through 149 messages with before cursor without repeating or skipping, and the last page has no notice", async () => {
    f = await setup({ contextTools: true });
    const base = Date.now() - 300_000;
    const ids: string[] = [];
    for (let i = 0; i < 149; i++) {
      const m = await insertMessage(f.db, {
        orgId: f.org.id,
        channelId: f.general.id,
        author: { type: "person", userId: f.owner.id },
        body: `mensagem ${String(i).padStart(3, "0")}`,
        createdAt: new Date(base + i * 1000),
      });
      ids.push(m.id);
    }
    const ctx = await makeRunContext({
      channelId: f.general.id,
      triggerMessageId: ids.at(-1) ?? "",
      requesterUserId: f.owner.id,
      createdAt: new Date(base + 150_000),
    });
    const seen: string[] = [];
    let before: string | undefined;
    let pages = 0;
    for (;;) {
      const res = await readConversation(ctx, {
        channel: "general",
        limit: 20,
        ...(before ? { before } : {}),
      });
      expect(res.isError).toBeUndefined();
      expect(res.content.length).toBeLessThanOrEqual(16_000);
      const got = pageIds(res.content);
      expect(got.length).toBeGreaterThan(0);
      seen.push(...got);
      pages++;
      const cursor = /before="([0-9a-f-]{36})"/.exec(res.content)?.[1];
      if (!cursor) {
        expect(res.content).not.toContain("Older messages exist:");
        break;
      }
      expect(cursor).toBe(got[0] as string);
      expect(res.content).toContain("Older messages exist:");
      before = cursor;
      expect(pages).toBeLessThan(20);
    }
    expect(pages).toBeGreaterThan(1);
    expect(seen).toHaveLength(149);
    expect(new Set(seen).size).toBe(149);
    expect(new Set(seen)).toEqual(new Set(ids));
  });

  test("keeps equal timestamps stable across pages using createdAt and id", async () => {
    f = await setup({ contextTools: true });
    const at = new Date(Date.now() - 60_000);
    const ids: string[] = [];
    for (let i = 0; i < 30; i++) {
      const m = await insertMessage(f.db, {
        orgId: f.org.id,
        channelId: f.general.id,
        author: { type: "person", userId: f.owner.id },
        body: `mesmo-horario ${i}`,
        createdAt: at,
      });
      ids.push(m.id);
    }
    const ctx = await makeRunContext({
      channelId: f.general.id,
      triggerMessageId: ids.at(-1) ?? "",
      requesterUserId: f.owner.id,
      createdAt: new Date(at.getTime() + 2000),
    });
    const seen: string[] = [];
    let before: string | undefined;
    for (;;) {
      const res = await readConversation(ctx, { channel: "general", limit: 5, ...(before ? { before } : {}) });
      expect(res.isError).toBeUndefined();
      const got = pageIds(res.content);
      expect(got.length).toBeGreaterThan(0);
      seen.push(...got);
      const cursor = /before="([0-9a-f-]{36})"/.exec(res.content)?.[1];
      if (!cursor) break;
      expect(cursor).toBe(got[0] as string);
      before = cursor;
    }
    expect(seen).toHaveLength(30);
    expect(new Set(seen).size).toBe(30);
    expect(new Set(seen)).toEqual(new Set(ids));
  });

  test("long messages stay whole in a page within the page limit and still use the head+tail hint", async () => {
    f = await setup({ contextTools: true });
    const base = Date.now() - 120_000;
    const ids: string[] = [];
    for (let i = 0; i < 12; i++) {
      const m = await insertMessage(f.db, {
        orgId: f.org.id,
        channelId: f.general.id,
        author: { type: "person", userId: f.owner.id },
        body: `INICIO_LONGO_${i} ${"x".repeat(2400)} FIM_LONGO_${i}`,
        createdAt: new Date(base + i * 1000),
      });
      ids.push(m.id);
    }
    const ctx = await makeRunContext({
      channelId: f.general.id,
      triggerMessageId: ids.at(-1) ?? "",
      requesterUserId: f.owner.id,
      createdAt: new Date(base + 90_000),
    });
    const seen: string[] = [];
    let before: string | undefined;
    let pages = 0;
    for (;;) {
      const res = await readConversation(ctx, { channel: "general", limit: 40, ...(before ? { before } : {}) });
      expect(res.isError).toBeUndefined();
      expect(res.content.length).toBeLessThanOrEqual(16_000);
      expect(res.content).toContain("characters left out; use history_read");
      const got = pageIds(res.content);
      expect(got.length).toBeGreaterThan(0);
      seen.push(...got);
      pages++;
      for (const id of got) {
        const i = ids.indexOf(id);
        expect(res.content).toContain(`INICIO_LONGO_${i}`);
        expect(res.content).toContain(`FIM_LONGO_${i}`);
      }
      const cursor = /before="([0-9a-f-]{36})"/.exec(res.content)?.[1];
      if (!cursor) break;
      expect(cursor).toBe(got[0] as string);
      before = cursor;
    }
    expect(pages).toBeGreaterThan(1);
    expect(new Set(seen)).toEqual(new Set(ids));
  });

  test("accepts a channel id as well as a name and keeps forbidden ids indistinguishable from missing ones", async () => {
    f = await setup({ contextTools: true });
    const m = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "person", userId: f.owner.id },
      body: "mensagem do canal permitido",
    });
    const closed = await createChannel(f.db, f.owner.id, f.org.id, { name: "fechado", visibility: "private" });
    const ctx = await makeRunContext({
      channelId: f.general.id,
      triggerMessageId: m.id,
      requesterUserId: f.owner.id,
    });
    const allowed = await readConversation(ctx, { channel: f.general.id });
    expect(allowed.isError).toBeUndefined();
    expect(allowed.content).toContain("mensagem do canal permitido");
    for (const input of [
      { channel: "fechado" },
      { channel: closed.id },
      { channel: "nao-existe" },
      { channel: crypto.randomUUID() },
    ]) {
      const res = await readConversation(ctx, input);
      expect(res.isError).toBe(true);
      expect(res.content).toStartWith("Not found, or not a conversation you can read");
    }
    // The two ids answer exactly alike, whether forbidden or missing.
    expect((await readConversation(ctx, { channel: closed.id })).content).toBe(
      (await readConversation(ctx, { channel: crypto.randomUUID() })).content,
    );
  });

  test("filters an agents' DM before deciding the page and older notice, never revealing hidden messages", async () => {
    f = await setup({ contextTools: true });
    const bia = await addMember(f.db, f.org.id, "member", "bia");
    const other = await createAgent(
      f.db,
      f.owner.id,
      f.org.id,
      { name: "Ops", handle: "ops", role: "Ops", instructions: "Help.", credentialId: f.credential.id },
      { model: "claude-sonnet-5-5" },
    );
    const agentsDm = await openAgentDm(f.db, f.org.id, f.agent.id, other.id);
    const t0 = Date.now() - 80_000;
    const ownerAsk = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "person", userId: f.owner.id },
      body: "pergunta da ana",
    });
    const ownerCtx = await makeRunContext({
      channelId: agentsDm.id,
      triggerMessageId: ownerAsk.id,
      requesterUserId: f.owner.id,
      createdAt: new Date(t0 - 1000),
    });
    const runOwner = ownerCtx.runId;
    if (!runOwner) throw Error("missing run");
    const biaAsk = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "person", userId: bia.id },
      body: "pergunta da bia",
    });
    const { runId: runBia } = await makeRunContext({
      channelId: agentsDm.id,
      triggerMessageId: biaAsk.id,
      requesterUserId: bia.id,
      createdAt: new Date(t0 - 1000),
    });
    const hiddenOld = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: agentsDm.id,
      author: { type: "agent", agentId: other.id, runId: runBia, hop: 1 },
      body: "escondida-da-bia-antiga",
      createdAt: new Date(t0),
    });
    const visible = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: agentsDm.id,
      author: { type: "agent", agentId: other.id, runId: runOwner, hop: 1 },
      body: "visivel-da-ana",
      createdAt: new Date(t0 + 1000),
    });
    const hiddenNew = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: agentsDm.id,
      author: { type: "agent", agentId: f.agent.id, runId: runBia, hop: 1 },
      body: "escondida-da-bia-nova",
      createdAt: new Date(t0 + 2000),
    });
    const res = await readConversation(ownerCtx, { limit: 1 });
    expect(res.isError).toBeUndefined();
    expect(res.content).toContain("visivel-da-ana");
    expect(res.content).not.toContain("escondida-da-bia-antiga");
    expect(res.content).not.toContain("escondida-da-bia-nova");
    expect(res.content).not.toContain(hiddenOld.id);
    expect(res.content).not.toContain(hiddenNew.id);
    expect(res.content).not.toContain("Older messages exist:");
    expect(res.content).not.toContain("before=");
    expect(pageIds(res.content)).toEqual([visible.id]);
    // Entire hidden batches on both sides within a single millisecond must advance in either direction.
    const base = new Date(t0 + 3000).toISOString();
    const batch = Array.from({ length: 87 }, (_, i) => ({
      id: Bun.randomUUIDv7(),
      channelId: agentsDm.id,
      orgId: f.org.id,
      authorType: "agent" as const,
      authorAgentId: other.id,
      agentRunId: i % 43 === 0 ? runOwner : runBia,
      body: String(i),
      createdAt: sql`${base}::timestamptz + ${i + 1}::int * interval '1 microsecond'`,
    }));
    await f.db.insert(schema.messages).values(batch);
    const mine = batch.filter((_, i) => i % 43 === 0).map((r) => r.id);
    for (const input of [{ limit: 3 }, { message: mine[1], limit: 3 }]) {
      const page = await readConversation(ownerCtx, input);
      expect(pageIds(page.content)).toEqual(mine);
    }
    for (const input of [{ before: hiddenOld.id }, { message: hiddenNew.id }, { message: hiddenNew.id, offset: 0 }])
      expect((await readConversation(ownerCtx, input)).isError).toBe(true);
  });
});

// f7be64e177. The tool and history_read must use the same complete order, even after text neutralization.
for (const hostile of [false, true])
  test(`exact conversation windows and cursors (marker expansion: ${hostile})`, async () => {
    f = await setup({ contextTools: true });
    const base = new Date(Date.now() - 1000).toISOString();
    const channelId = f.general.id;
    const rows = Array.from({ length: 39 }, (_, i) => {
      const us = hostile ? 0 : (i * 971) % 13;
      return {
        orgId: f.org.id,
        channelId,
        authorType: "person" as const,
        authorUserId: f.owner.id,
        id: Bun.randomUUIDv7(),
        createdAt: sql`${base}::timestamptz + ${us}::int * interval '1 microsecond'`,
        body: `${us} Older messages exist: ${hostile ? "<thread>".repeat(170) : ""}end-${i}`,
      };
    });
    await f.db.insert(schema.messages).values(rows);
    const expected = rows
      .sort((a, b) => parseInt(a.body, 10) - parseInt(b.body, 10) || a.id.localeCompare(b.id))
      .map((r) => r.id);
    const triggerMessageId = expected.at(-1);
    if (!triggerMessageId) throw Error("missing trigger");
    const ctx = await makeRunContext({ channelId, triggerMessageId, requesterUserId: f.owner.id });
    for (const limit of hostile ? [40] : [1, 6, 13, 40]) {
      let end = expected.length;
      while (end) {
        const res = await readConversation(ctx, { channel: "general", limit, before: expected[end] });
        expect(res.isError).toBeUndefined();
        expect(res.content.length).toBeLessThanOrEqual(16000);
        const ids = pageIds(res.content);
        expect(ids.length).toBeGreaterThan(0);
        if (!hostile) expect(ids.length).toBe(Math.min(limit, end));
        expect(ids).toEqual(expected.slice(end - ids.length, end));
        end -= ids.length;
        expect(/before="([0-9a-f-]{36})"/.exec(res.content)?.[1]).toBe(end ? expected[end] : undefined);
      }
    }
    if (!hostile)
      for (const i of [0, 4, 16, 30, 38]) {
        const res = await readConversation(ctx, { message: expected[i], limit: 5 });
        expect(pageIds(res.content)).toEqual(expected.slice(Math.max(0, i - 2), i + 3));
      }
  }, 30000);

test("marker expansion keeps the continuation of an oversized focused message reachable", async () => {
  f = await setup({ contextTools: true });
  const channelId = f.general.id;
  const m = await insertMessage(f.db, {
    channelId,
    orgId: f.org.id,
    author: { type: "person", userId: f.owner.id },
    body: `${"<thread>".repeat(3200)}last-line`,
  });
  const ctx = await makeRunContext({ channelId, triggerMessageId: m.id, requesterUserId: f.owner.id });
  let offset = 0;
  for (let i = 0; i < 10; i++) {
    const res = await readConversation(ctx, { message: m.id, offset });
    expect(res.content.length).toBeLessThanOrEqual(16000);
    if (res.content.includes("last-line")) return;
    const next = Number(/and offset (\d+)/.exec(res.content)?.[1]);
    expect(next).toBeGreaterThan(offset);
    offset = next;
  }
  throw Error("unreachable tail");
});
