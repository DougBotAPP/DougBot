import { afterEach, expect, test } from "bun:test";
import { countQueries, schema } from "@dougbot/db";
import { agentSkillList, createOrganization, listSkills, skillUsage } from "../src";
import { addMember, type Fixture, setup } from "./fixtures";

let f: Fixture;
afterEach(async () => await f?.close());

test("an assignment counts only in the common workspace of its agent, skill and link", async () => {
  f = await setup();
  const { db, owner, org } = f;
  const { organization: other } = await createOrganization(db, owner.id, { name: "Other", context: "Other team" });
  const agents = await db.select().from(schema.agents);
  const skills = await db
    .insert(schema.skills)
    .values(
      [org, other].map(({ id }) => ({
        orgId: id,
        name: "test",
        slug: "test",
        description: "desc",
        body: "body",
        source: "manual",
      })),
    )
    .returning();
  for (const workspace of [org, other]) {
    const links = agents.flatMap((agent) =>
      skills.map((skill) => ({ orgId: workspace.id, skillId: skill.id, agentId: agent.id })),
    );
    await db.insert(schema.agentSkills).values(links);
    for (const { id } of [org, other]) {
      const active = agents.filter((a) => a.orgId === id && workspace.id === id && !a.archivedAt);
      const skill = skills.find((s) => s.orgId === id);
      if (!skill) throw Error("missing skill");
      expect((await listSkills(db, owner.id, id)).find((s) => s.id === skill.id)?.agentsCount).toBe(active.length);
      expect(await skillUsage(db, owner.id, id)).toEqual(active.map((a) => ({ agentId: a.id, skillIds: [skill.id] })));
    }
    await db.delete(schema.agentSkills);
  }
});

test("one projection matches all per-agent lists over live, archived, deleted, private and disabled combinations", async () => {
  f = await setup();
  const {
    db,
    owner,
    org: { id: orgId },
  } = f;
  const member = await addMember(db, orgId, "member", "guest");
  const [template] = await db.select().from(schema.agents);
  if (!template) throw Error("missing fixture");
  const before = await countQueries(() => skillUsage(db, owner.id, orgId));
  expect(before.result).toEqual([]);
  const agents = await db
    .insert(schema.agents)
    .values(
      Array.from({ length: 8 }, (_, i) => ({
        ...template,
        id: crypto.randomUUID(),
        handle: `clone-${i}`,
        archivedAt: i >= 4 ? new Date() : null,
      })),
    )
    .returning();
  const skills = await db
    .insert(schema.skills)
    .values(
      Array.from({ length: 24 }, (_, i) => ({
        orgId,
        name: `s-${i}`,
        slug: `s-${i}`,
        description: "desc",
        body: "body",
        source: "manual",
        ownerUserId: [null, owner.id, member.id][i % 3] ?? null,
        deletedAt: i >= 12 ? new Date() : null,
      })),
    )
    .returning();
  await db
    .insert(schema.agentSkills)
    .values(
      agents.flatMap(({ id: agentId }, i) =>
        skills.map(({ id: skillId }, j) => ({ orgId, agentId, skillId, enabled: (i + j) % 4 < 2 })),
      ),
    );
  const { result, queries } = await countQueries(() => skillUsage(db, owner.id, orgId));
  expect(queries).toBe(before.queries);
  const expected = [];
  for (const a of agents)
    if (!a.archivedAt) {
      const rows = await agentSkillList(db, owner.id, orgId, a.id);
      const skillIds = rows
        .filter((s) => s.enabled && (!s.ownerUserId || s.ownerUserId === owner.id))
        .map((s) => s.id)
        .sort();
      if (skillIds.length) expected.push({ agentId: a.id, skillIds });
    }
  expect(result).toHaveLength(expected.length);
  for (const row of expected) expect(result).toContainEqual(row);
});
