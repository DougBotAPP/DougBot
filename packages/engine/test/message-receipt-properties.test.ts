import { afterEach, expect, test } from "bun:test";
import { countQueries, eq, schema } from "@dougbot/db";
import { createAgent, insertMessage, type Message, receiptsFor, withReceipts } from "../src";
import type { Receipts } from "../src/messages";
import { setupEach } from "./fixtures";

const setup = setupEach(afterEach);

async function batch() {
  const f = await setup();
  const { db, org, owner, general, agent } = f;
  const second = await createAgent(
    db,
    owner.id,
    org.id,
    { name: "Ada", handle: "ada" },
    { model: "claude-sonnet-5-5" },
  );
  const base = { orgId: org.id, channelId: general.id };
  const post = (meta: Record<string, unknown>) =>
    insertMessage(db, { ...base, author: { type: "person", userId: owner.id }, body: "@dev próxima etapa", meta });
  async function start(message: Message, agentId: string) {
    const [run] = await db
      .insert(schema.agentRuns)
      .values({ ...base, agentId, triggerMessageId: message.id, threadRootId: message.id, trigger: "mention", hop: 1 })
      .returning();
    if (!run) throw Error("missing run");
    return run;
  }
  const trigger = await post({});
  const main = await start(trigger, agent.id);
  const also = await start(await post({}), second.id);
  const [question] = await db
    .insert(schema.agentQuestions)
    .values({
      ...base,
      agentId: agent.id,
      runId: main.id,
      toolUseId: "ask",
      text: "Qual etapa?",
      expiresAt: new Date(Date.now() + 60_000),
    })
    .returning();
  if (!question) throw Error("missing question");
  return { db, org, agent, second, post, start, main, also, question, trigger };
}

test("2fdfa2e805 f9b9ef2d24: message lists and individual receipts agree on the first run for each agent", async () => {
  const { db, org, agent, second, post, start, main, also, question } = await batch();
  const list: Message[] = [];
  const expected = new Map<string, string[]>();
  for (const own of [false, true])
    for (const answer of [false, true])
      for (const referenced of [false, true]) {
        for (const steered of [[], [main], [also, main, also], [main, also, main], [also]]) {
          const row = await post({
            steeredRunIds: steered.map((r) => r.id),
            ...(answer ? { answersQuestionId: question.id } : {}),
            ...(referenced ? { referencedAgentIds: [agent.id] } : {}),
          });
          const direct = own ? await start(row, agent.id) : null;
          list.push(row);
          const ids = new Map<string, string>();
          for (const r of [direct, ...steered, answer ? main : null])
            if (r && !ids.has(r.agentId)) ids.set(r.agentId, r.id);
          expected.set(row.id, [...ids.values()]);
        }
      }
  for (const rows of [list, [...list].reverse(), [...list.slice(15), ...list.slice(0, 15)]]) {
    const { result: map, queries } = await countQueries(() => receiptsFor(db, org.id, rows));
    expect(queries).toBe(1);
    const views = await withReceipts(db, org.id, rows);
    expect(views.map((v) => v.id)).toEqual(rows.map((m) => m.id));
    for (const view of views) {
      expect(view.receipts).toEqual(map.get(view.id));
      const receipt = view.receipts;
      if (!receipt) throw Error("missing receipt");
      expect(receipt.handled.map((r) => r.runId)).toEqual(expected.get(view.id) ?? []);
      expect(receipt.pickedBy).toEqual(receipt.handled.map((r) => r.agentId));
      expect(receipt.seenBy).toContain(agent.id);
      expect(receipt.seenBy.includes(second.id)).toBe(receipt.pickedBy.includes(second.id));
      expect(
        receipt.blocked.length + (receipt.referenced?.length ?? 0) + Number(receipt.pickedBy.includes(agent.id)),
      ).toBe(1);
    }
  }
});

test("2fdfa2e805: malformed steering metadata cannot lose the other receipts on a page", async () => {
  const { db, org, main, post, question } = await batch();
  const bad = await post({ steeredRunIds: ["", 23, "unknown", main.id], answersQuestionId: "unknown" });
  const good = await post({ answersQuestionId: question.id });
  const rows = [good, bad];
  const map = await receiptsFor(db, org.id, rows);
  const views = await withReceipts(db, org.id, rows);
  for (const { receipts, id } of views) {
    expect(receipts).toEqual(map.get(id));
    expect(receipts?.handled.map((r) => r.runId)).toEqual([main.id]);
  }
});

