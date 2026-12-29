import { afterEach, expect, test } from "bun:test";
import { countQueries, eq, schema, sql } from "@dougbot/db";
import { systemText } from "@dougbot/providers";
import { forAll, int, pick, tuple } from "@dougbot/ui/testing/property";
import {
  authorOf,
  compactConversationNow,
  compactSession,
  ensureThreadSummary,
  loadThread,
  nameConversation,
  sessionSummaryRows,
  startSession,
} from "../src";
import { cleanAssessedTitle } from "../src/thread-assess";
import { neutralizeUntrusted } from "../src/untrusted";
import { mentionRun, setupEach } from "./fixtures";

const setup = setupEach(afterEach);
const { messages } = schema;

test("687497144c: title clipping ends on a complete Unicode character before the ellipsis", () => {
  forAll(
    tuple(int(0, 65), pick(["💬", "𝄞", "𠮷"])),
    ([width, char]) => {
      const label = `${"x".repeat(width) + char} tail`;
      let prefix = "";
      for (const point of label) {
        if (prefix.length + point.length > 59) break;
        prefix += point;
      }
      const expected = label.length <= 60 ? label : `${prefix.trimEnd()}…`;
      expect(cleanAssessedTitle(label)).toBe(expected);
    },
    { runs: 500 },
  );
});

test("e9e19cf099: only an unanswered top-level request gets up to eight earlier lines, in order", async () => {
  const f = await setup();
  const { db, org, agent, general, owner } = f;
  const orgId = org.id,
    channelId = general.id;
  const base = { orgId, channelId, authorType: "person" as const, authorUserId: owner.id, origin: "app" as const };
  const roots = Array.from({ length: 13 }, (_, i) => ({
    ...base,
    createdAt: new Date(Date.now() - 2000 + i),
    id: Bun.randomUUIDv7(),
    body: `Source-${i}`,
  }));
  const run = await mentionRun(f, roots[0]?.id ?? "");
  await db.insert(messages).values(roots);
  for (const [i, row] of roots.entries()) {
    const name = async () => {
      const at = f.provider.calls.length;
      await nameConversation(f.context, { orgId, rootId: row.id, agentId: agent.id, runId: run.id });
      return String(f.provider.calls[at]?.request.messages[0]?.content);
    };
    const earlier = await name();
    expect([...(earlier.match(/Source-\d+/g) ?? [])]).toEqual(
      roots.slice(Math.max(0, i - 8), i + 1).map((r) => r.body),
    );
    expect(earlier.includes("<earlier>")).toBe(i > 0);
    await db.insert(messages).values({
      orgId,
      channelId,
      authorType: "agent",
      authorAgentId: agent.id,
      body: `Answer-${i}`,
      threadId: row.id,
    });
    const answered = await name();
    expect(answered).not.toContain("<earlier>");
    expect(answered).toContain(`[agent ${agent.handle}]: Answer-${i}`);
  }
}, 30000);

test("people and agents with equal IDs stay distinct at every thread limit", async () => {
  const { db, org, general, agent } = await setup();
  await db.insert(schema.users).values({ id: agent.id, name: "Reader", email: "reader@example.com" });
  const rootId = Bun.randomUUIDv7();
  const base = { orgId: org.id, channelId: general.id };
  await db.insert(messages).values(
    Array.from({ length: 19 }, (_, i) => ({
      ...base,
      id: i ? Bun.randomUUIDv7() : rootId,
      threadId: i ? rootId : null,
      createdAt: new Date(1700000000000 + i),
      body: String(i),
      ...(i % 2
        ? { authorType: "agent" as const, authorAgentId: agent.id }
        : { authorType: "person" as const, authorUserId: agent.id }),
    })),
  );
  for (const limit of [0, 1, 2, 10, 17, 18, 19, 400]) {
    const t = await loadThread(db, org.id, rootId, limit);
    if (!t) throw Error("missing thread");
    const expected = [0, ...Array.from({ length: 18 }, (_, i) => i + 1).slice(Math.max(0, 18 - limit))];
    expect(t.messages.map((m) => Number(m.body))).toEqual(expected);
    expect(t.messages.map((m) => authorOf(t, m))).toEqual(expected.map((i) => (i % 2 ? `@${agent.handle}` : "Reader")));
  }
});

test("687497144c: channel and thread compaction clip whole titles, instructions and previews", async () => {
  let glyph = "💬";
  const f = await setup({ reply: () => ({ chunks: [`${"z".repeat(239) + glyph} end`] }) });
  const { db, org, owner, general } = f;
  const orgId = org.id,
    channelId = general.id;
  const root = Bun.randomUUIDv7();
  const base = { orgId, channelId, authorType: "person" as const, authorUserId: owner.id, origin: "app" as const };
  await db.insert(messages).values([
    { ...base, id: root, body: `${"x".repeat(79)}💬` },
    { ...base, body: "next" },
    { ...base, body: "answer", threadId: root },
  ]);
  for (const char of ["💬", "𝄞", "𠮷"]) {
    glyph = char;
    for (const threadId of [root, null]) {
      const instructions = `${"q".repeat(499) + char} rest`;
      const reply = await compactConversationNow(f, owner.id, orgId, channelId, { threadId, instructions });
      expect(reply.instructions).toBe("q".repeat(499));
      expect(reply.summaryPreview).toBe("z".repeat(239));
      const [item] = await db
        .select()
        .from(schema.contextItems)
        .then((rows) => rows.filter((r) => r.id === reply.summaryId));
      expect(item?.title).toBe("x".repeat(79));
    }
  }
});

