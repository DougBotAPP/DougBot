import { afterEach, expect, test } from "bun:test";
import { asc, schema } from "@dougbot/db";
import { createJobHandlers, drainOutbox, enableCaches, shareListingReads } from "../src";
import { cliAgent, post, scriptedCli, statusOf } from "./cli-session-fixtures";
import { type Fixture, setup } from "./fixtures";

/**
 * The per-process caches and the reads one listing of tools shares (`tools/listing-memo.ts`) make a run's context
 * stage cheaper, never different: the same conversation builds the same prompt, tools and transcript, byte for byte,
 * with them on as with every read made apart.
 */

let f: Fixture | undefined;
afterEach(async () => {
  enableCaches(false);
  shareListingReads(true);
  await f?.close();
  f = undefined;
});

/** Ids, times and hashes differ from one database to the next; nothing else may. */
const same = (v: unknown) =>
  JSON.stringify(v, null, 1)
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "<id>")
    .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z/g, "<t>")
    .replace(/"[0-9a-f]{64}"/g, '"<hash>"')
    .replace(/"gapMs": \d+/g, '"gapMs": 0')
    .replace(/\d{1,2}:\d{2} for ana/g, "<hh:mm> for ana");

async function conversation(fast: boolean) {
  f = await setup({
    rightHand: true,
    contextTools: true,
    askUser: true,
    permissionTools: true,
    askAgent: true,
    react: true,
    sayNow: true,
    followUps: true,
    artifactTools: true,
    blockTools: true,
    chatTools: true,
    issueTools: true,
    calendarTools: true,
    skillTools: true,
    scheduleTools: true,
    wikiTools: true,
    machines: true,
    workTools: true,
    toolsOnDemand: true,
  });
  await cliAgent(f);
  enableCaches(fast);
  shareListingReads(fast);
  const { brain, seen } = scriptedCli(() => [
    { type: "usage", input: 40, output: 5, source: "plan", model: "claude-sonnet-5-5" },
    { type: "done", text: "ok" },
  ]);
  const handlers = createJobHandlers({
    ...f.jobDeps,
    brains: { claude_code: () => brain },
    machines: { status: async (id) => statusOf(id) },
  });
  const first = await post(f, "@dev oi, pode olhar o relatório de vendas?");
  await drainOutbox(f.db, handlers);
  for (let i = 0; i < 3; i++) {
    await post(f, `@dev mais uma coisa ${i}`, i % 2 ? first.id : undefined);
    await drainOutbox(f.db, handlers);
  }
  const runs = await f.db.select().from(schema.agentRuns).orderBy(asc(schema.agentRuns.createdAt));
  const out = same({
    turns: seen.map((t) => ({ system: t.system, thisTurn: t.thisTurn, tools: t.tools })),
    runs: runs.map((r) => {
      const t = (r.transcript ?? {}) as Record<string, unknown>;
      return { status: r.status, system: t.system, messages: t.messages, toolGroups: t.toolGroups };
    }),
  });
  enableCaches(false);
  await f.close();
  f = undefined;
  return { out, turns: seen.length };
}

test("a run's context comes out the same, byte for byte, with the caches and shared reads on as with them off", async () => {
  const apart = await conversation(false);
  const shared = await conversation(true);
  expect(apart.turns).toBe(4);
  expect(shared.out).toBe(apart.out);
});
