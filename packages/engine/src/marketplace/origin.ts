import { and, type Database, eq, inArray, schema } from "@dougbot/db";
import { builtinBotEntry, builtinSkillEntry, type CatalogLocale, normalizeCatalogLocale } from "./catalog";
import { feedIdFromKey, feedItemKey } from "./feed-keys";
import { followedListing } from "./listing-reach";
import {
  botReleaseHash,
  botReleaseValues,
  CURATED_ITEM_VERSION,
  currentTrackedKnowledgeValue,
  locallyEdited,
  MARKETPLACE_SKILL_PARTS,
  partHash,
  publisherChanged,
  skillReleaseHash,
  skillReleaseValues,
} from "./parts";
import type { MarketplaceOriginView, MarketplaceSyncStatus } from "./types";

/**
 * Read-only Marketplace origin & diff resolver (docs/adr/doug-0114-marketplace-bots-skills.md).
 *
 * Kept decoupled from `../agents`, `../skills`, and `./service` so `agents.ts` / `skills.ts` / routes can enrich
 * views with zero circular imports. Never exposes internal `r`/`w` hashes on the wire.
 */

const { agentSkills, contextItems, marketplaceFeedRemote, marketplaceListings, skills } = schema;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type AgentRow = typeof schema.agents.$inferSelect;
type SkillRow = typeof schema.skills.$inferSelect;
type ListingRow = typeof schema.marketplaceListings.$inferSelect;
type ContextItemRow = typeof schema.contextItems.$inferSelect;
type FeedRow = typeof schema.marketplaceFeedRemote.$inferSelect;

interface ReleaseOrigin {
  itemKey: string;
  listingId: string | null;
  source: "builtin" | "listing" | "feed";
  sourceName: string;
  authorName: string;
  visibility: "curated" | "org" | "public";
  version: number;
}

export interface LatestBotRelease extends ReleaseOrigin {
  releaseHash: string;
  name: string;
  role: string;
  instructions: string;
  knowledge: schema.MarketplaceKnowledgeItem[];
  skills: schema.MarketplaceBundledSkill[];
}

export interface LatestSkillRelease extends ReleaseOrigin {
  releaseHash: string;
  slug: string;
  description: string;
  body: string;
  metadata?: Record<string, unknown>;
}

export function parseListingIdFromKey(itemKey: string): string | null {
  if (!itemKey.startsWith("listing-")) return null;
  const raw = itemKey.slice("listing-".length);
  return UUID_RE.test(raw) ? raw : null;
}

function isBotPayload(
  payload: schema.MarketplaceBotPayload | schema.MarketplaceSkillPayload,
): payload is schema.MarketplaceBotPayload {
  return "handle" in payload && "instructions" in payload;
}

function isSkillPayload(
  payload: schema.MarketplaceBotPayload | schema.MarketplaceSkillPayload,
): payload is schema.MarketplaceSkillPayload {
  return "slug" in payload && "body" in payload && !("handle" in payload);
}

function listingOrigin(row: ListingRow): ReleaseOrigin {
  return {
    itemKey: `listing-${row.id}`,
    listingId: row.id,
    source: "listing",
    sourceName: row.name,
    authorName: row.authorName,
    visibility: row.visibility,
    version: row.version,
  };
}

function feedOrigin(row: FeedRow): ReleaseOrigin {
  return {
    itemKey: feedItemKey(row.id),
    listingId: null,
    source: "feed",
    sourceName: row.name,
    authorName: row.authorName,
    visibility: "public",
    version: row.version,
  };
}

function builtinOrigin(item: { id: string; name: string; authorName: string }): ReleaseOrigin {
  return {
    itemKey: item.id,
    listingId: null,
    source: "builtin",
    sourceName: item.name,
    authorName: item.authorName,
    visibility: "curated",
    version: CURATED_ITEM_VERSION,
  };
}

function publishedBot(origin: ReleaseOrigin, row: ListingRow | FeedRow): LatestBotRelease | null {
  if (row.kind !== "bot" || !isBotPayload(row.payload)) return null;
  const { role, instructions, knowledge, skills } = row.payload;
  const bot = { name: row.name, role, instructions, knowledge, skills };
  const releaseHash = origin.source === "listing" && !row.releaseHash ? botReleaseHash(bot) : row.releaseHash;
  return { ...origin, releaseHash, ...bot };
}