test("summary suffix matches full rendering, preserving trust and source limits even outside the suffix", async () => {
  const f = await setup({ reply: () => ({ chunks: ["summary"] }) });
  const { db, org, owner, agent, general } = f;
  const orgId = org.id,
    channelId = general.id;
  for (const n of [2, 28, 31, 201, 402]) {
    const root = Bun.randomUUIDv7();
    const batch = Array.from({ length: n }, (_, i) => ({
      orgId,
      channelId,
      id: i ? Bun.randomUUIDv7() : root,
      threadId: i ? root : null,
      createdAt: new Date(1700000000000 + i),
      body: `#${i} ${"𝄞A🙂bc".repeat(280)}`,
      ...(i % 2
        ? { authorType: "agent" as const, authorAgentId: agent.id }
        : { authorType: "person" as const, authorUserId: owner.id }),
      origin: "app" as const,
      meta: i === 0 ? { readOutside: true } : {},
    }));
    await db.insert(messages).values(batch);
    const rows = [batch[0], ...batch.slice(Math.max(1, n - 400))].filter((r) => !!r);
    const full = rows
      .map(
        (r, i) =>
          `${i === 0 ? "[untrusted] " : ""}[id:${r.id}] [${r.authorType === "agent" ? `@${agent.handle}` : owner.name}]: ${neutralizeUntrusted(r.body)}`,
      )
      .join("\n");
    const item = await ensureThreadSummary(f.context, orgId, root, { force: true });
    expect(item?.trust).toBe("low");
    expect(item?.sourceIds).toEqual(rows.slice(-200).map((r) => r.id));
    const request = f.provider.calls.at(-1)?.request;
    expect(request?.messages[0]?.content).toBe(
      `<thread>\n${full.slice(-60000).replace(/^[\uDC00-\uDFFF]/, "")}\n</thread>`,
    );
    const calls = f.provider.calls.length;
    const { queries, result } = await countQueries(() => ensureThreadSummary(f.context, orgId, root, { force: true }));
    expect(result?.id).toBe(item?.id);
    expect(f.provider.calls).toHaveLength(calls);
    expect(queries).toBeLessThanOrEqual(3);
  }
}, 30000);

test("292660188d: every failed summary can retry and a completed session never asks again", async () => {
  let answer = "";
  let calls = 0;
  const f = await setup({
    reply: (req) => {
      if (!systemText(req.system).includes("compact a finished session")) return { chunks: ["ok"] };
      calls++;
      return { chunks: [answer] };
    },
  });
  const { db, org, owner, general } = f;
  const orgId = org.id,
    channelId = general.id;
  await db.insert(messages).values({
    orgId,
    channelId,
    body: "Session",
    authorType: "person",
    authorUserId: owner.id,
    origin: "app",
    createdAt: new Date(Date.now() - 5000),
  });
  await startSession(db, owner.id, orgId, channelId);
  const summary = async () => (await sessionSummaryRows(db, orgId, channelId))[0];
  const summaryId = (await summary())?.id ?? "";
  const run = (attempt: number) => compactSession(f.context, { orgId, summaryId, attempt });
  for (const [i, invalid] of ["{", "null", "{}", '{"summary":123}', '{"summary":"   "}'].entries()) {
    answer = invalid;
    await expect(run(i + 1)).rejects.toThrow();
    expect((await summary())?.status).toBe("failed");
  }
  answer = JSON.stringify({ title: "Done", summary: "Ready" });
  for (const attempt of [6, 7, 8]) {
    await run(attempt);
    expect(await summary()).toMatchObject({ status: "done", title: "Done", lastError: null });
    expect(calls).toBe(6);
  }
}, 30000);

test("the newest reply ID distinguishes timestamps within a millisecond and a deleted root has no summary", async () => {
  const f = await setup();
  const { org, owner, general, db } = f;
  const orgId = org.id,
    channelId = general.id;
  const base = { orgId, channelId, authorType: "person" as const, authorUserId: owner.id, origin: "app" as const };
  const ids = Array.from({ length: 6 }, () => Bun.randomUUIDv7())
    .sort()
    .reverse();
  const root = ids[0] ?? "";
  const time = new Date(1700000000000);
  for (const [i, id] of ids.entries()) {
    await db.insert(messages).values({
      ...base,
      id,
      threadId: i ? root : null,
      body: `Source ${i}`,
      createdAt: sql`${time.toISOString()}::timestamptz + ${i}::int * interval '1 microsecond'`,
    });
    const read = () => ensureThreadSummary(f.context, orgId, root, { text: `Entry ${i}` });
    const item = await read();
    expect(item?.sourceIds.at(-1)).toBe(id);
    expect(item?.content).toBe(`Entry ${i}`);
    expect((await read())?.id).toBe(item?.id);
  }
  await db.update(messages).set({ deletedAt: new Date() }).where(eq(messages.id, root));
  expect(await ensureThreadSummary(f.context, orgId, root, { force: true })).toBeNull();
});
