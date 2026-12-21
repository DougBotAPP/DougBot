import { afterEach, beforeEach, expect, test } from "bun:test";
import { asc, type Executor, eq, schema } from "@dougbot/db";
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
