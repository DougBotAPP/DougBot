import { afterEach, expect, test } from "bun:test";
import { eq, schema } from "@dougbot/db";
import { statementsDuring } from "@dougbot/db/testing";
import { createJobHandlers, drainOutbox, essentialMemory } from "../src";
import { currentMemoryLines, heldIn, type MemoryLine, memoryNews } from "../src/cli-session/held-memory";
import { resendContext } from "../src/cli-session/turn-context";
import { cliAgent, post, scriptedCli, statusOf } from "./cli-session-fixtures";
import { type Fixture, setup } from "./fixtures";

/** A session is told the new lines of its memory (docs/adr/doug-0068-agent-as-cli-session.md, addendum 2026-12-24). */

let f: Fixture | undefined;
afterEach(async () => {
  await f?.close();
  f = undefined;
});

const line = (id: string, words: string): MemoryLine => ({ id, line: `- ${words}` });
const now = (...lines: MemoryLine[]) => new Map(lines.map((l) => [l.id, l.line]));
const price = line("a", "Price: 10");
const hours = line("b", "Hours: 9 to 5");

test("reuse only this turn's essential lines and apply their audience to changes outside the block", async () => {
  f = await setup();
  const { db, agent, general, org, owner } = f;
  const reader = { orgId: org.id, agentId: agent.id, channelId: general.id };
  const base = { orgId: org.id, agentId: agent.id, scopeType: "agent", scopeId: agent.id, kind: "fact" } as const;
  const saved = await db
    .insert(schema.contextItems)
    .values([
      { ...base, content: "Store hours", pinned: true },
      { ...base, content: "Updated price", channelIds: [general.id] },
      { ...base, content: "Other channel", channelIds: [crypto.randomUUID()] },
      { ...base, content: "Also from another channel", channelIds: [general.id, crypto.randomUUID()] },
      { ...base, content: "Private", scopeType: "person", scopeId: owner.id },
      { ...base, content: "Disputed", disputed: true },
      { ...base, content: "Untrusted", trust: "low" },
      { ...base, content: "Archived", status: "archived" },
      { ...base, content: "Credential", title: `sk-${"x".repeat(22)}` },
    ])
    .returning({ id: schema.contextItems.id });
  const first = await essentialMemory(db, reader);
  expect(first?.lines.map((l) => l.line)).toEqual(["- Store hours", "- Updated price"]);
  const known = first?.lines ?? [];
  const ids = saved.map((s) => s.id);
  const queries = await statementsDuring(async () => {
    expect(await currentMemoryLines(db, reader, ids.slice(0, 2), known)).toEqual(now(...known));
  });
  expect(queries).toHaveLength(0);
  const reused = known.slice(0, 1);
  expect(await currentMemoryLines(db, reader, ids, reused)).toEqual(now(...known));
  const changed = ids[1];
  if (!changed) throw Error("missing price");
  await db
    .update(schema.contextItems)
    .set({ channelIds: [crypto.randomUUID(), general.id], content: "Restricted update" })
    .where(eq(schema.contextItems.id, changed));
  const after = await currentMemoryLines(db, reader, ids, reused);
  const news = memoryNews(heldIn(known, first?.text ?? ""), reused, after);
  expect(news.text).toContain("No longer in your memory");
  expect(news.text).not.toContain("Restricted update");
  expect(news.held[changed]).toBeUndefined();
});

test("only what is new is said; nothing when nothing changed", () => {
  const held = heldIn([price], price.line);
  expect(memoryNews(held, [price], now(price))).toEqual({ text: "", held });
  const more = memoryNews(held, [price, hours], now(price));
  expect(more.text).toStartWith("# New in your memory (essential)\n");
  expect(more.text).toContain(hours.line);
  expect(more.text).not.toContain(price.line);
  expect(memoryNews(more.held, [hours, price], now(price, hours)).text).toBe("");
});

test("a changed item is said in its new words, wherever it is kept now; one no longer true is taken back once", () => {
  const held = heldIn([price, hours], `${price.line}\n${hours.line}`);
  const dearer = line("a", "Price: 12");
  expect(memoryNews(held, [dearer, hours], now(dearer, hours)).text).toContain(dearer.line);
  // Out of the essential block for want of room, its words changed: the session still held the old ones.
  expect(memoryNews(held, [hours], now(dearer, hours)).text).toContain(dearer.line);
  // Out of the block, unchanged: still true, nothing to say.
  expect(memoryNews(held, [hours], now(price, hours)).text).toBe("");
  const forgotten = memoryNews(held, [hours], now(hours));
  expect(forgotten.text).toBe("# No longer in your memory\nDon't go by these any more:\n- Price: 10");
  expect(memoryNews(forgotten.held, [hours], now(hours)).text).toBe("");
});

