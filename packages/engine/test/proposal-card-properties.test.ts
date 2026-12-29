import { afterEach, expect, test } from "bun:test";
import { countQueries, eq, schema } from "@dougbot/db";
import { createFakeJudge, decideProposal, proposeChange } from "../src";
import { agentsLike } from "../src/agent-proposals";
import { addMember, setupEach } from "./fixtures";

const setup = setupEach(afterEach);
const { agents, contextItems } = schema;

test("repeating a card reads pending changes once regardless of agent or target count and respects each base", async () => {
  const { db, org, agent, owner } = await setup();
  const team = await db
    .insert(agents)
    .values(
      Array.from({ length: 25 }, (_, i) => ({
        orgId: org.id,
        handle: `writer${i}`,
        name: `Writer ${i}`,
        model: "test",
        instructions: "Today",
        role: "Writer",
      })),
    )
    .returning();
  const propose = (ids: string[]) =>
    proposeChange(
      { db, judge: createFakeJudge() },
      {
        orgId: org.id,
        agentId: agent.id,
        agentIds: ids,
        target: "agent_instructions",
        requesterId: owner.id,
        rationale: "",
        change: "Include the date.",
        roles: ids.map((agentId) => ({ agentId, role: "Editor" })),
      },
    );
  const ids = team.map((a) => a.id);
  const first = await propose(ids);
  expect(first.proposals).toHaveLength(50);
  const baseline = await countQueries(() => propose([ids[0] ?? ""]));
  for (const size of [1, 2, 7, 25]) {
    const { result, queries } = await countQueries(() => propose(ids.slice(0, size).reverse()));
    expect(result.proposals).toHaveLength(0);
    expect(queries).toBe(baseline.queries);
  }
  const one = ids[1] ?? "",
    two = ids[2] ?? "";
  await db.update(agents).set({ role: "Publisher" }).where(eq(agents.id, one));
  await db.update(agents).set({ instructions: "New base" }).where(eq(agents.id, two));
  const changed = await propose(ids);
  expect(changed.proposals.map((p) => [p.agentId, p.target])).toEqual([
    [one, "agent_role"],
    [two, "agent_instructions"],
  ]);
  expect((await propose(ids)).proposals).toHaveLength(0);
}, 30000);

test("e68b06329a: skipped swaps and persisted reasons stop on whole characters at both cutoffs", async () => {
  const { db, org, agent, owner } = await setup();
  for (const emoji of ["🫐", "🌏", "𝔸"]) {
    const base = {
      orgId: org.id,
      agentId: agent.id,
      requesterId: owner.id,
      target: "agent_instructions" as const,
      change: `Append ${emoji}`,
      rationale: `${"x".repeat(999)}${emoji}!`,
    };
    const deps = { db, judge: createFakeJudge() };
    await db
      .update(agents)
      .set({ instructions: `${"x".repeat(1999)}${emoji}!` })
      .where(eq(agents.id, agent.id));
    const skipped = await proposeChange(deps, { ...base, replaces: "never present" });
    expect(skipped.skipped[0]).toEndWith(`${"x".repeat(1999)}"""`);
    const { proposals } = await proposeChange(deps, base);
    expect(proposals[0]?.rationale).toBe("x".repeat(999));
  }
});

test("e05e799fbe: rejecting a multi-agent proposal records one complete lesson even at the subject and content boundaries", async () => {
  const { db, org, agent, owner } = await setup();
  const [peer] = await db
    .insert(agents)
    .values({ orgId: org.id, handle: "peer", name: "Peer", model: "test", instructions: "Peer" })
    .returning();
  if (!peer) throw new Error("no peer");
  for (const n of [97, 397]) {
    const change = `${"a".repeat(n)}🍊!`;
    const { proposals } = await proposeChange(
      { db, judge: createFakeJudge() },
      {
        orgId: org.id,
        agentId: agent.id,
        agentIds: [agent.id, peer.id],
        requesterId: owner.id,
        target: "agent_instructions",
        change,
        rationale: "",
      },
    );
    expect(proposals).toHaveLength(2);
    for (const p of proposals) await decideProposal(db, owner.id, org.id, p.id, "reject");
    const lessons = await db.select().from(contextItems).where(eq(contextItems.kind, "lesson"));
    const matching = lessons.filter((l) => l.content.endsWith(n === 397 ? "a".repeat(n) : change));
    expect(matching).toHaveLength(1);
    expect(matching[0]?.recurrence).toBe(2);
  }
});

test("29b3eb23a1: normalized empty keys cannot match, and the first matching name or role wins in draft order", async () => {
  const a = { name: "Áda", role: "Writer", handle: "ada" };
  const b = { name: "Ben", role: "Éditor", handle: "ben" };
  for (const punct of ["", "…", " ?!  ", " .!?… ", "\u0301"]) {
    for (const order of [
      [a, b],
      [b, a],
    ] as const) {
      const team = [{ name: punct, role: punct, handle: "empty" }, ...order];
      const db = { select: () => ({ from: () => ({ where: async () => team }) }) } as unknown as Parameters<
        typeof agentsLike
      >[0];
      const drafts = [
        { name: punct },
        { role: punct },
        { name: " BEN ", role: " WRITER..." },
        { name: "Ada", role: "editor!" },
        { name: "Ben" },
        { name: "Ben" },
      ];
      expect(await agentsLike(db, "org", drafts, null)).toEqual([
        { draft: "BEN", ...order[0] },
        { draft: "Ada", ...order[0] },
        { draft: "Ben", ...b },
        { draft: "Ben", ...b },
      ]);
    }
  }
});

test("ab24813682: only the requester of a pending archive or deletion can propose a replacement without a duplicate", async () => {
  const { db, org, owner, agent } = await setup();
  const other = await addMember(db, org.id, "member");
  const drafts = [{ name: agent.name }, { name: "another", role: "unique role" }];
  await db.update(agents).set({ role: "Unique role" }).where(eq(agents.id, agent.id));
  for (const field of ["archive", "delete"] as const) {
    const [proposal] = await db
      .insert(schema.contextProposals)
      .values({
        orgId: org.id,
        agentId: agent.id,
        target: "agent_settings",
        requestedByUserId: owner.id,
        settings: [{ field, from: false, to: true }],
        baseHash: "h",
        proposedText: "",
        diff: "",
        rationale: "test",
      })
      .returning();
    if (!proposal) throw Error("missing proposal");
    for (const status of ["pending", "rejected"] as const) {
      await db.update(schema.contextProposals).set({ status }).where(eq(schema.contextProposals.id, proposal.id));
      for (const personId of [owner.id, other.id, null]) {
        const rows = await agentsLike(db, org.id, drafts, personId);
        expect(rows.map((r) => r.handle)).toEqual(
          personId === owner.id && status === "pending" ? [] : [agent.handle, agent.handle],
        );
      }
    }
  }
});
