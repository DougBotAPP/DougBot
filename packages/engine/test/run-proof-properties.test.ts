import { afterEach, expect, test } from "bun:test";
import { countQueries, eq, schema, sql } from "@dougbot/db";
import { addRunStep, PROOF_MAX, type ProofMark, proofOf, runProof, STEP_RESULT_CHARS, stepResult } from "../src";
import { turnCalls } from "../src/continuation";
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

async function saved({ db, run }: Awaited<ReturnType<typeof start>>) {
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
  return file;
}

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
  const file = await saved({ db, run });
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

test("4068153aa2 19d264d3df: a turn reads each result once, including failures and steps outside the last 40", async () => {
  const { db, run } = await start();
  const task = { name: "create_issue", data: { issue: { number: 55 } } };
  for (const n of [0, 1, 2, 41, 42]) {
    if (n) {
      const name = n === 1 ? task.name : "web_fetch";
      for (let i = 0; i < (n === 41 ? 39 : 1); i++) {
        const toolUseId = crypto.randomUUID();
        await addRunStep(db, run, "tool_call", {
          name,
          toolUseId,
          input: { url: "https://www.rfc-editor.org/rfc/rfc4861.txt" },
        });
        await addRunStep(
          db,
          run,
          "tool_result",
          n === 1 ? { ...task, toolUseId } : { name, toolUseId, isError: n === 2 },
        );
      }
    }
    const { queries, result } = await countQueries(async () => {
      const calls = await turnCalls(db, run);
      return { proof: await calls.proof(run.channelId), tried: calls.tried() };
    });
    expect(queries).toBe(2);
    expect(result.proof).toEqual(await runProof(db, run));
    expect(result.tried.length).toBe(Math.min(n, 40));
    expect(result.proof.items.length).toBe(n ? 1 : 0);
  }
  const other = await turnCalls(db, { ...run, orgId: crypto.randomUUID() });
  expect(other.tried()).toEqual([]);
  expect((await other.proof(run.channelId)).items).toEqual([]);
});

test("19d264d3df 3bc6c40e09: one turn freezes tool results but rechecks Drive visibility and team actions", async () => {
  const { db, run } = await start();
  const file = await saved({ db, run });
  await addRunStep(db, run, "tool_call", delivered(crypto.randomUUID(), "Not a result"));
  await addRunStep(db, run, "tool_result", delivered(file.id, file.title));
  const decision = await turnCalls(db, run);
  const full = await runProof(db, run);
  expect(full.items).toHaveLength(1);
  expect(await decision.proof(run.channelId)).toEqual(full);
  await addRunStep(db, run, "tool_result", { name: "create_issue", data: { issue: { number: 15 } } });
  expect(await decision.proof(run.channelId)).toEqual(full);
  const next = await turnCalls(db, run);
  await db.insert(schema.teamActions).values({
    orgId: run.orgId,
    runId: run.id,
    agentId: run.agentId,
    channelId: run.channelId,
    source: "tool",
    tool: "create_issue",
    targets: ["github:DougBotAPP/dougbot#15"],
  });
  for (const [changes, visible] of [
    [{ channelId: crypto.randomUUID() }, false],
    [{ channelId: null }, true],
    [{ inDrive: false }, false],
    [{ inDrive: true, channelId: run.channelId }, true],
    [{ deletedAt: new Date() }, false],
    [{ deletedAt: null }, true],
  ] as const) {
    await db.update(schema.artifacts).set(changes).where(eq(schema.artifacts.id, file.id));
    const { queries, result } = await countQueries(() => next.proof(run.channelId));
    expect(queries).toBe(2);
    expect(result).toEqual(await runProof(db, run));
    expect(result.items.map((x) => x.kind)).toEqual(visible ? ["file", "task", "link"] : ["task", "link"]);
    const original = await decision.proof(run.channelId);
    expect(original.mark.seq).toBe(full.mark.seq);
    expect(original.items.map((x) => x.kind)).toEqual(visible ? ["file", "link"] : ["link"]);
  }
});

test("3bc6c40e09: proof reads keep every kind of evidence across cursor boundaries, ignoring payload size", async () => {
  const { db, run } = await start();
  const file = await saved({ db, run });
  const bulk = "unrelated ".repeat(1200);
  const link = '{"html_url":"https://example.com/doc?draft=1"}';
  const data = [
    { name: "create_issue", data: { issue: { number: 0 }, bulk } },
    { name: "send_mail", external: false, content: link },
    { name: "mcp__agentes__create_doc", external: true, content: bulk + link },
    { name: "mail_read", external: true, content: link },
    { name: "browser_screenshot", data: { artifact: { id: file.id, title: "Screen" } } },
    { name: "open", data: { sessionsOpened: [{ agent: "A", task: "B" }] } },
    { name: "create_issue", isError: "true", data: { issue: { number: 15 } } },
    { name: "create_issue", isError: true, data: { issue: { number: 16 } } },
    { name: "create_issue", content: bulk, data: { other: bulk } },
  ];
  for (const step of data) await addRunStep(db, run, "tool_result", step);
  const all = await turnCalls(db, run);
  expect(await runProof(db, run)).toEqual(await all.proof(run.channelId));
  const steps = await db.select().from(schema.agentRunSteps).where(eq(schema.agentRunSteps.runId, run.id));
  const seqs = steps.map((s) => s.seq).sort((a, b) => a - b);
  for (const seq of [0, ...seqs]) {
    const proof = await runProof(db, run, { seq, action: null });
    const suffix = data.slice(seqs.filter((n) => n <= seq).length);
    expect(proof.mark.seq).toBe(seqs.at(-1) ?? 0);
    expect(proof.items).toEqual(proofOf(suffix.map((s) => ({ ...s, isError: s.isError === true }))));
  }
});

test("19d264d3df: Drive references identify the same visible file under any UUID casing", async () => {
  const { db, run } = await start();
  const file = await saved({ db, run });
  const variants = [
    file.id.toUpperCase(),
    file.id,
    file.id.replace(/[a-f]/g, (c, at) => (at % 2 ? c.toUpperCase() : c)),
  ];
  for (const id of variants) {
    await addRunStep(db, run, "tool_result", delivered(id, file.title));
    expect((await runProof(db, run)).items).toEqual([{ kind: "file", label: file.title, ref: file.id }]);
  }
  await db.update(schema.artifacts).set({ inDrive: false }).where(eq(schema.artifacts.id, file.id));
  expect((await runProof(db, run)).items).toEqual([]);
});
