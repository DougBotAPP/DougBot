import { afterEach, expect, test } from "bun:test";
import { and, asc, countQueries, eq, schema } from "@dougbot/db";
import {
  catalogForLocale,
  deleteSkill,
  feedItemKey,
  importMarketplaceBot,
  importMarketplaceSkill,
  marketplaceOriginForAgents,
  marketplaceOriginForSkills,
  NotFoundError,
  resolveLatestBotForStamp,
  resolveLatestSkillForStamp,
} from "../src";
import { verifyAuditChain } from "../src/audit-chain";
import { setupEach } from "./fixtures";

const setup = setupEach(afterEach);
const key = "builtin-skill-resumo-executivo";

async function setupTargets(size: number) {
  const { db, org, owner, artifactDeps } = await setup();
  const send = (agentIds: string[]) => importMarketplaceSkill(artifactDeps, owner.id, org.id, key, { agentIds });
  const agents = await db
    .insert(schema.agents)
    .values(
      Array.from({ length: size }, (_, i) => ({
        orgId: org.id,
        name: "Agent",
        handle: `seller${i}`,
        model: "fixture",
        ownerUserId: owner.id,
      })),
    )
    .returning({ id: schema.agents.id });
  const ids = agents.map((a) => a.id);
  return { db, org, owner, send, ids };
}

test("50a38ac3c3: every ordered target set partitions once, preserving revisions and one audit per change", async () => {
  const { db, org, send, ids } = await setupTargets(200);
  const { skill } = await send([]);
  const assigned = schema.agentSkills,
    log = schema.auditLog;
  const history = () =>
    db
      .select({ id: log.targetId })
      .from(log)
      .where(and(eq(log.orgId, org.id), eq(log.action, "agent.skills_changed")))
      .orderBy(asc(log.seq));
  for (const size of [1, 3, 33, 100, 200]) {
    const set = ids.slice(0, size).reverse();
    await db.delete(assigned).where(eq(assigned.skillId, skill.id));
    const initial = set.filter((_, i) => i % 3 !== 2);
    const existing = new Set(initial.filter((_, i) => i % 2 === 0));
    await db.insert(assigned).values(
      initial.map((agentId) => ({
        orgId: org.id,
        skillId: skill.id,
        agentId,
        enabled: existing.has(agentId),
        installedRevision: 4,
      })),
    );
    const before = await history();
    const { result, queries } = await countQueries(() => send([...set, ...set.slice(0, 2)]));
    const changed = set.filter((id) => !existing.has(id));
    expect(result.assignedAgentIds).toEqual(changed);
    expect(result.alreadyAssignedAgentIds).toEqual(set.filter((id) => existing.has(id)));
    const rows = await db.select().from(assigned).where(eq(assigned.skillId, skill.id));
    expect(rows).toHaveLength(size);
    for (const row of rows)
      expect([row.enabled, row.installedRevision]).toEqual([true, initial.includes(row.agentId) ? 4 : null]);
    const again = await send(set);
    expect(again.assignedAgentIds).toEqual([]);
    expect(again.alreadyAssignedAgentIds).toEqual(set);
    expect((await history()).slice(before.length).map((x) => x.id)).toEqual(changed);
    expect(queries).toBeLessThanOrEqual(15);
  }
  expect((await verifyAuditChain(db, org.id)).ok).toBe(true);
});

test("restoring a skill revives only the selected agents, and a missing target leaves all assignments alone", async () => {
  const { db, org, owner, send, ids } = await setupTargets(3);
  for (let mask = 0; mask < 8; mask++) {
    const { skill } = await send(ids);
    await deleteSkill(db, owner.id, org.id, skill.id);
    const targets = ids.filter((_, i) => mask & (1 << i));
    const read = () =>
      db
        .select()
        .from(schema.agentSkills)
        .where(eq(schema.agentSkills.skillId, skill.id))
        .orderBy(asc(schema.agentSkills.agentId));
    const before = await read();
    await expect(send([...targets, crypto.randomUUID()])).rejects.toBeInstanceOf(NotFoundError);
    expect(await read()).toEqual(before);
    const result = await send(targets);
    expect(result.created).toBe(true);
    expect(result.assignedAgentIds).toEqual(targets);
    expect((await read()).filter((r) => r.enabled).map((r) => r.agentId)).toEqual([...targets].sort());
  }
});