function bundledSkill(
  origin: ReleaseOrigin,
  bundle: readonly schema.MarketplaceBundledSkill[],
  slug: string,
): LatestSkillRelease | null {
  const skill = bundle.find((s) => s.slug === slug);
  if (!skill) return null;
  const { description, body, metadata } = skill;
  return { ...origin, releaseHash: skillReleaseHash(skill), slug, description, body, metadata };
}

function publishedSkill(
  origin: ReleaseOrigin,
  row: ListingRow | FeedRow,
  bundledSlug?: string,
): LatestSkillRelease | null {
  if (row.kind === "bot" && isBotPayload(row.payload) && bundledSlug) {
    return bundledSkill(origin, row.payload.skills, bundledSlug);
  }
  if (row.kind !== "skill" || !isSkillPayload(row.payload)) return null;
  const { slug, description, body, metadata } = row.payload;
  const releaseHash = origin.source === "listing" && !row.releaseHash ? skillReleaseHash(row.payload) : row.releaseHash;
  return { ...origin, releaseHash, slug, description, body, metadata };
}

export function latestBotFromListing(listing: ListingRow): LatestBotRelease | null {
  return publishedBot(listingOrigin(listing), listing);
}

export function latestSkillFromListing(listing: ListingRow, bundledSlug?: string): LatestSkillRelease | null {
  return publishedSkill(listingOrigin(listing), listing, bundledSlug);
}

/** A feed item's release as this server last read it (docs/adr/doug-0151-marketplace-feed.md). */
export function latestBotFromFeed(row: FeedRow): LatestBotRelease | null {
  return publishedBot(feedOrigin(row), row);
}

export function latestSkillFromFeed(row: FeedRow, bundledSlug?: string): LatestSkillRelease | null {
  return publishedSkill(feedOrigin(row), row, bundledSlug);
}

async function feedRows(db: Database, itemKeys: readonly string[]): Promise<Map<string, FeedRow>> {
  const ids = [...new Set(itemKeys.map(feedIdFromKey).filter((id): id is string => Boolean(id)))];
  if (ids.length === 0) return new Map();
  const rows = await db.select().from(marketplaceFeedRemote).where(inArray(marketplaceFeedRemote.id, ids));
  return new Map(rows.map((r) => [feedItemKey(r.id), r]));
}

const BUILTIN_BOT_RELEASE_CACHE = new Map<CatalogLocale, Map<string, LatestBotRelease | null>>();
const BUILTIN_SKILL_RELEASE_CACHE = new Map<CatalogLocale, Map<string, LatestSkillRelease | null>>();

function localeReleaseCache<V>(outer: Map<CatalogLocale, Map<string, V>>, locale?: string | null): Map<string, V> {
  const lang = normalizeCatalogLocale(locale ?? "pt");
  let inner = outer.get(lang);
  if (!inner) {
    inner = new Map();
    outer.set(lang, inner);
  }
  return inner;
}

export function latestBuiltinBot(itemKey: string, locale?: "pt" | "en"): LatestBotRelease | null {
  const lang = normalizeCatalogLocale(locale ?? "pt");
  const cache = localeReleaseCache(BUILTIN_BOT_RELEASE_CACHE, lang);
  if (cache.has(itemKey)) return cache.get(itemKey) ?? null;
  const bot = builtinBotEntry(itemKey, lang);
  const release: LatestBotRelease | null = bot
    ? Object.freeze({
        ...builtinOrigin(bot),
        releaseHash: botReleaseHash(bot),
        name: bot.name,
        role: bot.role,
        instructions: bot.instructions,
        knowledge: bot.knowledge,
        skills: bot.skills,
      })
    : null;
  cache.set(itemKey, release);
  return release;
}

