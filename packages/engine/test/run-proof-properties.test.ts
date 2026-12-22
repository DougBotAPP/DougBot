import { afterEach, expect, test } from "bun:test";
import { eq, schema, sql } from "@dougbot/db";
import { addRunStep, PROOF_MAX, type ProofMark, proofOf, runProof, STEP_RESULT_CHARS, stepResult } from "../src";
import { type Fixture, setup } from "./fixtures";

let f: Fixture | undefined;
afterEach(async () => {
  await f?.close();
  f = undefined;
});

async function start() {
  f = await setup();
  const { db, org, agent, general } = f;
  const [run] = await db
    .insert(schema.agentRuns)
    .values({
      orgId: org.id,
      agentId: agent.id,
      channelId: general.id,
      threadRootId: crypto.randomUUID(),
      triggerMessageId: crypto.randomUUID(),
      trigger: "mention",
      hop: 1,
    })
    .returning();
  if (!run) throw Error("missing run");
  return { db, run };
}

const delivered = (id: string, title: string) => ({ name: "create_artifact", data: { artifact: { id, title } } });

for (const limit of [STEP_RESULT_CHARS, 80]) {
  test(`687497144c 3bc6c40e09: a result label cut at ${limit} still round-trips through jsonb`, async () => {
    const { db } = await start();
    for (const ch of ["🍏", "𠮷", "𝕔", "🛠️"]) {
      for (let before = limit - 4; before <= limit + 1; before++) {
        const title = `${"a".repeat(before)}${ch} final`;
        const step = delivered(crypto.randomUUID(), title);
        const label = limit === STEP_RESULT_CHARS ? stepResult(step) : proofOf([step])[0]?.label;
        if (!label) throw Error("missing label");
        await db.execute(sql`select ${JSON.stringify({ label })}::jsonb`);
        expect(label.endsWith("…")).toBe(true);
        expect(label.length).toBeLessThanOrEqual(limit);
        expect(title.startsWith(label.slice(0, -1))).toBe(true);
        expect(label.length).toBeGreaterThanOrEqual(limit - 1);
      }
    }
  });
}

test("19d264d3df: absent, deleted or malformed file references never hide valid proof or roll back the message", async () => {
  const { db, run } = await start();
  const { orgId, channelId, agentId } = run;
  const [file] = await db
    .insert(schema.artifacts)
    .values({
      orgId,
      channelId,
      kind: "document",
      title: "Notas da reunião",
      createdByType: "agent",
      createdById: agentId,
      updatedByType: "agent",
      updatedById: agentId,
    })
    .returning();
  if (!file) throw Error("missing file");
  let mark: ProofMark | null = null;
  for (const id of [crypto.randomUUID(), "", "missing-id", "1", `${file.id}x`]) {
    for (let i = 0; i < PROOF_MAX + 1; i++)
      await addRunStep(db, run, "tool_result", delivered(crypto.randomUUID(), "Unavailable"));
    await addRunStep(db, run, "tool_result", delivered(id, "Unrecognized"));
    await addRunStep(db, run, "tool_result", delivered(file.id, file.title));
    await addRunStep(db, run, "tool_result", { name: "create_issue", data: { issue: { number: 24 } } });
    const result = await db.transaction(async (tx) => {
      const proof = await runProof(tx, run, mark);
      await tx.execute(sql`select 1`);
      return proof;
    });
    expect(result.items).toEqual([
      { kind: "file", label: file.title, ref: file.id },
      { kind: "task", label: "#24", ref: "24" },
    ]);
    mark = result.mark;
    expect((await runProof(db, run, mark)).items).toEqual([]);
  }
  await db.update(schema.artifacts).set({ deletedAt: new Date() }).where(eq(schema.artifacts.id, file.id));
  expect((await runProof(db, run)).items).toEqual([{ kind: "task", label: "#24", ref: "24" }]);
});

test("19d264d3df: a missing file id by itself cannot bypass the Drive visibility check", async () => {
  const { db, run } = await start();
  for (const id of ["", "invalid", crypto.randomUUID()]) {
    await addRunStep(db, run, "tool_result", delivered(id, "Unrecognized"));
    expect((await runProof(db, run)).items).toEqual([]);
  }
});