test("both spellings of a feed UUID install under the catalog key and resolve in a mixed batch", async () => {
  const { db, org, owner, artifactDeps } = await setup();
  const rows = [];
  for (const upper of [false, true]) {
    const id = crypto.randomUUID();
    const slug = upper ? "upper-case" : "lower-case";
    const payload = { slug, body: "test", description: "A skill" };
    await db.insert(schema.marketplaceFeedRemote).values({
      id,
      slug,
      kind: "skill",
      name: "Sample",
      publishedAt: new Date(),
      version: 1,
      releaseHash: "fixture",
      payload,
    });
    const { skill } = await importMarketplaceSkill(
      artifactDeps,
      owner.id,
      org.id,
      feedItemKey(upper ? id.toUpperCase() : id),
    );
    const [row] = await db.select().from(schema.skills).where(eq(schema.skills.id, skill.id));
    if (!row?.marketplaceSource) throw Error("missing release");
    expect(row.marketplaceSource.itemKey).toBe(feedItemKey(id));
    const legacy = { ...row.marketplaceSource, itemKey: feedItemKey(id.toUpperCase()) };
    expect((await resolveLatestSkillForStamp(db, org.id, legacy))?.slug).toBe(slug);
    rows.push({ ...row, marketplaceSource: legacy });
  }
  const result = await marketplaceOriginForSkills(db, org.id, rows);
  for (const row of rows) expect(result.get(row.id)?.status).toBe("up_to_date");
});

test("overlapping sends report exactly one change per agent, including differently cased UUIDs", async () => {
  const { db, org, send, ids } = await setupTargets(32);
  const { skill } = await send([]);
  const sets = [ids.slice(0, 24), ids.slice(8).reverse()];
  const results = await Promise.all(sets.map((set) => send([...set, ...set.map((x) => x.toUpperCase())])));
  expect(results.flatMap((r) => r.assignedAgentIds).sort()).toEqual([...ids].sort());
  expect(results.flatMap((r) => r.alreadyAssignedAgentIds).sort()).toEqual(ids.slice(8, 24).sort());
  for (const [index, result] of results.entries()) {
    const [install] = await db
      .select()
      .from(schema.marketplaceInstalls)
      .where(eq(schema.marketplaceInstalls.id, result.installId));
    expect(install?.targetAgentIds).toEqual(sets[index]);
    expect(result.skill.id).toBe(skill.id);
  }
  expect((await verifyAuditChain(db, org.id)).ok).toBe(true);
});

test("curated release reads keep locale and bundled skills separate and return independent copies", async () => {
  const { db, org, owner, artifactDeps } = await setup();
  const { agent } = await importMarketplaceBot(artifactDeps, owner.id, org.id, "builtin-bot-maia");
  const { skill } = await importMarketplaceSkill(artifactDeps, owner.id, org.id, key);
  const [row] = await db.select().from(schema.skills).where(eq(schema.skills.id, skill.id));
  if (!agent.marketplaceSource || !row?.marketplaceSource) throw Error("missing release");
  const botStamp = agent.marketplaceSource,
    skillStamp = row.marketplaceSource;
  const { queries } = await countQueries(async () => {
    for (const locale of ["en", "pt"] as const) {
      const catalog = catalogForLocale(locale);
      for (const entry of catalog.bots) {
        const stamp = { ...botStamp, itemKey: entry.id, locale };
        const first = await resolveLatestBotForStamp(db, org.id, stamp);
        expect(first).toMatchObject({
          name: entry.name,
          instructions: entry.instructions,
          skills: entry.skills,
          knowledge: entry.knowledge,
        });
        first?.skills.pop();
        first?.knowledge.pop();
        expect(await resolveLatestBotForStamp(db, org.id, stamp)).toMatchObject({
          skills: entry.skills,
          knowledge: entry.knowledge,
        });
        for (const skill of entry.skills) {
          const read = await resolveLatestSkillForStamp(db, org.id, {
            ...skillStamp,
            itemKey: entry.id,
            sourceKind: "bot_bundle",
            bundledSlug: skill.slug,
            locale,
          });
          expect(read).toMatchObject({
            sourceName: entry.name,
            slug: skill.slug,
            body: skill.body,
            description: skill.description,
          });
        }
      }
      for (const skill of catalog.skills) {
        const read = await resolveLatestSkillForStamp(db, org.id, {
          ...skillStamp,
          itemKey: skill.id,
          sourceKind: "skill",
          locale,
        });
        expect(read).toMatchObject({
          sourceName: skill.name,
          slug: skill.slug,
          body: skill.body,
          description: skill.description,
        });
      }
    }
  });
  expect(queries).toBe(0);
});

