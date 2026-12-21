import { afterEach, beforeEach, expect, test } from "bun:test";
import { asc, countQueries, type Executor, eq, schema, sql } from "@dougbot/db";
import { addRunStep } from "../src/runs";
import { type Fixture, setup } from "./fixtures";

const { agentRuns, agentRunSteps } = schema;
let f: Fixture;
beforeEach(async () => {
  f = await setup();
});
afterEach(() => f.close());

// Bun loads the same code with independent module state. Both writers see the same database.
const replicaPath = "../src/runs.ts?replica=second";
const replica: typeof import("../src/runs") = await import(replicaPath);

async function trail(seqs: number[]) {
  const run = { id: crypto.randomUUID(), orgId: f.org.id };
  const triggerMessageId = crypto.randomUUID();
  await f.db.insert(agentRuns).values({
    ...run,
    agentId: f.agent.id,
    channelId: f.general.id,
    triggerMessageId,
    threadRootId: triggerMessageId,
    trigger: "mention",
    hop: 1,
  });
  // Only the persisted rows survive a restart, including any gaps left by earlier writers.
  const history = seqs.map((seq) => ({ seq, data: { content: `old-${seq}` } }));
  if (history.length) {
    await f.db
      .insert(agentRunSteps)
      .values(history.map((row) => ({ ...row, runId: run.id, orgId: run.orgId, kind: "tool_result" as const })));
  }
  const read = (db: Executor = f.db) =>
    db
      .select({ seq: agentRunSteps.seq, data: agentRunSteps.data })
      .from(agentRunSteps)
      .where(eq(agentRunSteps.runId, run.id))
      .orderBy(asc(agentRunSteps.seq));
  return { run, read, history, max: Math.max(0, ...seqs) };
}

// f9b9ef2d24. A transaction can finish writing steps and still roll back later.
for (const seqs of [[], [1], [2], [1, 4, 7]]) {
  test(`rollback consumes no step numbers after [${seqs}]`, async () => {
    const { run, read, history, max } = await trail(seqs);
    const abort = new Error("abort after writing");
    await expect(
      f.db.transaction(async (tx) => {
        for (let i = 0; i < 3; i++) await addRunStep(tx, run, "tool_result", { content: `discard-${i}` });
        expect(await read(tx)).toHaveLength(history.length + 3);
        throw abort;
      }),
    ).rejects.toBe(abort);
    expect(await read()).toEqual(history);
    const data = { content: "committed" };
    await addRunStep(f.db, run, "tool_result", data);
    expect(await read()).toEqual([...history, { seq: max + 1, data }]);
  });
}

test("two replicas always append after the last visible step, even with holes in the trail", async () => {
  for (const seqs of [[2], [1, 4], [3, 5, 8]]) {
    const { run, read, history, max } = await trail(seqs);
    for (const [i, append] of [addRunStep, replica.addRunStep, replica.addRunStep, addRunStep].entries()) {
      const data = { content: `new-${i}` };
      await append(f.db, run, "tool_result", data);
      history.push({ seq: max + i + 1, data });
      expect(await read()).toEqual(history);
    }
  }
});

// 771c2b06db. Callers racing for the same number must each leave exactly one result.
test("parallel writers preserve every result once, in consecutive slots above the previous maximum", async () => {
  for (const seqs of [[], [1, 2], [2, 5]]) {
    const { run, read, history, max } = await trail(seqs);
    const contents = Array.from({ length: 8 }, (_, i) => `result-${i}`);
    await Promise.all(
      contents.map((content, i) => {
        const append = i % 2 === 0 ? addRunStep : replica.addRunStep;
        return append(f.db, run, "tool_result", { content });
      }),
    );
    const rows = await read();
    expect(rows.slice(0, history.length)).toEqual(history);
    const added = rows.slice(history.length);
    expect(added.map((row) => row.seq)).toEqual(contents.map((_, i) => max + i + 1));
    expect(added.map((row) => row.data.content).sort()).toEqual(contents);
  }
});

test("f9b9ef2d24: each parallel tool group makes one statement per run and preserves call order", async () => {
  for (const n of [1, 2, 6, 12]) {
    const trails = await Promise.all([trail([]), trail([2, 8])]);
    const { queries } = await countQueries(() =>
      Promise.all(
        Array.from({ length: n }, (_, i) =>
          Promise.all(
            trails.map(({ run }) => addRunStep(f.db, run, i % 2 ? "tool_result" : "tool_call", { i, runId: run.id })),
          ),
        ),
      ),
    );
    expect(queries).toBe(trails.length);
    for (const { run, read, history, max } of trails) {
      expect(await read()).toEqual([
        ...history,
        ...Array.from({ length: n }, (_, i) => ({ seq: max + i + 1, data: { i, runId: run.id } })),
      ]);
    }
  }
});

test("an invalid tool result cannot prevent a sibling's valid step from committing", async () => {
  const { run, read } = await trail([]);
  const invalid: Record<string, unknown> = {};
  invalid.self = invalid;
  const results = await Promise.allSettled(
    [{ content: "a" }, invalid, { content: "b" }].map((data) => addRunStep(f.db, run, "tool_result", data)),
  );
  expect(results.map((result) => result.status)).toEqual(["fulfilled", "rejected", "fulfilled"]);
  expect(await read()).toEqual([
    { seq: 1, data: { content: "a" } },
    { seq: 2, data: { content: "b" } },
  ]);
});

test("f9b9ef2d24: grouped jsonb keeps nested data, emoji and literal escapes while removing invalid text", async () => {
  const { run, read } = await trail([2]);
  const values = ["one", "é", "🚀", "\\u0000", "İ", "a'b"];
  await Promise.all(
    values.map((value) =>
      addRunStep(f.db, run, "tool_result", { nested: [{ "k\0": `${value}\ud800\0` }, 0, true, null] }),
    ),
  );
  expect((await read()).slice(1)).toEqual(
    values.map((k, i) => ({ seq: i + 3, data: { nested: [{ k }, 0, true, null] } })),
  );
});

test("771c2b06db: a unique violation on the second row retries the whole group exactly once", async () => {
  const { run, read } = await trail([]);
  // The sequence advances even when PostgreSQL rolls back the insert.
  await f.db.execute(sql`create sequence step_attempts`);
  await f.db.execute(sql`create function race_step() returns trigger language plpgsql as $$
    begin
      if nextval('step_attempts') = 1 then
        new.seq := 1;
      end if;
      return new;
    end $$`);
  await f.db.execute(sql`create trigger race_step before insert on agent_run_steps
    for each row when (new.seq = 2) execute function race_step()`);
  const data = ["a", "b", "c"].map((content) => ({ content }));
  const { queries } = await countQueries(() => Promise.all(data.map((d) => addRunStep(f.db, run, "tool_result", d))));
  expect(queries).toBe(2);
  expect(await read()).toEqual(data.map((d, i) => ({ seq: i + 1, data: d })));
});

test("771c2b06db: unrelated unique violations are never retried as sequence collisions", async () => {
  const { run, read } = await trail([]);
  await f.db.execute(sql`create unique index same_content on agent_run_steps ((data->>'content'))`);
  const { queries } = await countQueries(async () => {
    const attempts = await Promise.allSettled(
      [1, 2].map(() => addRunStep(f.db, run, "tool_result", { content: "same" })),
    );
    expect(attempts.map((r) => r.status)).toEqual(["rejected", "rejected"]);
  });
  expect(queries).toBe(1);
  expect(await read()).toEqual([]);
});
