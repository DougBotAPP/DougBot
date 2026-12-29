import { afterEach, expect, test } from "bun:test";
import { countQueries, eq, schema } from "@dougbot/db";
import { createFakeJudge, decideProposal, listProposals, proposalsWaitingFor, proposeChange } from "../src";
import { sha256 } from "../src/crypto";
import { addMember, setupEach } from "./fixtures";

const setup = setupEach(afterEach);
const { agents, contextProposals } = schema;

test("ed4993f3fd 45813dbadd: visibility and authority follow the current agent, including after an editor loses access", async () => {
  const { db, agent, owner, org } = await setup();
  const member = await addMember(db, org.id, "member");
  const base = {
    orgId: org.id,
    agentId: agent.id,
    proposedText: "next",
    diff: "-old\n+next",
    baseHash: sha256(agent.instructions),
    askedAt: new Date(),
  };
  const rows = await db
    .insert(contextProposals)
    .values([
      { ...base, target: "agent_instructions", rationale: "text" },
      { ...base, target: "agent_role", rationale: "role", baseHash: sha256(agent.role) },
      ...[true, false].map((on) => ({
        ...base,
        target: "agent_access" as const,
        access: [{ on, id: "drive", label: "Drive" }],
        rationale: on ? "grant" : "remove",
      })),
      ...(["name", "skill", "look"] as const).map((field) => ({
        ...base,
        target: "agent_settings" as const,
        settings: [{ field, from: "a", to: "b" }],
        rationale: field,
      })),
      { ...base, target: "org_context", agentId: null, baseHash: sha256(org.context), rationale: "workspace" },
    ])
    .returning();
  const access = async (userId: string) => {
    const visible = await listProposals(db, userId, org.id);
    return [
      visible.length,
      visible
        .filter((p) => p.canDecide)
        .map((p) => p.rationale)
        .sort(),
    ];
  };
  for (const audienceMode of ["everyone", "owner", "people"] as const)
    for (const explicit of [true, false])
      for (const editor of [false, true])
        for (const own of [true, false]) {
          await db
            .update(agents)
            .set({
              audienceMode,
              audienceUserIds: explicit ? [member.id] : [],
              editorUserIds: editor ? [member.id] : [],
              ownerUserId: own ? member.id : owner.id,
            })
            .where(eq(agents.id, agent.id));
          const shown = own || editor || audienceMode === "everyone" || (audienceMode === "people" && explicit);
          expect(await access(member.id)).toEqual([
            shown ? 7 : 0,
            own ? ["look", "remove", "role", "skill", "text"] : editor ? ["role", "skill", "text"] : [],
          ]);
          expect(await access(owner.id)).toEqual([
            8,
            ["grant", "look", "name", "remove", "role", "skill", "text", "workspace"],
          ]);
        }
  // The final iteration grants the member editor rights. A list result must not persist to a later click.
  await db.update(agents).set({ editorUserIds: [] }).where(eq(agents.id, agent.id));
  for (const r of rows.filter((r) => ["role", "text", "skill"].includes(r.rationale)))
    await expect(decideProposal(db, member.id, org.id, r.id, "reject")).rejects.toThrow();
  expect(await access(member.id)).toEqual([0, []]);
});

test("49e3692855: a page counts only current pending rows, with fixed query cost for repeated and distinct targets", async () => {
  const { db, org, owner } = await setup();
  const team = await db
    .insert(agents)
    .values(
      Array.from({ length: 25 }, (_, i) => ({
        orgId: org.id,
        handle: `worker${i}`,
        name: `Worker${i}`,
        model: "test",
        instructions: `Today ${i}`,
        role: `Writer ${i}`,
        archivedAt: i % 5 === 0 ? new Date() : null,
      })),
    )
    .returning();
  const pending = new Set<string>();
  const variants = [
    "agent_role",
    "agent_role",
    "agent_access",
    "agent_settings",
    "agent_instructions",
    "agent_instructions",
    "agent_access",
    "agent_role",
  ] as const;
  const data = team.flatMap((a) =>
    variants.map((target, i) => {
      const outdated = i === 1 || i === 5;
      const id = crypto.randomUUID();
      if (i < 6 && !outdated && (!a.archivedAt || target === "agent_settings")) pending.add(id);
      return {
        id,
        orgId: org.id,
        target,
        agentId: a.id,
        baseHash: sha256(outdated ? "old" : target === "agent_role" ? a.role : a.instructions),
        diff: "",
        proposedText: "next",
        rationale: "",
        askedAt: new Date(),
        status: i === 6 ? ("rejected" as const) : i === 7 ? ("accepted" as const) : ("pending" as const),
      };
    }),
  );
  await db.insert(contextProposals).values(data);
  for (const n of [1, 8, 25, 100, 200]) {
    const ids = data.slice(0, n).map((p) => p.id);
    const { result, queries } = await countQueries(() => listProposals(db, owner.id, org.id, { ids }));
    expect(result).toHaveLength(n);
    expect(
      result
        .filter((p) => p.canDecide)
        .map((p) => p.id)
        .sort(),
    ).toEqual(ids.filter((id) => pending.has(id)).sort());
    const displayed = new Map(result.map((p) => [p.id, p.status]));
    for (const p of data.slice(0, n))
      expect(displayed.get(p.id)).toBe(p.status === "pending" && !pending.has(p.id) ? "stale" : p.status);
    expect(queries).toBeLessThanOrEqual(3);
  }
  expect(await proposalsWaitingFor(db, owner.id, org.id)).toBe(pending.size);
});

