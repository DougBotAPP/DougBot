import { afterEach, expect, test } from "bun:test";
import { schema } from "@dougbot/db";
import { createAgent, insertMessage, type Message, receiptsFor, withReceipts } from "../src";
import { type Fixture, setup } from "./fixtures";

let f: Fixture;
afterEach(async () => {
  await f?.close();
});

async function batch() {
  f = await setup();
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
  const main = await start(await post({}), agent.id);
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
  return { db, org, agent, second, post, start, main, also, question };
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
    const map = await receiptsFor(db, org.id, rows);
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
