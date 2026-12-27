import { afterEach, describe, expect, test } from "bun:test";
import { and, eq, isNull, schema } from "@dougbot/db";
import { statementsDuring } from "@dougbot/db/testing";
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

  test("batches multi-org sync and performs 0 writes (3 read-only queries) on warm boot", async () => {
    f = await setup();
    const allSonySlugs = sony().skills;
    const staleSlug = allSonySlugs[0] as string;
    const deletedSlug = allSonySlugs[1] as string;
    const optedOutSlug = allSonySlugs[2] as string;

    // Create 4 extra active orgs plus 1 deleting org (which must be skipped).
    const activeOrgs: string[] = [f.org.id];
    await f.db
      .update(schema.agents)
      .set({ houseTemplate: "sony", instructions: "" })
      .where(eq(schema.agents.id, f.agent.id));
    for (let i = 0; i < 4; i++) {
      const [org] = await f.db
        .insert(schema.organizations)
        .values({ name: `Multi Org ${i}` })
        .returning();
      activeOrgs.push(org?.id as string);
      await f.db.insert(schema.agents).values({
        orgId: org?.id as string,
        name: `Bot ${i}`,
        handle: `bot-${i}`,
        model: "test",
        houseTemplate: "sony",
        instructions: "",
      });
    }
    const [deletingOrg] = await f.db
      .insert(schema.organizations)
      .values({ name: "Deleting Org", deletionDueAt: new Date(Date.now() + 86_400_000) })
      .returning();
    await f.db.insert(schema.agents).values({
      orgId: deletingOrg?.id as string,
      name: "Leaving Bot",
      handle: "leaving",
      model: "test",
      houseTemplate: "sony",
      instructions: "",
    });

    // Seed stale descriptions in 2 orgs, deleted skill in 1 org, and opted-out link in 1 org.
    for (const orgId of activeOrgs.slice(0, 2)) {
      await f.db.insert(schema.skills).values({
        orgId,
        slug: staleSlug,
        name: staleSlug,
        description: "Stale multi-org description",
        body: "",
        houseSkill: staleSlug,
        source: "manual",
      });
    }
    await f.db.insert(schema.skills).values({
      orgId: activeOrgs[2] as string,
      slug: deletedSlug,
      name: deletedSlug,
      description: "Deleted",
      body: "",
      houseSkill: deletedSlug,
      source: "manual",
      deletedAt: new Date(),
    });
    const [optSkill] = await f.db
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
      skillId: optSkill?.id as string,
      enabled: false,
    });

    // First sync across all 5 active orgs (deleting org skipped).
    const first = await syncHouseAgentSkills(f.db);
    expect(first).toEqual({
      created: activeOrgs.length * allSonySlugs.length - 4,
      linked: activeOrgs.length * allSonySlugs.length - 2,
      descriptions: 2,
    });

    // Deleting org received no skills.
    const deletingSkills = await f.db
      .select({ id: schema.skills.id })
      .from(schema.skills)
      .where(eq(schema.skills.orgId, deletingOrg?.id as string));
    expect(deletingSkills).toHaveLength(0);

    // Warm boot: 3 read-only SELECTs, 0 writes, { created: 0, linked: 0, descriptions: 0 }.
    let second: Awaited<ReturnType<typeof syncHouseAgentSkills>> | undefined;
    const warmStatements = await statementsDuring(async () => {
      second = await syncHouseAgentSkills(f.db);
    });
    expect(second).toEqual({ created: 0, linked: 0, descriptions: 0 });
    expect(warmStatements).toHaveLength(3);
    expect(warmStatements.filter((s) => /^\s*(?:insert|update|delete)\b/i.test(s))).toEqual([]);

    // Adding a second house agent to an already-synced org only inserts that agent's missing links.
    const [secondAgent] = await f.db
      .insert(schema.agents)
      .values({
        orgId: f.org.id,
        name: "Second Bot",
        handle: "second-bot",
        model: "test",
        houseTemplate: "sony",
        instructions: "",
      })
      .returning();
    let third: Awaited<ReturnType<typeof syncHouseAgentSkills>> | undefined;
    const deltaStatements = await statementsDuring(async () => {
      third = await syncHouseAgentSkills(f.db);
    });
    expect(third).toEqual({ created: 0, linked: allSonySlugs.length, descriptions: 0 });
    // 3 reads + 1 bulk INSERT into agent_skills (no redundant inserts for existing agents/skills).
    expect(deltaStatements).toHaveLength(4);

    // Verify original agent's opt-out stayed disabled while second agent got it enabled.
    const [firstOptOut] = await f.db
      .select({ enabled: schema.agentSkills.enabled })
      .from(schema.agentSkills)
      .where(and(eq(schema.agentSkills.agentId, f.agent.id), eq(schema.agentSkills.skillId, optSkill?.id as string)));
    const [secondEnabled] = await f.db
      .select({ enabled: schema.agentSkills.enabled })
      .from(schema.agentSkills)
      .where(
        and(
          eq(schema.agentSkills.agentId, secondAgent?.id as string),
          eq(schema.agentSkills.skillId, optSkill?.id as string),
        ),
      );
    expect(firstOptOut?.enabled).toBe(false);
    expect(secondEnabled?.enabled).toBe(true);
  });
});