export function latestBuiltinSkill(
  itemKey: string,
  locale?: "pt" | "en",
  bundledSlug?: string,
): LatestSkillRelease | null {
  const lang = normalizeCatalogLocale(locale ?? "pt");
  const cache = localeReleaseCache(BUILTIN_SKILL_RELEASE_CACHE, lang);
  const cacheKey = bundledSlug ? `${itemKey}\0${bundledSlug}` : itemKey;
  if (cache.has(cacheKey)) return cache.get(cacheKey) ?? null;
  let release: LatestSkillRelease | null;
  if (itemKey.startsWith("builtin-bot-") && bundledSlug) {
    const bot = builtinBotEntry(itemKey, lang);
    const found = bot ? bundledSkill(builtinOrigin(bot), bot.skills, bundledSlug) : null;
    release = found ? Object.freeze(found) : null;
  } else {
    const skill = builtinSkillEntry(itemKey, lang);
    release = skill
      ? Object.freeze({
          ...builtinOrigin(skill),
          releaseHash: skillReleaseHash(skill),
          slug: skill.slug,
          description: skill.description,
          body: skill.body,
        })
      : null;
  }
  cache.set(cacheKey, release);
  return release;
}

export async function resolveLatestBotForStamp(
  db: Database,
  orgId: string,
  stamp: schema.AgentMarketplaceStamp,
): Promise<LatestBotRelease | null> {
  if (stamp.source === "builtin") return latestBuiltinBot(stamp.itemKey, stamp.locale);
  if (stamp.source === "feed") {
    const row = (await feedRows(db, [stamp.itemKey])).get(stamp.itemKey);
    return row ? latestBotFromFeed(row) : null;
  }
  const listingId = stamp.listingId ?? parseListingIdFromKey(stamp.itemKey);
  if (!listingId) return null;
  const [listing] = await db
    .select()
    .from(marketplaceListings)
    .where(and(eq(marketplaceListings.id, listingId), eq(marketplaceListings.kind, "bot"), followedListing(orgId)));
  return listing ? latestBotFromListing(listing) : null;
}

export async function resolveLatestSkillForStamp(
  db: Database,
  orgId: string,
  stamp: schema.SkillMarketplaceStamp,
  fallbackSlug?: string,
): Promise<LatestSkillRelease | null> {
  const bundledSlug = stamp.sourceKind === "bot_bundle" ? (stamp.bundledSlug ?? fallbackSlug) : undefined;
  if (stamp.source === "builtin") return latestBuiltinSkill(stamp.itemKey, stamp.locale, bundledSlug);
  if (stamp.source === "feed") {
    const row = (await feedRows(db, [stamp.itemKey])).get(stamp.itemKey);
    return row ? latestSkillFromFeed(row, bundledSlug) : null;
  }
  const listingId = stamp.listingId ?? parseListingIdFromKey(stamp.itemKey);
  if (!listingId) return null;
  const [listing] = await db
    .select()
    .from(marketplaceListings)
    .where(and(eq(marketplaceListings.id, listingId), followedListing(orgId)));
  return listing ? latestSkillFromListing(listing, bundledSlug) : null;
}

interface AttachedSkillSnapshot {
  skillId: string;
  slug: string;
  description: string;
  body: string;
  enabled: boolean;
  deletedAt: Date | null;
  marketplaceSource: schema.SkillMarketplaceStamp | null;
}

type MarketplaceStamp = schema.AgentMarketplaceStamp | schema.SkillMarketplaceStamp;

function lastSyncView(stamp: MarketplaceStamp): MarketplaceOriginView["lastSync"] {
  const sync = stamp.lastSync;
  if (!sync) return null;
  const view: NonNullable<MarketplaceOriginView["lastSync"]> = {
    at: sync.at,
    fromVersion: sync.fromVersion,
    toVersion: sync.toVersion,
    updatedParts: [...sync.updatedParts],
    keptCustomParts: [...sync.keptCustomParts],
  };
  if ("bundledSkills" in stamp && stamp.lastSync) {
    const { addedSkills, preservedDisabledSkills } = stamp.lastSync;
    if (addedSkills.length) view.addedSkills = [...addedSkills];
    if (preservedDisabledSkills.length) view.preservedDisabledSkills = [...preservedDisabledSkills];
  }
  return view;
}

function scalarDiff(pair: schema.MarketplacePartPair, current: string, released: unknown, checkRelease = true) {
  const edited = locallyEdited(pair, current);
  const changed = checkRelease && publisherChanged(pair, released);
  return {
    edited,
    pending: changed && !edited,
    conflict: changed && edited && partHash(current) !== partHash(released),
  };
}