test("local and feed releases sharing a UUID stay distinct within one read, even for bundled skills", async () => {
  const { db, org, owner, artifactDeps } = await setup();
  const { agent } = await importMarketplaceBot(artifactDeps, owner.id, org.id, "builtin-bot-maia");
  const { skill } = await importMarketplaceSkill(artifactDeps, owner.id, org.id, key);
  const [row] = await db.select().from(schema.skills).where(eq(schema.skills.id, skill.id));
  if (!agent.marketplaceSource || !row?.marketplaceSource) throw Error("missing release");
  const id = "abcdef00-abcd-4000-8000-000000000001";
  const bundled = { slug: row.slug, name: "Guide", description: "Help", body: "Read this" };
  const bot = {
    id,
    kind: "bot" as const,
    slug: "sample",
    payload: {
      handle: "sample",
      role: "Guide",
      instructions: "Help",
      appearance: null,
      knowledge: [],
      skills: [bundled],
    },
  };
  const local = schema.marketplaceListings;
  await db.insert(local).values({ ...bot, orgId: org.id, name: "Local", version: 2 });
  await db
    .insert(schema.marketplaceFeedRemote)
    .values({ ...bot, name: "Remote", version: 3, releaseHash: "feed", publishedAt: new Date() });
  const botStamp = agent.marketplaceSource,
    skillStamp = row.marketplaceSource;
  const knowledgeItemIds = [crypto.randomUUID()];
  for (const removed of [false, true]) {
    if (removed) await db.delete(local).where(eq(local.id, id));
    for (const uuid of [id, id.toUpperCase()]) {
      const stamps = [
        { source: "listing", itemKey: `listing-${uuid}`, listingId: uuid },
        { source: "feed", itemKey: feedItemKey(uuid), listingId: null },
        { source: "listing", itemKey: `listing-${uuid}`, listingId: null },
      ] as const;
      const bots = stamps.map((stamp) => ({
        ...agent,
        id: crypto.randomUUID(),
        marketplaceSource: { ...botStamp, ...stamp, knowledgeItemIds },
      }));
      const skills = stamps.map((stamp) => ({
        ...row,
        id: crypto.randomUUID(),
        marketplaceSource: { ...skillStamp, ...stamp, sourceKind: "bot_bundle" as const },
      }));
      const a = await countQueries(() => marketplaceOriginForAgents(db, org.id, [...bots, ...bots]));
      const b = await countQueries(() => marketplaceOriginForSkills(db, org.id, [...skills, ...skills]));
      expect([a.queries, b.queries]).toEqual([3, 1]);
      for (const views of [a.result, b.result]) {
        expect(views.size).toBe(stamps.length);
        for (const view of views.values()) {
          if (view.source === "feed") expect(view).toMatchObject({ sourceName: "Remote", latestVersion: 3 });
          else if (removed) expect(view.status).toBe("source_removed");
          else expect(view).toMatchObject({ sourceName: "Local", latestVersion: 2 });
        }
      }
    }
  }
});
