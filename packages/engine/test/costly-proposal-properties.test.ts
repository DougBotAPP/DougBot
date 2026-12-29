import { afterEach, expect, test } from "bun:test";
import { eq, schema, sql } from "@dougbot/db";
import { autonomySettings, COST_KINDS, type CostKind, costlyGate, decideCostlyProposal, proposalCardOf } from "../src";
import { gateRun } from "./autonomy-fixtures";
import { addMember, setupEach } from "./fixtures";
import { waitForWriter } from "./wait-for-writer";

const setup = setupEach(afterEach);
const { agents, agentRuns, autonomySignals, messages } = schema;
async function workspace() {
  const f = await setup();
  const { db, owner } = f;
  const at = await gateRun(f, "Review documents");
  const { orgId, agentId } = at;
  await db
    .update(agents)
    .set({ autonomyBrakes: { costly: "ask", maxPrsPerHour: 2 } })
    .where(eq(agents.id, agentId));
  const ask = (cost: CostKind, runId = at.runId, neverAsks = false) =>
    costlyGate(f, { ...at, runId }, { kind: "unattended", personId: null, reason: "agent" }, cost, "review", neverAsks);
  const cards = async () => (await db.select().from(messages)).filter((m) => proposalCardOf(m.meta));
  const settings = async () =>
    autonomySettings((await db.select().from(agents).where(eq(agents.id, agentId)))[0]?.autonomyBrakes);
  const decide = (id: string, d: "always" | "never" | "go" | "not_now", actor = owner.id) =>
    decideCostlyProposal(f, actor, orgId, id, d);
  async function propose(cost: CostKind) {
    expect((await ask(cost))?.code).toBe("autonomy.needs_go");
    const card = (await cards()).find((m) => proposalCardOf(m.meta)?.cost === cost);
    const id = proposalCardOf(card?.meta)?.signalId;
    if (!card || !id) throw Error("missing card");
    return { card, id };
  }
  return { db, orgId, agentId, at, ask, settings, decide, cards, propose };
}

test("a burst uses each hourly slot at most once", async () => {
  const { db, at, ask } = await workspace();
  const results = await Promise.all(Array.from({ length: 6 }, () => ask("pr", at.runId, true)));
  expect(results.filter((x) => x === null)).toHaveLength(2);
  expect(results.filter((x) => x?.code === "autonomy.pr_limit")).toHaveLength(4);
  expect(await db.select().from(autonomySignals).where(eq(autonomySignals.kind, "pr"))).toHaveLength(2);
});

test("one proposal per run and cost, including concurrent tool calls", async () => {
  const { ask, cards } = await workspace();
  for (const cost of COST_KINDS) {
    const results = await Promise.all(Array.from({ length: 4 }, () => ask(cost)));
    for (const result of results) expect(result?.code).toBe("autonomy.needs_go");
  }
  expect((await cards()).map((m) => proposalCardOf(m.meta)?.cost).sort()).toEqual([...COST_KINDS].sort());
});

test.each(COST_KINDS)(
  "8fb7f49e35 97b962d70b a one-time go follows the next run without changing settings (%s)",
  async (cost) => {
    const { db, orgId, at, settings, decide, propose, ask, cards } = await workspace();
    const member = await addMember(db, orgId, "member", "Rui");
    const { card, id } = await propose(cost);
    await db
      .update(messages)
      .set({ meta: sql`jsonb_set(${messages.meta},'{actionCard,forUserId}',${JSON.stringify(member.id)}::jsonb)` })
      .where(eq(messages.id, card.id));
    const before = await settings();
    for (const d of ["always", "never"] as const) await expect(decide(id, d, member.id)).rejects.toThrow();
    await db.update(agentRuns).set({ status: "done" }).where(eq(agentRuns.id, at.runId));
    expect(await decide(id, "go", member.id)).toEqual({ state: "go" });
    const next = (await db.select().from(agentRuns)).filter((r) => r.id !== at.runId);
    expect(next).toHaveLength(1);
    if (!next[0]) throw Error("missing continuation");
    expect(await ask(cost, next[0].id)).toBeNull();
    expect(await cards()).toHaveLength(1);
    expect(await settings()).toEqual(before);
  },
);

test.skipIf(!process.env.TEST_DATABASE_URL)(
  "independent remembered decisions survive competing settings writes",
  async () => {
    const { db, agentId, settings, decide, propose } = await workspace();
    const { id } = await propose("install");
    let pending: ReturnType<typeof decide> | undefined;
    await db.transaction(async (tx) => {
      await tx
        .update(agents)
        .set({ autonomyBrakes: { costly: "ask", go: ["long"], never: ["pr"], maxPrsPerHour: 4 } })
        .where(eq(agents.id, agentId));
      pending = decide(id, "always");
      await waitForWriter(tx);
    });
    expect(await pending).toEqual({ state: "always" });
    expect(await settings()).toMatchObject({ go: ["long", "install"], never: ["pr"], maxPrsPerHour: 4 });
  },
);

test.skipIf(!process.env.TEST_DATABASE_URL)(
  "the last hourly slot remains spent after a competing writer commits",
  async () => {
    const { db, orgId, agentId, at, ask } = await workspace();
    expect(await ask("pr", at.runId, true)).toBeNull();
    let pending: ReturnType<typeof ask> | undefined;
    await db.transaction(async (tx) => {
      await tx.select({ id: agents.id }).from(agents).where(eq(agents.id, agentId)).for("update");
      pending = ask("pr", at.runId, true);
      await waitForWriter(tx);
      await tx.insert(autonomySignals).values({ orgId, agentId, runId: at.runId, kind: "pr" });
    });
    expect((await pending)?.code).toBe("autonomy.pr_limit");
  },
);