function originWithScalars(
  stamp: MarketplaceStamp,
  latest: LatestBotRelease | LatestSkillRelease | null,
  current: Record<schema.MarketplaceSkillPart, string>,
  released: Record<schema.MarketplaceSkillPart, unknown> | null,
): MarketplaceOriginView {
  const status: MarketplaceSyncStatus = !latest
    ? "source_removed"
    : latest.version !== stamp.version || latest.releaseHash !== stamp.releaseHash
      ? "update_available"
      : "up_to_date";

  const customizedParts: string[] = [];
  const pendingUpdateParts: string[] = [];
  const conflictingParts: string[] = [];
  for (const part of MARKETPLACE_SKILL_PARTS) {
    const diff = scalarDiff(stamp.parts[part], current[part], released?.[part], status === "update_available");
    if (diff.edited) customizedParts.push(part);
    if (diff.pending) pendingUpdateParts.push(part);
    if (diff.conflict) conflictingParts.push(part);
  }

  return {
    itemKey: stamp.itemKey,
    listingId: stamp.listingId,
    source: stamp.source,
    sourceName: latest?.sourceName ?? stamp.sourceName,
    authorName: latest?.authorName ?? stamp.authorName,
    visibility: latest?.visibility ?? stamp.visibility,
    installedVersion: stamp.version,
    latestVersion: latest?.version ?? null,
    status,
    customizedParts,
    pendingUpdateParts,
    conflictingParts,
    autoUpdate: stamp.autoUpdate,
    installedAt: stamp.installedAt,
    syncedAt: stamp.syncedAt,
    lastSync: lastSyncView(stamp),
  };
}

function evaluateSkillOrigin(
  skill: Pick<SkillRow, "name" | "description" | "body">,
  stamp: schema.SkillMarketplaceStamp,
  latest: LatestSkillRelease | null,
): MarketplaceOriginView {
  const current = { name: skill.name, description: skill.description, instructions: skill.body };
  return originWithScalars(stamp, latest, current, latest ? skillReleaseValues(latest) : null);
}

function evaluateBotOrigin(
  agent: AgentRow,
  stamp: schema.AgentMarketplaceStamp,
  latest: LatestBotRelease | null,
  knowledgeById: ReadonlyMap<string, ContextItemRow>,
  attachedSkills: readonly AttachedSkillSnapshot[],
): MarketplaceOriginView {
  const released = latest ? botReleaseValues(latest) : null;
  const current = { name: agent.name, description: agent.role, instructions: agent.instructions };
  const origin = originWithScalars(stamp, latest, current, released);
  const { customizedParts, pendingUpdateParts, conflictingParts } = origin;

  const excluded = stamp.includeKnowledge === false;
  const knowledgeEdited = excluded
    ? partHash([]) !== stamp.parts.knowledge.r
    : locallyEdited(stamp.parts.knowledge, currentTrackedKnowledgeValue(stamp.knowledgeItemIds, knowledgeById));
  if (knowledgeEdited) customizedParts.push("knowledge");
  if (origin.status === "update_available" && released && publisherChanged(stamp.parts.knowledge, released.knowledge)) {
    if (excluded || knowledgeEdited) conflictingParts.push("knowledge");
    else pendingUpdateParts.push("knowledge");
  }

  // Skills 3-way check
  const activeBySlug = new Map<string, AttachedSkillSnapshot>();
  const anyBySlug = new Map<string, AttachedSkillSnapshot>();
  for (const row of attachedSkills) {
    if (!anyBySlug.has(row.slug)) anyBySlug.set(row.slug, row);
    if (row.deletedAt === null) activeBySlug.set(row.slug, row);
  }

  let skillsCustomized = stamp.includeSkills === false && stamp.releasedSkillSlugs.length > 0;
  for (const [slug, bStamp] of Object.entries(stamp.bundledSkills)) {
    const attached = activeBySlug.get(slug);
    if (!attached?.enabled) {
      skillsCustomized = true;
      continue;
    }
    const ownStamp = attached.marketplaceSource?.itemKey === stamp.itemKey ? attached.marketplaceSource : null;
    const descStamp = ownStamp?.parts.description ?? bStamp.description;
    const bodyStamp = ownStamp?.parts.instructions ?? bStamp.instructions;
    if (locallyEdited(descStamp, attached.description) || locallyEdited(bodyStamp, attached.body)) {
      skillsCustomized = true;
    }
  }
  if (skillsCustomized) customizedParts.push("skills");

  if (origin.status === "update_available" && latest) {
    let skillsPending = false;
    let skillsConflicting = false;
    for (const bundled of latest.skills) {
      const existing = activeBySlug.get(bundled.slug);
      if (existing) {
        if (!existing.enabled) continue;
        if (existing.marketplaceSource?.itemKey !== stamp.itemKey) continue;
        const { parts } = existing.marketplaceSource;
        const rel = skillReleaseValues(bundled);
        const description = scalarDiff(parts.description, existing.description, rel.description);
        const instructions = scalarDiff(parts.instructions, existing.body, rel.instructions);
        if (description.pending || instructions.pending) skillsPending = true;
        if (description.conflict || instructions.conflict) skillsConflicting = true;
      } else if (!stamp.releasedSkillSlugs.includes(bundled.slug) && stamp.includeSkills !== false) {
        const disabledRow = anyBySlug.get(bundled.slug);
        if (!disabledRow || disabledRow.enabled) skillsPending = true;
      }
    }
    if (skillsPending) pendingUpdateParts.push("skills");
    if (skillsConflicting) conflictingParts.push("skills");
  }

  return origin;
}

