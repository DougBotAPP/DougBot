import { afterEach, expect, test } from "bun:test";
import { countQueries, eq, inArray, schema } from "@dougbot/db";
import {
  createOrganization,
  feedItemKey,
  getAgent,
  importMarketplaceBot,
  importMarketplaceSkill,
  importSharedMarketplaceItem,
  insertContextItem,
  marketplaceOriginForAgent,
  marketplaceOriginForAgents,
  marketplaceOriginForSkill,
  marketplaceOriginForSkills,
  publicMarketplaceItem,
  publishBotToMarketplace,
  publishMarketplaceListingVersion,
  publishSkillToMarketplace,
  refreshMarketplaceFeed,
  saveSkill,
  setAgentSkills,
  setFeedItemState,
  shareMarketplaceListing,
  submitListingToFeed,
  syncMarketplaceAgent,
  syncMarketplaceSkill,
  unshareMarketplaceListing,
  updateAgent,
  updateSkill,
} from "../src";
import { type Fixture, setup } from "./fixtures";

let fixture: Fixture | undefined;
afterEach(async () => {
  await fixture?.close();
  fixture = undefined;
});

async function workspace() {
  fixture = await setup();
  const { db, owner, org, agent, artifactDeps: deps } = fixture;
  const { organization: target } = await createOrganization(db, owner.id, { name: "Reader" });
  const makeSkill = (name: string) =>
    saveSkill(deps, owner.id, org.id, {
      name,
      description: `About ${name}`,
      body: `Use ${name}`,
      metadata: {},
      source: "manual",
    });
  return { db, owner, org, agent, deps, target, makeSkill };
}

test("0214890017: bots and skills agree on all combinations of untouched, converging and diverging edits", async () => {
  const { db, owner, org, agent, deps, target, makeSkill } = await workspace();
  const bot = await publishBotToMarketplace(db, owner.id, org.id, { agentId: agent.id, visibility: "public" });
  const first = await makeSkill("first");
  const listing = await publishSkillToMarketplace(db, owner.id, org.id, { skillId: first.id, visibility: "public" });
  const { agent: copy } = await importMarketplaceBot(deps, owner.id, target.id, bot.itemId);
  const { skill } = await importMarketplaceSkill(deps, owner.id, target.id, listing.itemId);
  const [row] = await db.select().from(schema.skills).where(eq(schema.skills.id, skill.id));
  if (!row?.marketplaceSource || !copy.marketplaceSource) throw new Error("Missing import stamps");

  // Older listings carry only the payload, so both release hashes must be reconstructed.
  await db
    .update(schema.marketplaceListings)
    .set({ releaseHash: "" })
    .where(inArray(schema.marketplaceListings.id, [bot.id, listing.id]));
  expect((await marketplaceOriginForAgent(db, target.id, copy))?.status).toBe("up_to_date");
  expect((await marketplaceOriginForSkill(db, target.id, row))?.status).toBe("up_to_date");

  const next = await makeSkill("second");
  await updateAgent(db, owner.id, org.id, agent.id, {
    name: next.name,
    role: next.description,
    instructions: next.body,
  });
  await publishMarketplaceListingVersion(db, owner.id, org.id, bot.id);
  await publishMarketplaceListingVersion(db, owner.id, org.id, listing.id, { skillId: next.id });

  const cases = [];
  const states = ["untouched", "converged", "diverged"] as const;
  const value = (state: (typeof states)[number], initial: string, released: string) =>
    state === "untouched" ? initial : state === "converged" ? released : "local";
  for (const name of states) {
    for (const description of states) {
      for (const instructions of states) {
        const id = crypto.randomUUID();
        const edits = Object.entries({ name, description, instructions });
        cases.push({
          bot: {
            ...copy,
            id,
            name: value(name, copy.name, next.name),
            role: value(description, copy.role, next.description),
            instructions: value(instructions, copy.instructions, next.body),
          },
          skill: {
            ...row,
            id,
            name: value(name, row.name, next.name),
            description: value(description, row.description, next.description),
            body: value(instructions, row.body, next.body),
          },
          diff: {
            status: "update_available",
            customizedParts: edits.filter(([, state]) => state !== "untouched").map(([part]) => part),
            pendingUpdateParts: edits.filter(([, state]) => state === "untouched").map(([part]) => part),
            conflictingParts: edits.filter(([, state]) => state === "diverged").map(([part]) => part),
          },
        });
      }
    }
  }
  const agents = cases.map((c) => c.bot);
  const skills = cases.map((c) => c.skill);
  const bots = await countQueries(() => marketplaceOriginForAgents(db, target.id, agents));
  const singles = await countQueries(() => marketplaceOriginForSkills(db, target.id, skills));
  expect([bots.queries, singles.queries]).toEqual([2, 1]);
  for (const { bot, skill, diff } of cases) {
    expect(bots.result.get(bot.id)).toMatchObject(diff);
    expect(singles.result.get(skill.id)).toMatchObject(diff);
  }

  const { origin } = await syncMarketplaceSkill(deps, owner.id, target.id, skill.id);
  expect(origin.lastSync).toEqual({
    at: origin.syncedAt,
    fromVersion: 1,
    toVersion: 2,
    updatedParts: ["description", "instructions"],
    keptCustomParts: ["name"],
  });
});

