import { afterEach, expect, test } from "bun:test";
import { countQueries, eq, schema, sql } from "@dougbot/db";
import { keptToolGroups, openPersonAgentDm, postPersonMessage, type ToolDefinition } from "../src";
import { previousThreadRun } from "../src/thread-previous-run";
import { type Fixture, setup } from "./fixtures";

let f: Fixture;
afterEach(() => f?.close());

const runs = schema.agentRuns;
function at<T>(rows: readonly T[], i: number): T {
  const row = rows[i];
  if (row === undefined) throw Error(`missing entry ${i}`);
  return row;
}

async function timeline(n: number) {
  f = await setup();
  const { db, org, owner, agent } = f;
  const dm = await openPersonAgentDm(db, org.id, owner.id, agent.id);
  const items = [];
  for (let i = 0; i < n; i++) {
    const m = await postPersonMessage(f, owner.id, org.id, dm.id, { body: `Passo ${i}` });
    const [row] = await db.update(runs).set({ status: "done" }).where(eq(runs.triggerMessageId, m.id)).returning();
    if (!row) throw Error("missing DM run");
    items.push(row);
  }
  return items.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}
type Run = typeof runs.$inferSelect;
async function place(row: Run, us: number, prefix: string, answer = false) {
  const [saved] = await f.db
    .update(runs)
    .set({
      createdAt: sql`timestamptz '2026-03-01 01:02:03+00' + ${us} * interval '1 microsecond'`,
      transcript: { prefix, autoModel: { tier: "medium", source: answer ? "answer" : "judge", apiModel: prefix } },
    })
    .where(eq(runs.id, row.id))
    .returning();
  if (!saved) throw Error("missing placed run");
  return saved;
}
async function calls(row: Run, names: string[]) {
  await f.db.insert(schema.agentRunSteps).values(
    names.map((name, i) => ({
      orgId: row.orgId,
      runId: row.id,
      seq: i + 1,
      kind: "tool_call" as const,
      data: { name },
    })),
  );
}
function tool(name: string, scope: string): ToolDefinition {
  return {
    name,
    description: name,
    inputSchema: { type: "object" },
    scope,
    execute: async () => {
      throw Error("listing only");
    },
  };
}

test("99fc393f32 343b666af7: the preceding model and prefix follow the stored instant, breaking exact ties by id", async () => {
  const rows = await timeline(4);
  const tools = [tool("list_issues", "issues:read"), tool("list_files", "drive:read"), tool("run_code", "sandbox:run")];
  for (const [i, t] of tools.entries()) await calls(at(rows, i), [t.name]);
  for (const times of [
    [1, 2, 3, 4],
    [998, 500, 499, 999],
    [0, 0, 0, 0],
    [1000, 1000, 999, 1001],
    [999, 999, 998, 998],
  ]) {
    const placed = [];
    for (const [i, row] of rows.entries()) {
      const us = at(times, i);
      placed.push({ us, i, row: await place(row, us, String(i)) });
    }
    placed.sort((a, b) => a.us - b.us || a.i - b.i);
    for (const [j, { row }] of placed.entries()) {
      const prior = placed[j - 1];
      const prev = await previousThreadRun(f.db, row);
      expect(prev?.id ?? null, times.join(",")).toBe(prior?.row.id ?? null);
      if (prior) {
        expect(prev?.prefix).toEqual(String(prior.i));
        expect(prev?.pick?.apiModel).toEqual(String(prior.i));
      }
      const group = prior ? ["issues", "drive", "sandbox"][prior.i] : null;
      expect(await keptToolGroups(f.db, row, tools)).toEqual(group ? [group] : []);
    }
  }
});

test("d91065a559: keeping previously used groups has no silent 200-name cutoff and respects current grants", async () => {
  const [one, two] = await timeline(2);
  if (!one || !two) throw Error("missing runs");
  await place(one, 0, "first");
  const latest = await place(two, 2000, "second");
  const catalog = Array.from({ length: 209 }, (_, i) => tool(`app_${i}`, `area${i}:read`));
  await calls(
    one,
    [...catalog, ...catalog.slice(0, 5), tool("remember", "memory:write")].map((t) => t.name),
  );
  for (const list of [catalog, catalog.slice().reverse(), catalog.filter((_, i) => i % 3 === 0), []]) {
    const visible = [...list, tool("remember", "memory:write"), tool("unused", "other:read")];
    const groups = await keptToolGroups(f.db, latest, visible);
    expect(groups).toEqual(list.map((t) => t.scope.split(":")[0] ?? ""));
  }
});

test("90fe64dc70 343b666af7: a quick answer keeps only its tools and prefix but reuses an older pick in one read", async () => {
  const rows = await timeline(7);
  const saved = [];
  for (const [i, row] of rows.entries()) saved.push(await place(row, 2000 * i, String(i), i > 0));
  await calls(at(saved, 0), ["run_code"]);
  const tools = [tool("run_code", "sandbox:run"), tool("list_issues", "issues:read")];
  for (const n of [1, 2, 5, 6]) {
    if (n > 1) await calls(at(saved, n - 1), ["list_issues"]);
    const row = at(saved, n);
    const { queries, result } = await countQueries(async () => {
      const p = previousThreadRun(f.db, row);
      return { groups: await keptToolGroups(f.db, row, tools, p), previous: await p };
    });
    if (!result.previous) throw Error("missing previous run");
    expect(result.previous.prefix).toEqual(String(n - 1));
    expect(result.previous.pick?.apiModel ?? null).toEqual(n <= 5 ? "0" : null);
    expect(result.groups).toEqual(n === 1 ? ["sandbox"] : ["issues"]);
    expect(queries).toBe(1);
    for (const model of [true, false])
      for (const tools of [true, false]) {
        const prior = await previousThreadRun(f.db, row, { model, tools });
        expect(prior).toEqual({
          ...result.previous,
          pick: model ? result.previous.pick : null,
          tools: tools ? [n === 1 ? "run_code" : "list_issues"] : [],
        });
      }
  }
});
