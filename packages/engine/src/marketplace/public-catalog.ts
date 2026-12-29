import { and, count, type Database, desc, eq, exists, not, schema, sql } from "@dougbot/db";
import type { PublicMarketplaceCard, PublicMarketplaceItem } from "@dougbot/tokens/marketplace";
import { openOrg } from "../standing";
import { builtinCards } from "./catalog";
import { builtinItem, entryFields, feedFields, listingItemId, totalInstalls } from "./entries";
import { feedItemKey, UUID_RE } from "./feed-keys";
import { itemPartsOf } from "./share";

export type { PublicMarketplaceCard, PublicMarketplaceItem } from "@dougbot/tokens/marketplace";

/**
 * The public Marketplace (docs/adr/doug-0114-marketplace-bots-skills.md, addendum 2026-12-10): every bot and skill any
 * workspace of this server could add, shown at `/marketplace` to anyone, signed in or not, the way a bot's link shows
 * one. What it lists is what every workspace's Marketplace offers to all: the built-in catalog, this server's listings
 * made public (while their workspace is open) and the feed's listed items. Nothing a workspace keeps to itself, and the
 * same checked snapshot publishing made. An item's id is the Marketplace's own (`builtin-…`, `feed-…`, `listing-…`),
 * so another DougBot opens the same item at its own `/marketplace/<id>` (the built-in ones and the feed's are on every
 * server).
 */

const {
  marketplaceFeedRemote: feed,
  marketplaceListings: listings,
  marketplaceInstalls: installs,
  organizations,
} = schema;

const published = () => and(eq(listings.visibility, "public"), openOrg);
const publisher = () => eq(organizations.id, listings.orgId);

/** Resolve one source by key. A remote entry yields to any public listing from an open workspace. */
async function findItem(db: Database, id: string, locale?: string | null) {
  if (id.startsWith("builtin-")) {
    const item = builtinItem(id, locale);
    if (!item) return;
    const [stats] = await db.select({ total: count() }).from(installs).where(eq(installs.itemKey, id));
    return { item, total: stats?.total ?? 0 };
  }
  const uuid = id.slice(id.indexOf("-") + 1);
  if (!UUID_RE.test(uuid)) return;
  const total = sql<number>`(select count(*) from ${installs} where ${installs.itemKey} = ${id})`.mapWith(Number);
  if (id.startsWith("listing-")) {
    const [row] = await db
      .select({ item: listings, total })
      .from(listings)
      .innerJoin(organizations, publisher())
      .where(and(eq(listings.id, uuid), published()));
    return row;
  }
  const local = db
    .select({ id: listings.id })
    .from(listings)
    .innerJoin(organizations, publisher())
    .where(and(published(), sql`${listings.feedSubmission}->>'itemId' = ${uuid}`));
  const [row] = await db
    .select({ item: feedFields, total })
    .from(feed)
    .where(and(eq(feed.id, uuid), eq(feed.unlisted, false), not(exists(local))));
  return row;
}

// Keep descriptions, instructions, skill bodies and bundled knowledge out of grid reads.
// The key checks mirror isBotPayload/isSkillPayload, so a mismatched snapshot has no card.
function cardColumns(t: typeof listings | typeof feed) {
  const { id, kind, name, summary, category, tags, authorName, payload } = t;
  return {
    id,
    kind,
    name,
    summary,
    category,
    tags,
    authorName,
    valid: sql<boolean>`case when ${kind} = 'bot' then ${payload} ? 'handle' and ${payload} ? 'instructions'
      else ${kind} = 'skill' and ${payload} ? 'slug' and ${payload} ? 'body' and not (${payload} ? 'handle') end`,
    bot: sql<PublicMarketplaceCard["bot"]>`case when ${kind} = 'bot' then jsonb_build_object(
      'handle',${payload}->'handle', 'role',${payload}->'role', 'appearance',${payload}->'appearance') end`,
  };
}

const localCards = {
  ...cardColumns(listings),
  installCount: listings.installCount,
  feedId: sql<string | null>`${listings.feedSubmission}->>'itemId'`,
};
const remoteCards = cardColumns(feed);

export async function publicMarketplaceCatalog(
  db: Database,
  locale?: string | null,
): Promise<{ items: PublicMarketplaceCard[] }> {
  const items = builtinCards(locale);
  const [local, remote] = await Promise.all([
    db
      .select(localCards)
      .from(listings)
      .innerJoin(organizations, publisher())
      .where(published())
      .orderBy(desc(listings.installCount), desc(listings.createdAt)),
    db.select(remoteCards).from(feed).where(eq(feed.unlisted, false)).orderBy(desc(feed.publishedAt)),
  ]);
  const ownFeedIds = new Set<string>();
  for (const { valid, id, feedId, ...card } of local) {
    if (feedId) ownFeedIds.add(feedId);
    if (valid) items.push({ ...card, id: listingItemId(id) });
  }
  for (const { valid, id, ...card } of remote) {
    if (valid && !ownFeedIds.has(id)) items.push({ ...card, id: feedItemKey(id), installCount: 0 });
  }
  const totals = await totalInstalls(
    db,
    items.map((item) => item.id),
  );
  for (const item of items) item.installCount = Math.max(item.installCount, totals.get(item.id) ?? 0);
  return { items };
}

/** An item id the public Marketplace may name: built-in, feed or listing, nothing else. */
export const PUBLIC_ITEM_ID = /^(builtin-(bot|skill)-[a-z0-9-]{1,80}|(feed|listing)-[0-9a-f-]{36})$/;

/** One item's public page, null when no public item has that id. */
export async function publicMarketplaceItem(
  db: Database,
  itemId: string,
  locale?: string | null,
): Promise<PublicMarketplaceItem | null> {
  if (!PUBLIC_ITEM_ID.test(itemId)) return null;
  const found = await findItem(db, itemId, locale);
  if (!found) return null;
  const { item: row, total } = found;
  const kind = "kind" in row ? row.kind : "handle" in row ? "bot" : "skill";
  const parts = itemPartsOf(kind, "payload" in row ? row.payload : row);
  if (!parts) return null;
  const listing = "orgId" in row ? row : null;
  const remote = "publishedAt" in row ? row : null;
  return {
    ...entryFields(row),
    kind,
    installCount: Math.max(listing?.installCount ?? 0, total),
    shareId: listing?.shareId ?? null,
    updatedAt: (listing?.updatedAt ?? remote?.publishedAt ?? new Date()).toISOString(),
    ...parts,
    preview: false,
  };
}