/**
 * Batch-resolves wire-safe `MarketplaceOriginView` status for a list of agents with at most 3 queries.
 * Returns an empty map immediately when no agent was installed from the Marketplace.
 */
export async function marketplaceOriginForAgents(
  db: Database,
  orgId: string,
  agentRows: readonly AgentRow[],
): Promise<Map<string, MarketplaceOriginView>> {
  const stamped = agentRows.filter((a): a is AgentRow & { marketplaceSource: schema.AgentMarketplaceStamp } =>
    Boolean(a.marketplaceSource),
  );
  if (stamped.length === 0) return new Map();

  const listingIds = [
    ...new Set(
      stamped
        .map((a) => a.marketplaceSource.listingId ?? parseListingIdFromKey(a.marketplaceSource.itemKey))
        .filter((id): id is string => Boolean(id)),
    ),
  ];
  const knowledgeIds = [...new Set(stamped.flatMap((a) => a.marketplaceSource.knowledgeItemIds))];
  const agentIds = stamped.map((a) => a.id);

  const [listingRows, knowledgeRows, skillRows, feedByKey] = await Promise.all([
    listingIds.length > 0
      ? db
          .select()
          .from(marketplaceListings)
          .where(
            and(
              inArray(marketplaceListings.id, listingIds),
              eq(marketplaceListings.kind, "bot"),
              followedListing(orgId),
            ),
          )
      : Promise.resolve([]),
    knowledgeIds.length > 0
      ? db
          .select()
          .from(contextItems)
          .where(and(eq(contextItems.orgId, orgId), inArray(contextItems.id, knowledgeIds)))
      : Promise.resolve([]),
    db
      .select({
        agentId: agentSkills.agentId,
        enabled: agentSkills.enabled,
        skillId: skills.id,
        slug: skills.slug,
        description: skills.description,
        body: skills.body,
        deletedAt: skills.deletedAt,
        marketplaceSource: skills.marketplaceSource,
      })
      .from(agentSkills)
      .innerJoin(skills, eq(skills.id, agentSkills.skillId))
      .where(and(eq(agentSkills.orgId, orgId), inArray(agentSkills.agentId, agentIds))),
    feedRows(
      db,
      stamped.filter((a) => a.marketplaceSource.source === "feed").map((a) => a.marketplaceSource.itemKey),
    ),
  ]);

  const listingsById = new Map(listingRows.map((l) => [l.id, l]));
  const knowledgeById = new Map(knowledgeRows.map((k) => [k.id, k]));
  const skillsByAgent = new Map<string, AttachedSkillSnapshot[]>();
  for (const row of skillRows) {
    const list = skillsByAgent.get(row.agentId) ?? [];
    list.push({
      skillId: row.skillId,
      slug: row.slug,
      description: row.description,
      body: row.body,
      enabled: row.enabled,
      deletedAt: row.deletedAt,
      marketplaceSource: row.marketplaceSource,
    });
    skillsByAgent.set(row.agentId, list);
  }

  const out = new Map<string, MarketplaceOriginView>();
  for (const agent of stamped) {
    const stamp = agent.marketplaceSource;
    let latest: LatestBotRelease | null = null;
    if (stamp.source === "builtin") {
      latest = latestBuiltinBot(stamp.itemKey, stamp.locale);
    } else if (stamp.source === "feed") {
      const row = feedByKey.get(stamp.itemKey);
      latest = row ? latestBotFromFeed(row) : null;
    } else {
      const id = stamp.listingId ?? parseListingIdFromKey(stamp.itemKey);
      const listing = id ? listingsById.get(id) : undefined;
      latest = listing ? latestBotFromListing(listing) : null;
    }
    out.set(agent.id, evaluateBotOrigin(agent, stamp, latest, knowledgeById, skillsByAgent.get(agent.id) ?? []));
  }
  return out;
}

