import { and, count, type Database, desc, eq, isNotNull, schema } from "@dougbot/db";
import { recordAudit } from "../audit";
import { actingFor } from "../audit-chain";
import { ForbiddenError, NotFoundError, ValidationError } from "../errors";
import { can, requirePermission } from "../organizations";
import { openOrg } from "../standing";
import { botReleaseHash, skillReleaseHash } from "./parts";
import {
  collectPublishableBotSnapshot,
  importMarketplaceBot,
  importMarketplaceSkill,
  isBotPayload,
  isSkillPayload,
  listingItemId,
  type MarketplaceDeps,
  publishBotToMarketplace,
  publishSkillToMarketplace,
  UUID_RE,
} from "./service";
import { publishMarketplaceListingVersion } from "./sync";
import type {
  ImportMarketplaceBotInput,
  ImportMarketplaceBotResult,
  ImportMarketplaceSkillInput,
  ImportMarketplaceSkillResult,
  MarketplaceAppearance,
} from "./types";

/**
 * A bot's or a skill's public link (docs/adr/doug-0114-marketplace-bots-skills.md, addendum 2026-12-10): a Marketplace
 * listing given a `share_id` shows at `<PUBLIC_URL>/s/<shareId>` to anyone, signed in or not, and any signed-in person
 * adds it to a workspace of theirs through the same import as the Marketplace's. What the link shows is the listing's
 * snapshot, the same checked one publishing made (no private memory, no personal or house skill, nothing secret-like).
 */

const { marketplaceInstalls, marketplaceListings, organizations, skills } = schema;

/** A link's id: 16 random bytes in base64url, 22 characters. */
export const SHARE_ID_PATTERN = /^[A-Za-z0-9_-]{22}$/;

export function newShareId(): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("base64url");
}

export function shareUrl(publicUrl: string, shareId: string): string {
  return `${publicUrl.replace(/\/+$/, "")}/s/${shareId}`;
}

export interface MarketplaceShare {
  listingId: string;
  kind: "bot" | "skill";
  shareId: string;
}

type ListingRow = typeof marketplaceListings.$inferSelect;

async function ownListing(db: Database, actorId: string, orgId: string, listingId: string): Promise<ListingRow> {
  const membership = await requirePermission(db, actorId, orgId, "read");
  if (!UUID_RE.test(listingId)) throw new NotFoundError("Marketplace listing not found");
  const [listing] = await db
    .select()
    .from(marketplaceListings)
    .where(and(eq(marketplaceListings.id, listingId), eq(marketplaceListings.orgId, orgId)));
  if (!listing) throw new NotFoundError("Marketplace listing not found");
  if (!can(membership, "manage_agents") && listing.createdByUserId !== actorId) {
    throw new ForbiddenError("Only the publisher or an agent manager can share this listing");
  }
  return listing;
}

/** Gives a listing of `orgId` its public link, or returns the one it has. The publisher or an agent manager. */
export async function shareMarketplaceListing(
  db: Database,
  actorId: string,
  orgId: string,
  listingId: string,
): Promise<MarketplaceShare> {
  const listing = await ownListing(db, actorId, orgId, listingId);
  if (listing.shareId) return { listingId: listing.id, kind: listing.kind, shareId: listing.shareId };
  const shareId = newShareId();
  const [updated] = await db
    .update(marketplaceListings)
    .set({ shareId, updatedAt: new Date() })
    .where(and(eq(marketplaceListings.id, listing.id), eq(marketplaceListings.orgId, orgId)))
    .returning({ shareId: marketplaceListings.shareId });
  if (!updated?.shareId) throw new Error("marketplace share update returned nothing");
  await recordAudit(db, {
    orgId,
    ...actingFor(actorId),
    action: "marketplace.shared",
    target: { type: "marketplace_listing", id: listing.id },
    details: { kind: listing.kind, slug: listing.slug },
  });
  return { listingId: listing.id, kind: listing.kind, shareId: updated.shareId };
}