test("0214890017: knowledge updates respect opt-outs and user control, including an initially empty release", async () => {
  const { db, owner, org, agent, deps, target } = await workspace();
  const listing = await publishBotToMarketplace(db, owner.id, org.id, { agentId: agent.id, visibility: "public" });
  for (const seeded of [false, true]) {
    const install = async (includeKnowledge: boolean) =>
      (await importMarketplaceBot(deps, owner.id, target.id, listing.itemId, { includeKnowledge })).agent;
    const accepted = await install(true);
    const declined = await install(false);
    const protectedCopy = await install(true);
    const tracked = protectedCopy.marketplaceSource?.knowledgeItemIds[0];
    expect(Boolean(tracked)).toBe(seeded);
    if (tracked) {
      await db.update(schema.contextItems).set({ userControlled: true }).where(eq(schema.contextItems.id, tracked));
    }

    await db.transaction((tx) =>
      insertContextItem(tx, {
        orgId: org.id,
        scopeType: "agent",
        scopeId: agent.id,
        agentId: agent.id,
        kind: "lesson",
        title: "Shipping",
        content: seeded ? "Check delivery." : "Check stock.",
        createdByKind: "person",
        createdById: owner.id,
      }),
    );
    await publishMarketplaceListingVersion(db, owner.id, org.id, listing.id);
    const views = await marketplaceOriginForAgents(db, target.id, [accepted, declined, protectedCopy]);
    for (const copy of [accepted, declined, protectedCopy]) {
      const blocked = copy === declined || (copy === protectedCopy && seeded);
      expect(views.get(copy.id)).toMatchObject({
        status: "update_available",
        customizedParts: blocked && seeded ? ["knowledge"] : [],
        pendingUpdateParts: blocked ? [] : ["knowledge"],
        conflictingParts: blocked ? ["knowledge"] : [],
      });
    }
  }
});

test("1ddbb589e6 46e8d6908f: a listing's public link follows a private release until revoked, including bundled skills", async () => {
  const { db, owner, org, agent, deps, target, makeSkill } = await workspace();
  const source = await makeSkill("outline");
  await setAgentSkills(db, owner.id, org.id, agent.id, [{ skillId: source.id, enabled: true }]);
  const listing = await publishBotToMarketplace(db, owner.id, org.id, { agentId: agent.id, visibility: "public" });
  const link = await shareMarketplaceListing({ db }, owner.id, org.id, listing.id);
  const page = await publicMarketplaceItem(db, listing.itemId);
  expect(page?.shareId).toBe(link.shareId);
  if (!page?.shareId) throw new Error("Missing link");
  const added = await importSharedMarketplaceItem(deps, owner.id, target.id, page.shareId, { autoUpdate: false });
  if (added.kind !== "bot") throw new Error("Expected bot");
  const { agent: copy } = added.result;
  const [skill] = added.result.skills;
  if (!skill) throw new Error("Missing bundled skill");
  await updateSkill(deps, owner.id, org.id, source.id, { description: "New description", body: "New instructions" });
  await updateSkill(deps, owner.id, target.id, skill.id, { body: "Local instructions" });
  await publishMarketplaceListingVersion(db, owner.id, org.id, listing.id, {
    visibility: "org",
    name: "New edition",
    authorName: "Editor",
  });
  const [local] = await db.select().from(schema.skills).where(eq(schema.skills.id, skill.id));
  if (!local) throw new Error("Missing local skill");
  const origins = async () => [
    await marketplaceOriginForAgent(db, target.id, copy),
    await marketplaceOriginForSkill(db, target.id, local),
  ];
  const [bot, bundled] = await origins();
  for (const origin of [bot, bundled]) {
    expect(origin).toMatchObject({
      sourceName: "New edition",
      authorName: "Editor",
      visibility: "org",
      status: "update_available",
      latestVersion: 2,
    });
  }
  expect(bot).toMatchObject({
    customizedParts: ["skills"],
    pendingUpdateParts: ["name", "skills"],
    conflictingParts: ["skills"],
  });
  expect(bundled).toMatchObject({
    customizedParts: ["instructions"],
    pendingUpdateParts: ["description"],
    conflictingParts: ["instructions"],
  });
  await unshareMarketplaceListing({ db }, owner.id, org.id, listing.id);
  for (const [index, origin] of (await origins()).entries()) {
    expect(origin).toEqual({
      itemKey: listing.itemId,
      listingId: listing.id,
      source: "listing",
      sourceName: listing.name,
      authorName: listing.authorName,
      visibility: "public",
      installedVersion: 1,
      latestVersion: null,
      status: "source_removed",
      customizedParts: [index === 0 ? "skills" : "instructions"],
      pendingUpdateParts: [],
      conflictingParts: [],
      autoUpdate: false,
      lastSync: null,
      installedAt: expect.any(String),
      syncedAt: expect.any(String),
    });
  }
});

