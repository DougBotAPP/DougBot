import { afterEach, expect, test } from "bun:test";
import { countQueries, eq, schema } from "@dougbot/db";
import {
  createOrganization,
  feedItemKey,
  importMarketplaceBot,
  importMarketplaceSkill,
  publishBotToMarketplace,
  publishSkillToMarketplace,
  runMarketplaceFeedItemSync,
  runMarketplaceListingSync,
  saveSkill,
  syncOrgMarketplaceInstalls,
} from "../src";
import { setupEach } from "./fixtures";

const setup = setupEach(afterEach);
const { agents, skills, marketplaceListings, marketplaceFeedRemote } = schema;
async function installs() {
  const { db, owner, org, agent, artifactDeps: deps } = await setup();
  const { organization: target } = await createOrganization(db, owner.id, { name: "Target" });
  const original = await saveSkill(deps, owner.id, org.id, {
    name: "first",
    description: "Description",
    body: "Body",
    metadata: {},
    source: "manual",
  });
  const bot = await publishBotToMarketplace(db, owner.id, org.id, { agentId: agent.id, visibility: "public" });
  const listing = await publishSkillToMarketplace(db, owner.id, org.id, { skillId: original.id, visibility: "public" });
  const { agent: copy } = await importMarketplaceBot(deps, owner.id, target.id, bot.itemId);
  const { skill } = await importMarketplaceSkill(deps, owner.id, target.id, listing.itemId);
  const [row] = await db.select().from(skills).where(eq(skills.id, skill.id));
  if (!row?.marketplaceSource || !copy.marketplaceSource) throw Error("Missing stamps");
  if (!row.marketplaceSource.listingId || !copy.marketplaceSource.listingId) throw Error("Missing listing IDs");
  return {
    db,
    owner,
    orgId: target.id,
    deps,
    copy,
    row,
    botStamp: { ...copy.marketplaceSource, listingId: copy.marketplaceSource.listingId },
    skillStamp: { ...row.marketplaceSource, listingId: row.marketplaceSource.listingId },
  };
}

test("org sync reads each release set once regardless of install count or UUID overlap", async () => {
  const { db, owner, orgId, deps, copy, row, botStamp, skillStamp } = await installs();
  const listings = await db.select().from(marketplaceListings);
  for (const l of listings)
    await db.insert(marketplaceFeedRemote).values({
      id: l.id,
      name: l.name,
      kind: l.kind,
      payload: l.payload,
      slug: "remote",
      version: 2,
      releaseHash: "remote",
      publishedAt: new Date(),
    });
  const sync = () => syncOrgMarketplaceInstalls(deps, owner.id, orgId);
  const base = await countQueries(sync);
  expect(base.result).toEqual({ agents: [], skills: [] });
  const remote = { source: "feed", listingId: null, autoUpdate: false } as const;
  for (const n of [1, 32, 64]) {
    const ids = Array.from({ length: n }, () => crypto.randomUUID());
    await db.insert(agents).values(
      ids.map((id) => ({
        ...copy,
        id,
        handle: `a${id}`,
        marketplaceSource: {
          ...botStamp,
          ...remote,
          itemKey: feedItemKey(botStamp.listingId),
          version: 2,
          releaseHash: "remote",
        },
      })),
    );
    await db.insert(skills).values(ids.map((id) => ({ ...row, id, slug: `s${id}`, marketplaceSource: skillStamp })));
    const next = await countQueries(sync);
    expect(next.result).toEqual(base.result);
    expect(next.queries).toBeLessThanOrEqual(base.queries);
  }
  await db
    .update(skills)
    .set({
      body: "local",
      marketplaceSource: { ...skillStamp, ...remote, itemKey: feedItemKey(skillStamp.listingId) },
    })
    .where(eq(skills.id, row.id));
  const changed = await sync();
  expect(changed.agents).toEqual([]);
  expect(changed.skills).toMatchObject([{ skillId: row.id, fromVersion: 1, toVersion: 2 }]);
  expect(Object.keys(changed.skills[0] ?? {}).sort()).toEqual([
    "fromVersion",
    "keptCustomParts",
    "origin",
    "skillId",
    "toVersion",
    "updated",
    "updatedParts",
  ]);
  expect((await db.select().from(skills).where(eq(skills.id, row.id)))[0]?.body).toBe("local");
  expect(await sync()).toEqual(base.result);
});

for (const kind of ["bot", "skill"] as const)
  test(`listing sync respects UUID equivalence, opt-out and version/hash pairs for ${kind}`, async () => {
    const { db, deps, copy, row, botStamp, skillStamp } = await installs();
    const id = (kind === "bot" ? botStamp : skillStamp).listingId;
    const jobs: string[] = [];
    const expected: string[] = [];
    for (const autoUpdate of [true, false, undefined])
      for (const version of [0, 1])
        for (const hashMatches of [true, false]) {
          const key = crypto.randomUUID();
          const stamp = kind === "bot" ? botStamp : skillStamp;
          const fields = { version, releaseHash: hashMatches ? stamp.releaseHash : "old", autoUpdate };
          if (kind === "bot")
            await db.insert(agents).values({
              ...copy,
              id: key,
              handle: `a${key}`,
              marketplaceSource: { ...botStamp, ...fields } as schema.AgentMarketplaceStamp,
            });
          else
            await db.insert(skills).values({
              ...row,
              id: key,
              slug: `s${key}`,
              marketplaceSource: { ...skillStamp, ...fields } as schema.SkillMarketplaceStamp,
            });
          jobs.push(key);
          if (autoUpdate !== false && (!hashMatches || version !== 1)) expected.push(key);
        }
    const response = await runMarketplaceListingSync(deps, id.toUpperCase());
    // A hash-only refresh with no changed parts advances the stamp but isn't counted as a content update.
    expect(response).toEqual({ syncedAgents: kind === "bot" ? 4 : 0, syncedSkills: kind === "skill" ? 4 : 0 });
    const rows = kind === "bot" ? await db.select().from(agents) : await db.select().from(skills);
    expect(
      rows
        .filter((r) => jobs.includes(r.id) && r.marketplaceSource?.lastSync)
        .map((r) => r.id)
        .sort(),
    ).toEqual(expected.sort());
    expect(await runMarketplaceListingSync(deps, id)).toEqual({ syncedAgents: 0, syncedSkills: 0 });
    expect(await runMarketplaceFeedItemSync(deps, id)).toEqual({ syncedAgents: 0, syncedSkills: 0 });
  });