/** Ends a listing's public link: the address stops answering, and what was added through it stops getting updates. */
export async function unshareMarketplaceListing(
  db: Database,
  actorId: string,
  orgId: string,
  listingId: string,
): Promise<void> {
  const listing = await ownListing(db, actorId, orgId, listingId);
  if (!listing.shareId) return;
  await db
    .update(marketplaceListings)
    .set({ shareId: null, updatedAt: new Date() })
    .where(and(eq(marketplaceListings.id, listing.id), eq(marketplaceListings.orgId, orgId)));
  await recordAudit(db, {
    orgId,
    ...actingFor(actorId),
    action: "marketplace.unshared",
    target: { type: "marketplace_listing", id: listing.id },
    details: { kind: listing.kind, slug: listing.slug },
  });
}

/**
 * "Copiar link" on a bot or a skill: the newest listing of it the person may change gets the link, published again
 * first when the bot or skill changed since (so the link shows what it is now); with none, it is published inside the
 * workspace (`org`) and given one. Publishing's own checks hold: a house agent, another person's skill or anything
 * secret-like is refused before any link exists.
 */
export async function shareMarketplaceSource(
  db: Database,
  actorId: string,
  orgId: string,
  source: { agentId: string } | { skillId: string },
): Promise<MarketplaceShare> {
  const membership = await requirePermission(db, actorId, orgId, "read");
  const kind = "agentId" in source ? "bot" : "skill";
  const sourceId = "agentId" in source ? source.agentId : source.skillId;
  if (!UUID_RE.test(sourceId)) throw new NotFoundError(kind === "bot" ? "Agent not found" : "Skill not found");

  const listings = await db
    .select()
    .from(marketplaceListings)
    .where(
      and(
        eq(marketplaceListings.orgId, orgId),
        eq(marketplaceListings.kind, kind),
        kind === "bot"
          ? eq(marketplaceListings.sourceAgentId, sourceId)
          : eq(marketplaceListings.sourceSkillId, sourceId),
      ),
    )
    .orderBy(desc(marketplaceListings.updatedAt));
  const changeable = listings.filter((l) => can(membership, "manage_agents") || l.createdByUserId === actorId);
  // One already shared keeps its address; else the newest.
  const mine = changeable.find((l) => l.shareId) ?? changeable[0];

  let listingId: string;
  if (!mine) {
    const created =
      kind === "bot"
        ? await publishBotToMarketplace(db, actorId, orgId, { agentId: sourceId, visibility: "org" }, { via: "share" })
        : await publishSkillToMarketplace(
            db,
            actorId,
            orgId,
            { skillId: sourceId, visibility: "org" },
            { via: "share" },
          );
    listingId = created.id;
  } else {
    listingId = mine.id;
    if ((await currentReleaseHash(db, actorId, orgId, mine)) !== mine.releaseHash) {
      await publishMarketplaceListingVersion(
        db,
        actorId,
        orgId,
        mine.id,
        kind === "bot" ? { agentId: sourceId } : { skillId: sourceId },
      );
    }
  }
  return shareMarketplaceListing(db, actorId, orgId, listingId);
}

/** What publishing the listing's bot or skill again would release now, to tell whether the link would be stale. */
async function currentReleaseHash(db: Database, actorId: string, orgId: string, listing: ListingRow): Promise<string> {
  if (listing.kind === "bot" && listing.sourceAgentId) {
    const snap = await collectPublishableBotSnapshot(db, actorId, orgId, listing.sourceAgentId);
    return botReleaseHash({
      name: listing.name,
      role: snap.agent.role,
      instructions: snap.agent.instructions,
      skills: snap.skills,
      knowledge: snap.knowledge,
    });
  }
  if (listing.kind === "skill" && listing.sourceSkillId) {
    const [skill] = await db
      .select()
      .from(skills)
      .where(and(eq(skills.id, listing.sourceSkillId), eq(skills.orgId, orgId)));
    if (!skill || skill.deletedAt) throw new NotFoundError("Skill not found");
    return skillReleaseHash({ slug: skill.slug, description: skill.description, body: skill.body });
  }
  return listing.releaseHash;
}