test("40362db6a6 0214890017: feed origins track version and content independently and retain sync history after withdrawal", async () => {
  const { db, owner, org, agent, deps, target, makeSkill } = await workspace();
  const original = await makeSkill("original");
  await setAgentSkills(db, owner.id, org.id, agent.id, [{ skillId: original.id, enabled: true }]);
  const listing = await publishBotToMarketplace(db, owner.id, org.id, { agentId: agent.id });
  const feed = { kind: "local", review: "auto" } as const;
  const send = async () => {
    const sent = await submitListingToFeed({ db }, feed, owner.id, org.id, listing.id);
    await refreshMarketplaceFeed(deps, feed, { force: true });
    if (!sent.itemId) throw new Error("Missing feed item");
    return sent.itemId;
  };
  const id = await send();
  const key = feedItemKey(id);
  const { agent: copy, skills } = await importMarketplaceBot(deps, owner.id, target.id, key, { autoUpdate: false });
  const [skill] = skills;
  if (!copy.marketplaceSource || !skill) throw new Error("Missing installed bot");
  const [bundled] = await db.select().from(schema.skills).where(eq(schema.skills.id, skill.id));
  if (!bundled) throw new Error("Missing feed skill");
  const skillOrigin = () => marketplaceOriginForSkill(db, target.id, bundled);
  expect(await skillOrigin()).toMatchObject({ itemKey: key, source: "feed", status: "up_to_date" });
  await setAgentSkills(db, owner.id, target.id, copy.id, [{ skillId: skill.id, enabled: false }]);
  const extra = await makeSkill("extra");
  await setAgentSkills(db, owner.id, org.id, agent.id, [{ skillId: extra.id, enabled: true }]);
  await publishMarketplaceListingVersion(db, owner.id, org.id, listing.id);
  await send();
  expect(await skillOrigin()).toMatchObject({ status: "update_available", latestVersion: 2, pendingUpdateParts: [] });
  const before = await marketplaceOriginForAgent(db, target.id, copy);
  expect(before).toMatchObject({
    source: "feed",
    status: "update_available",
    customizedParts: ["skills"],
    pendingUpdateParts: ["skills"],
  });
  const { origin } = await syncMarketplaceAgent(deps, owner.id, target.id, copy.id);
  expect(origin.lastSync).toMatchObject({ addedSkills: ["extra"], preservedDisabledSkills: ["original"] });
  const current = await getAgent(db, target.id, copy.id);
  if (!current?.marketplaceSource) throw new Error("Missing synced bot");
  const fresh = await marketplaceOriginForAgent(db, target.id, current);
  expect(fresh).toEqual(origin);
  for (const field of ["addedSkills", "preservedDisabledSkills", "updatedParts", "keptCustomParts"] as const) {
    expect(fresh?.lastSync?.[field]).not.toBe(current.marketplaceSource.lastSync?.[field]);
  }
  for (const change of [{ version: 1 }, { releaseHash: copy.marketplaceSource.releaseHash }]) {
    const stale = { ...current, marketplaceSource: { ...current.marketplaceSource, ...change } };
    expect(await marketplaceOriginForAgent(db, target.id, stale)).toMatchObject({
      status: "update_available",
      pendingUpdateParts: [],
      conflictingParts: [],
    });
  }
  await setFeedItemState(db, id, "withdrawn");
  await refreshMarketplaceFeed(deps, feed, { force: true });
  expect(await skillOrigin()).toMatchObject({ status: "source_removed", latestVersion: null });
  expect(await marketplaceOriginForAgent(db, target.id, current)).toEqual({
    ...origin,
    status: "source_removed",
    latestVersion: null,
  });
});
