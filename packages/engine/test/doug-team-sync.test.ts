import { afterEach, describe, expect, test } from "bun:test";
import { and, eq, isNull, schema } from "@dougbot/db";
import { dougAgent, dougSkills, syncHouseAgentSkills } from "../src";
import { type Fixture, setup } from "./fixtures";

let f: Fixture;
afterEach(async () => {
  const current = f;
  f = undefined as unknown as Fixture;
  await current?.close();
});

const sony = () =>
  dougAgent("sony") ??
  (() => {
    throw new Error("no sony template");
  })();

describe("syncHouseAgentSkills", () => {
  test("creates and links missing house skills on existing house-template agents, refreshes descriptions, and respects opt-outs and deletions", async () => {
    f = await setup();
    const allSonySlugs = sony().skills;
    expect(allSonySlugs.length).toBeGreaterThanOrEqual(22);

    const deletedSlug = allSonySlugs[0] as string;
    const optedOutSlug = allSonySlugs[1] as string;
    const staleDescSlug = allSonySlugs[2] as string;
    const customSlug = allSonySlugs[3] as string;

    await f.db
      .update(schema.agents)
      .set({ houseTemplate: "sony", instructions: "" })
      .where(eq(schema.agents.id, f.agent.id));

    // 1. Deleted house skill must never be recreated.
    await f.db.insert(schema.skills).values({
      orgId: f.org.id,
      slug: deletedSlug,
      name: deletedSlug,
      description: "Deleted earlier",
      body: "",
      houseSkill: deletedSlug,
      source: "manual",
      deletedAt: new Date(),
    });

    // 2. Explicitly opted-out house skill must remain enabled = false.
    const [optedOutSkill] = await f.db
      .insert(schema.skills)
      .values({
        orgId: f.org.id,
        slug: optedOutSlug,
        name: optedOutSlug,
        description: dougSkills().get(optedOutSlug)?.description ?? "",
        body: "",
        houseSkill: optedOutSlug,
        source: "manual",
      })
      .returning();
    await f.db.insert(schema.agentSkills).values({
      orgId: f.org.id,
      agentId: f.agent.id,
      skillId: optedOutSkill?.id as string,
      enabled: false,
    });

    // 3. Stale description on an existing house skill must be updated (and linked if unlinked).
    const [staleSkill] = await f.db
      .insert(schema.skills)
      .values({
        orgId: f.org.id,
        slug: staleDescSlug,
        name: staleDescSlug,
        description: "Old stale description",
        body: "",
        houseSkill: staleDescSlug,
        source: "manual",
      })
      .returning();

    // 4. Custom non-house team skill with same slug (houseSkill = null) must remain untouched.
    await f.db.insert(schema.skills).values({
      orgId: f.org.id,
      slug: customSlug,
      name: customSlug,
      description: "Workspace custom instructions",
      body: "Custom body stays intact",
      houseSkill: null,
      source: "upload",
    });

    const expectedCreated = allSonySlugs.length - 4;
    const expectedLinked = allSonySlugs.length - 3;

    const first = await syncHouseAgentSkills(f.db);
    expect(first).toEqual({
      created: expectedCreated,
      linked: expectedLinked,
      descriptions: 1,
    });

    // Deleted row stays deleted.
    const [deletedRow] = await f.db
      .select()
      .from(schema.skills)
      .where(
        and(eq(schema.skills.orgId, f.org.id), eq(schema.skills.slug, deletedSlug), isNull(schema.skills.ownerUserId)),
      );
    expect(deletedRow?.deletedAt).not.toBeNull();

    // Opted-out row stays disabled.
    const [optOutLink] = await f.db
      .select()
      .from(schema.agentSkills)
      .where(
        and(eq(schema.agentSkills.agentId, f.agent.id), eq(schema.agentSkills.skillId, optedOutSkill?.id as string)),
      );
    expect(optOutLink?.enabled).toBe(false);

    // Stale description refreshed & linked.
    const [refreshedRow] = await f.db
      .select()
      .from(schema.skills)
      .where(eq(schema.skills.id, staleSkill?.id as string));
    expect(refreshedRow?.description).toBe(dougSkills().get(staleDescSlug)?.description ?? "");
    const [refreshedLink] = await f.db
      .select()
      .from(schema.agentSkills)
      .where(and(eq(schema.agentSkills.agentId, f.agent.id), eq(schema.agentSkills.skillId, staleSkill?.id as string)));
    expect(refreshedLink?.enabled).toBe(true);

    // Custom skill left completely untouched.
    const [customRow] = await f.db
      .select()
      .from(schema.skills)
      .where(
        and(eq(schema.skills.orgId, f.org.id), eq(schema.skills.slug, customSlug), isNull(schema.skills.ownerUserId)),
      );
    expect(customRow?.houseSkill).toBeNull();
    expect(customRow?.body).toBe("Custom body stays intact");
    expect(customRow?.description).toBe("Workspace custom instructions");

    // Enabled house skills on agent equals total minus deleted/custom/opted-out.
    const linkedHouse = await f.db
      .select({ slug: schema.skills.slug })
      .from(schema.agentSkills)
      .innerJoin(schema.skills, eq(schema.skills.id, schema.agentSkills.skillId))
      .where(
        and(
          eq(schema.agentSkills.agentId, f.agent.id),
          eq(schema.agentSkills.enabled, true),
          isNull(schema.skills.deletedAt),
        ),
      );
    expect(linkedHouse).toHaveLength(allSonySlugs.length - 3);

    // Idempotent on second call.
    const second = await syncHouseAgentSkills(f.db);
    expect(second).toEqual({ created: 0, linked: 0, descriptions: 0 });
  });

  test("provisions all 22 SONY house skills onto an existing house_template agent with none yet", async () => {
    f = await setup();
    await f.db
      .update(schema.agents)
      .set({ houseTemplate: "sony", instructions: "" })
      .where(eq(schema.agents.id, f.agent.id));
    const expected = sony().skills.length;
    expect(expected).toBe(22);

    const res = await syncHouseAgentSkills(f.db);
    expect(res).toEqual({ created: expected, linked: expected, descriptions: 0 });

    const rows = await f.db
      .select({ slug: schema.skills.slug, houseSkill: schema.skills.houseSkill })
      .from(schema.agentSkills)
      .innerJoin(schema.skills, eq(schema.skills.id, schema.agentSkills.skillId))
      .where(
        and(
          eq(schema.agentSkills.agentId, f.agent.id),
          eq(schema.agentSkills.enabled, true),
          isNull(schema.skills.deletedAt),
        ),
      );
    expect(rows).toHaveLength(expected);
    expect(rows.every((r) => r.houseSkill === r.slug)).toBe(true);
  });
});