/** A shared bot or skill as its public page shows it: the listing's snapshot, never who in the workspace made it. */
export interface SharedMarketplaceItem {
  shareId: string;
  kind: "bot" | "skill";
  name: string;
  summary: string;
  description: string;
  category: string;
  tags: string[];
  authorName: string;
  version: number;
  installCount: number;
  updatedAt: string;
  bot: {
    handle: string;
    role: string;
    instructions: string;
    appearance: MarketplaceAppearance | null;
    skills: { slug: string; name: string; description: string }[];
    knowledgeCount: number;
  } | null;
  skill: { slug: string; description: string; body: string } | null;
}

/** The listing a link names, while its workspace is open; null for a link that is wrong, revoked or closed. */
async function sharedListing(db: Database, shareId: string): Promise<ListingRow | null> {
  if (!SHARE_ID_PATTERN.test(shareId)) return null;
  const [row] = await db
    .select({ listing: marketplaceListings })
    .from(marketplaceListings)
    .innerJoin(organizations, eq(organizations.id, marketplaceListings.orgId))
    .where(and(eq(marketplaceListings.shareId, shareId), isNotNull(marketplaceListings.shareId), openOrg));
  return row?.listing ?? null;
}

export async function sharedMarketplaceItem(db: Database, shareId: string): Promise<SharedMarketplaceItem | null> {
  const listing = await sharedListing(db, shareId);
  if (!listing) return null;
  const [installs] = await db
    .select({ n: count() })
    .from(marketplaceInstalls)
    .where(eq(marketplaceInstalls.listingId, listing.id));
  const base = {
    shareId,
    kind: listing.kind,
    name: listing.name,
    summary: listing.summary,
    description: listing.description,
    category: listing.category,
    tags: listing.tags,
    authorName: listing.authorName,
    version: listing.version,
    installCount: Math.max(listing.installCount, Number(installs?.n ?? 0)),
    updatedAt: listing.updatedAt.toISOString(),
  };
  if (listing.kind === "bot" && isBotPayload(listing.payload)) {
    const p = listing.payload;
    return {
      ...base,
      bot: {
        handle: p.handle,
        role: p.role,
        instructions: p.instructions,
        appearance: p.appearance,
        skills: p.skills.map((s) => ({ slug: s.slug, name: s.name, description: s.description })),
        knowledgeCount: p.knowledge.length,
      },
      skill: null,
    };
  }
  if (listing.kind === "skill" && isSkillPayload(listing.payload)) {
    const p = listing.payload;
    return { ...base, bot: null, skill: { slug: p.slug, description: p.description, body: p.body } };
  }
  return null;
}

export type ImportSharedResult =
  | { kind: "bot"; result: ImportMarketplaceBotResult }
  | { kind: "skill"; result: ImportMarketplaceSkillResult };

/**
 * Adds a shared bot or skill to `orgId`, a workspace of the person's: the Marketplace's own import (its permissions,
 * handle choice, skill fallbacks and stamp), reaching the listing through its link.
 */
export async function importSharedMarketplaceItem(
  deps: MarketplaceDeps,
  actorId: string,
  orgId: string,
  shareId: string,
  input: Omit<ImportMarketplaceBotInput, "shareId"> & Omit<ImportMarketplaceSkillInput, "shareId"> = {},
): Promise<ImportSharedResult> {
  const listing = await sharedListing(deps.db, shareId);
  if (!listing) throw new NotFoundError("This link no longer works");
  const itemId = listingItemId(listing.id);
  if (listing.kind === "bot") {
    const { name, handle, includeSkills, includeKnowledge, autoUpdate, locale } = input;
    const result = await importMarketplaceBot(deps, actorId, orgId, itemId, {
      name,
      handle,
      includeSkills,
      includeKnowledge,
      autoUpdate,
      locale,
      shareId,
    });
    return { kind: "bot", result };
  }
  if (listing.kind === "skill") {
    const { agentIds, personal, autoUpdate, locale } = input;
    const result = await importMarketplaceSkill(deps, actorId, orgId, itemId, {
      agentIds,
      personal,
      autoUpdate,
      locale,
      shareId,
    });
    return { kind: "skill", result };
  }
  throw new ValidationError("This link names nothing that can be added", "marketplace.share_kind");
}