test("89651cd092 58e28fa84a: review gets each complete replaced line and the full new role, including multiword labels", async () => {
  const { db, org, owner, agent } = await setup();
  for (const [i, change] of ["plainly", "with notes", "em português", "🔎"].entries()) {
    const judge = createFakeJudge();
    const role = `Product support and client relations specialist ${i}`;
    const { proposals } = await proposeChange(
      { db, judge },
      {
        orgId: org.id,
        agentId: agent.id,
        requesterId: owner.id,
        target: "agent_instructions",
        change,
        replaces: "briefly",
        rationale: "",
        roles: [{ agentId: agent.id, role }],
      },
    );
    expect(proposals.find((p) => p.target === "agent_role")?.proposedText).toBe(role);
    expect(
      judge.calls.filter((c) => c.kind === "permission_change").map((c) => c.state.text_to_store_as_agent_memory),
    ).toEqual([`Answer ${change}.\n${role}\nRemoves: Answer briefly.`]);
  }
});

test("8392a53571: only managers decide scripts even when a card also changes prose in the same learned skill", async () => {
  const { db, owner, org, agent } = await setup();
  const member = await addMember(db, org.id, "member");
  await db
    .update(agents)
    .set({ editorUserIds: [member.id] })
    .where(eq(agents.id, agent.id));
  const skills = await db
    .insert(schema.skills)
    .values(
      ["agent", "person"].map((origin) => ({
        orgId: org.id,
        origin,
        slug: origin,
        name: origin,
        description: "test",
        source: "manual",
        body: "v1",
        ownerAgentId: origin === "agent" ? agent.id : null,
      })),
    )
    .returning();
  const rows = await db
    .insert(contextProposals)
    .values(
      skills.flatMap((s) =>
        [null, "guide.md", "scripts/test.py", "scripts/job.sh"].map((skillPath) => ({
          target: "skill" as const,
          orgId: org.id,
          agentId: agent.id,
          proposedText: "next",
          baseHash: sha256("v1"),
          diff: "",
          access: [{ on: true, id: s.id, label: s.name }],
          skillPath,
          rationale: s.origin,
        })),
      ),
    )
    .returning();
  for (const actor of [member, owner]) {
    const { result, queries } = await countQueries(() => listProposals(db, actor.id, org.id));
    expect(result).toHaveLength(rows.length);
    for (const p of result)
      expect(p.canDecide).toBe(
        actor === owner || (p.rationale === "agent" && (!p.skillPath || p.skillPath === "guide.md")),
      );
    expect(queries).toBeLessThanOrEqual(4);
  }
  for (const p of rows.filter((r) => r.skillPath?.startsWith("scripts/")))
    await expect(decideProposal(db, member.id, org.id, p.id, "reject")).rejects.toThrow();
});

test("unsent settings follow the first matching card, including a weekly card without a run, at a fixed query cost", async () => {
  const { db, org, agent, owner, general } = await setup();
  const member = await addMember(db, org.id, "member");
  const orgId = org.id;
  const [dm] = await db.insert(schema.channels).values({ orgId, name: "private-card", kind: "dm" }).returning();
  if (!dm) throw new Error("Missing DM");
  const createdAt = new Date();
  const rows = await db
    .insert(contextProposals)
    .values(
      Array.from({ length: 48 }, (_, i) => ({
        orgId,
        agentId: agent.id,
        proposedByAgentId: agent.id,
        requestedByUserId: member.id,
        createdAt,
        target: "agent_settings" as const,
        proposedText: "",
        diff: "",
        baseHash: "",
        rationale: String(i % 8),
        settings: [{ field: "name" as const, from: "a", to: "b" }],
      })),
    )
    .returning();
  const ids = (kind: number) => rows.filter((p) => p.rationale === String(kind)).map((p) => p.id);
  const post = (channelId: string, meta: Record<string, unknown>, ms = 0, run = true) => ({
    orgId,
    channelId,
    meta,
    authorAgentId: agent.id,
    authorType: "agent" as const,
    body: "card",
    agentRunId: run ? crypto.randomUUID() : null,
    createdAt: new Date(createdAt.getTime() + ms),
  });
  const action = (...kinds: number[]) => ({ actionCard: { proposalIds: kinds.flatMap(ids) } });
  await db
    .insert(schema.messages)
    .values([
      post(dm.id, action(1)),
      post(general.id, action(1, 2), 1, false),
      post(general.id, { memoryUpdates: [{ proposalIds: ids(3) }] }),
      post(general.id, { memoryUpdates: ids(4).map((proposalId) => ({ proposalId })) }),
      post(general.id, { memoryUpdates: [{ proposalIds: ids(5) }] }, 0, false),
      post(general.id, action(6), -60001),
      post(general.id, action(7), -60000),
    ]);
  const { result, queries } = await countQueries(() => listProposals(db, owner.id, orgId));
  expect(result.map((r) => r.id).sort()).toEqual([2, 3, 4, 7].flatMap(ids).sort());
  expect(result.every((r) => r.canDecide)).toBe(true);
  expect(queries).toBeLessThanOrEqual(5);
  expect(await listProposals(db, member.id, orgId)).toHaveLength(rows.length);
  for (const kind of [0, 1, 5, 6])
    await expect(decideProposal(db, owner.id, orgId, ids(kind)[0] ?? "", "reject")).rejects.toThrow();
});