/** What `marketplaceOriginForSkills` reads of a skill. A list may leave out (null) the text of an unstamped one. */
type OriginSkill = Pick<SkillRow, "id" | "slug" | "name" | "description" | "marketplaceSource"> & {
  body: string | null;
};

/**
 * Batch-resolves wire-safe `MarketplaceOriginView` status for a list of skills with at most 1 query.
 * Returns an empty map immediately when no skill was installed from the Marketplace.
 */
export async function marketplaceOriginForSkills(
  db: Database,
  orgId: string,
  skillRows: readonly OriginSkill[],
): Promise<Map<string, MarketplaceOriginView>> {
  const stamped = skillRows.filter((s): s is OriginSkill & { marketplaceSource: schema.SkillMarketplaceStamp } =>
    Boolean(s.marketplaceSource),
  );
  if (stamped.length === 0) return new Map();

  const listingIds = [
    ...new Set(
      stamped
        .map((s) => s.marketplaceSource.listingId ?? parseListingIdFromKey(s.marketplaceSource.itemKey))
        .filter((id): id is string => Boolean(id)),
    ),
  ];

  const [listingRows, feedByKey] = await Promise.all([
    listingIds.length > 0
      ? db
          .select()
          .from(marketplaceListings)
          .where(and(inArray(marketplaceListings.id, listingIds), followedListing(orgId)))
      : Promise.resolve([]),
    feedRows(
      db,
      stamped.filter((s) => s.marketplaceSource.source === "feed").map((s) => s.marketplaceSource.itemKey),
    ),
  ]);
  const listingsById = new Map(listingRows.map((l) => [l.id, l]));

  const out = new Map<string, MarketplaceOriginView>();
  for (const skill of stamped) {
    const { body, marketplaceSource: stamp } = skill;
    // Read as empty, a text left out would show the skill as customized.
    if (body === null) throw new Error("A Marketplace skill was read without its text");
    const bundledSlug = stamp.sourceKind === "bot_bundle" ? (stamp.bundledSlug ?? skill.slug) : undefined;
    let latest: LatestSkillRelease | null = null;
    if (stamp.source === "builtin") {
      latest = latestBuiltinSkill(stamp.itemKey, stamp.locale, bundledSlug);
    } else if (stamp.source === "feed") {
      const row = feedByKey.get(stamp.itemKey);
      latest = row ? latestSkillFromFeed(row, bundledSlug) : null;
    } else {
      const id = stamp.listingId ?? parseListingIdFromKey(stamp.itemKey);
      const listing = id ? listingsById.get(id) : undefined;
      latest = listing ? latestSkillFromListing(listing, bundledSlug) : null;
    }
    out.set(skill.id, evaluateSkillOrigin({ ...skill, body }, stamp, latest));
  }
  return out;
}

export async function marketplaceOriginForSkill(
  db: Database,
  orgId: string,
  skill: SkillRow,
): Promise<MarketplaceOriginView | null> {
  if (!skill.marketplaceSource) return null;
  const map = await marketplaceOriginForSkills(db, orgId, [skill]);
  return map.get(skill.id) ?? null;
}

export async function marketplaceOriginForAgent(
  db: Database,
  orgId: string,
  agent: AgentRow,
): Promise<MarketplaceOriginView | null> {
  if (!agent.marketplaceSource) return null;
  const map = await marketplaceOriginForAgents(db, orgId, [agent]);
  return map.get(agent.id) ?? null;
}

export { evaluateBotOrigin, evaluateSkillOrigin };