test("in a conversation: one new memory goes alone, what the agent saved here itself is not told back", async () => {
  f = await setup();
  const { db, org, agent, general } = f;
  await cliAgent(f);
  const { brain, seen } = scriptedCli(() => [{ type: "done", text: "ok" }]);
  const handlers = createJobHandlers({
    ...f.jobDeps,
    brains: { claude_code: () => brain },
    machines: { status: async (id) => statusOf(id) },
  });
  const keep = async (content: string) => {
    const [row] = await db
      .insert(schema.contextItems)
      .values({
        orgId: org.id,
        kind: "fact",
        scopeType: "agent",
        scopeId: agent.id,
        agentId: agent.id,
        content,
        pinned: true,
        inclusion: "essential",
      })
      .returning();
    if (!row) throw new Error("not saved");
    return row;
  };
  const opens = await keep("The shop opens at nine.");
  const root = await post(f, "@dev hello");
  await drainOutbox(db, handlers);
  expect(`${seen[0]?.conversation}`).toContain("The shop opens at nine.");

  await keep("The shop closes at five.");
  await post(f, "@dev and today?", root.id);
  await drainOutbox(db, handlers);
  expect(seen[1]?.session?.resume).toBe(true);
  expect(seen[1]?.thisTurn).toContain("# New in your memory (essential)");
  expect(seen[1]?.thisTurn).toContain("The shop closes at five.");
  expect(seen[1]?.thisTurn).not.toContain("The shop opens at nine.");

  // Saved by the agent in this conversation's last run: its own call has the words.
  const [run] = await db.select().from(schema.agentRuns).where(eq(schema.agentRuns.threadRootId, root.id)).limit(1);
  const own = await keep("The shop is shut on Sundays.");
  await db.insert(schema.agentActions).values({
    orgId: org.id,
    runId: run?.id,
    agentId: agent.id,
    channelId: general.id,
    kind: "memory.saved",
    targetType: "memory",
    targetId: own.id,
    undoableUntil: new Date(),
  });
  await post(f, "@dev thanks", root.id);
  await drainOutbox(db, handlers);
  expect(seen[2]?.session?.resume).toBe(true);
  expect(seen[2]?.thisTurn).not.toContain("The shop");
  expect(seen[2]?.thisTurn).not.toContain("# Context update");

  await db.update(schema.contextItems).set({ status: "archived" }).where(eq(schema.contextItems.id, own.id));
  await post(f, "@dev so?", root.id);
  await drainOutbox(db, handlers);
  expect(seen[3]?.thisTurn).toContain("# No longer in your memory\nDon't go by these any more:\n- The shop is shut on");
  expect(seen[3]?.thisTurn).not.toContain("The shop opens at nine.");

  // One the conversation opened with stops being true, and then the CLI compacts: it reads the opening again and not
  // what it was told after, so the memory goes whole in the opening's place.
  await db.update(schema.contextItems).set({ status: "archived" }).where(eq(schema.contextItems.id, opens.id));
  await post(f, "@dev right?", root.id);
  await drainOutbox(db, handlers);
  expect(seen[4]?.thisTurn).toContain(
    "# No longer in your memory\nDon't go by these any more:\n- The shop opens at nine.",
  );
  for (const b of await db.select().from(schema.agentCliSessions))
    if (b.delivered)
      await db
        .update(schema.agentCliSessions)
        .set({ delivered: resendContext(b.delivered) })
        .where(eq(schema.agentCliSessions.id, b.id));
  await post(f, "@dev sure?", root.id);
  await drainOutbox(db, handlers);
  expect(seen[5]?.session?.resume).toBe(true);
  expect(seen[5]?.thisTurn).toContain("# Your memory (essential)");
  expect(seen[5]?.thisTurn).toContain("The shop closes at five.");
  expect(seen[5]?.thisTurn).not.toContain("The shop opens at nine.");
});

test("the channel and the thread that went on with its session share what the session was told", async () => {
  f = await setup();
  await cliAgent(f);
  const { brain, seen } = scriptedCli(() => [{ type: "done", text: "ok" }]);
  const handlers = createJobHandlers({
    ...f.jobDeps,
    brains: { claude_code: () => brain },
    machines: { status: async (id) => statusOf(id) },
  });
  const root = await post(f, "@dev hello");
  await drainOutbox(f.db, handlers);
  const instructions = "Always answer with a haiku.";
  await f.db.update(schema.agents).set({ instructions }).where(eq(schema.agents.id, f.agent.id));
  await post(f, "@dev and today?", root.id);
  await drainOutbox(f.db, handlers);
  expect(seen[1]?.session).toMatchObject({ id: seen[0]?.session?.id, resume: true });
  // Its own system text, which the provider holds, and the one change; not a new text over an old history.
  expect(seen[1]?.system).toBe(seen[0]?.system ?? "");
  expect(seen[1]?.thisTurn).toContain(instructions);
  expect(seen[1]?.thisTurn).toContain("Unchanged: who you work for");
  const bindings = await f.db.select().from(schema.agentCliSessions);
  expect(bindings).toHaveLength(2);
  expect(bindings[0]?.delivered).toEqual(bindings[1]?.delivered ?? null);
});