test("a7be71efb5 17cb948783: only a silent pass or cancellation before starting marks every related receipt unanswered", async () => {
  const { db, org, main, also, trigger, post, question } = await batch();
  const messages = [trigger, await post({ steeredRunIds: [main.id] }), await post({ answersQuestionId: question.id })];
  const step = (runId: string, silent: boolean) => ({
    orgId: org.id,
    runId,
    seq: 1,
    kind: "context" as const,
    data: { passed: { silent } },
  });
  const steps = schema.agentRunSteps;
  const runs = schema.agentRuns;
  // A pass on a neighbouring run must never be picked up by the subquery.
  await db.insert(steps).values([step(also.id, true), step(main.id, false)]);
  for (const silent of [false, true]) {
    await db
      .update(steps)
      .set({ data: { passed: { silent } } })
      .where(eq(steps.runId, main.id));
    for (const status of schema.agentRunStatusEnum.enumValues)
      for (const startedAt of [null, new Date()])
        for (const replyMessageId of [null, Bun.randomUUIDv7()]) {
          await db.update(runs).set({ status, startedAt, replyMessageId }).where(eq(runs.id, main.id));
          const passed = status === "canceled" ? !startedAt : status === "done" && silent && !replyMessageId;
          const map = await receiptsFor(db, org.id, messages);
          for (const view of await withReceipts(db, org.id, messages)) {
            const expected: Receipts["handled"] = [
              { agentId: main.agentId, runId: main.id, status, ...(passed ? { passed: true } : {}) },
            ];
            expect(map.get(view.id)?.handled).toEqual(expected);
            expect(view.receipts?.handled).toEqual(expected);
          }
        }
  }
});

test("f89ffbc08e 90a93093ff 7c78f20887: a new computer or usage wait supersedes the earlier provider outage", async () => {
  const { db, org, main, trigger, post, question } = await batch();
  const messages = [trigger, await post({ steeredRunIds: [main.id] }), await post({ answersQuestionId: question.id })];
  const quota = { until: new Date().toISOString() };
  for (const waitingMachineId of [null, Bun.randomUUIDv7()])
    for (const [code, detail] of [
      [null, { outage: true, quota }],
      ["plan_limit", { usage: "plan" }],
      ["budget", { usage: "budget" }],
      ["work_queue", { computer: "line" }],
      ["busy", {}],
    ] as const) {
      const transcript = { outage: { quota }, waitingForBrain: code ? { code } : null };
      const status = "waiting_input";
      await db
        .update(schema.agentRuns)
        .set({ status, waitingMachineId, transcript })
        .where(eq(schema.agentRuns.id, main.id));
      const expected: Partial<Receipts["handled"][number]> = waitingMachineId
        ? { computer: code === "busy" ? "queued" : "away" }
        : detail;
      const map = await receiptsFor(db, org.id, messages);
      for (const view of await withReceipts(db, org.id, messages)) {
        const handled: Receipts["handled"] = [{ agentId: main.agentId, runId: main.id, status, ...expected }];
        expect(map.get(view.id)?.handled).toEqual(handled);
        expect(view.receipts?.handled).toEqual(handled);
      }
    }
});

test("referenced, answering and blocked agents partition mentions despite repeated UUID spellings", async () => {
  const { db, org, main, second, post } = await batch();
  const normalized = main.agentId;
  const cases = [];
  for (const upper of [true, false])
    for (const picked of [true, false]) {
      const asWritten = upper ? normalized.toUpperCase() : normalized;
      const m = await post({
        referencedAgentIds: [asWritten, asWritten, normalized, "not a UUID"],
        steeredRunIds: picked ? [main.id] : [],
      });
      cases.push({ ...m, mentionedAgentIds: [normalized, second.id] });
    }
  const map = await receiptsFor(db, org.id, cases);
  for (const msg of cases) {
    const receipt = map.get(msg.id);
    const picked = msg.meta.steeredRunIds as string[];
    expect(receipt?.pickedBy).toEqual(picked.length ? [normalized] : []);
    expect(receipt?.referenced ?? []).toEqual(picked.length ? [] : [normalized]);
    expect(receipt?.blocked).toEqual([second.id]);
  }
});
