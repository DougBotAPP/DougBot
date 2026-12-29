import { and, count, type Database, desc, eq, inArray, schema, sql } from "@dougbot/db";
import { openOrg } from "../standing";
import { catalogForLocale } from "./catalog";
import { feedItemKey } from "./feed";
import { listingItemId, UUID_RE } from "./service";
import { itemPartsOf, type SharedMarketplaceItem } from "./share";
import type { MarketplaceAppearance } from "./types";

/**
 * The public Marketplace (docs/adr/doug-0114-marketplace-bots-skills.md, addendum 2026-12-10): every bot and skill any
 * workspace of this server could add, shown at `/marketplace` to anyone, signed in or not, the way a bot's link shows
 * one. What it lists is what every workspace's Marketplace offers to all: the built-in catalog, this server's listings
 * made public (while their workspace is open) and the feed's listed items. Nothing a workspace keeps to itself, and the
 * same checked snapshot publishing made. An item's id is the Marketplace's own (`builtin-…`, `feed-…`, `listing-…`),
 * so another DougBot opens the same item at its own `/marketplace/<id>` (the built-in ones and the feed's are on every
 * server).
 */

const { marketplaceFeedRemote, marketplaceInstalls, marketplaceListings, organizations } = schema;

/** One item as the public grid shows it: no instructions or body, those are its own page's. */
export interface PublicMarketplaceCard {
  id: string;
  kind: "bot" | "skill";
  name: string;
  summary: string;
  category: string;
  tags: string[];
  authorName: string;
  installCount: number;
  bot: { handle: string; role: string; appearance: MarketplaceAppearance | null } | null;
}

/**
 * One item's public page: a link's page with the Marketplace's id in place of the link. `shareId`: a listing's public
 * link, the address another server opens it by (it knows this server's listings by no id of its own); null for an item
 * every server has under the same id (built in, or from the feed), or a listing never shared.
 */
export type PublicMarketplaceItem = Omit<SharedMarketplaceItem, "shareId"> & { id: string; shareId: string | null };

/** SQL predicate matching `itemPartsOf`'s `isBotPayload` / `isSkillPayload` check without shipping payload TOAST. */
const validPayloadSql = (
  kindCol: typeof marketplaceListings.kind | typeof marketplaceFeedRemote.kind,
  payloadCol: typeof marketplaceListings.payload | typeof marketplaceFeedRemote.payload,
) =>
  sql<boolean>`((${kindCol} = 'bot' and ${payloadCol} ? 'handle' and ${payloadCol} ? 'instructions')
    or (${kindCol} = 'skill' and ${payloadCol} ? 'slug' and ${payloadCol} ? 'body' and not (${payloadCol} ? 'handle')))`;

/** The public grid: every item, without its instructions or body (extracted in SQL to skip payload TOAST). */
export async function publicMarketplaceCatalog(
  db: Database,
  locale?: string | null,
): Promise<{ items: PublicMarketplaceCard[] }> {
  const curated = catalogForLocale(locale);
  const [listings, feedItems] = await Promise.all([
    db
      .select({
        id: marketplaceListings.id,
        kind: marketplaceListings.kind,
        name: marketplaceListings.name,
        summary: marketplaceListings.summary,
        category: marketplaceListings.category,
        tags: marketplaceListings.tags,
        authorName: marketplaceListings.authorName,
        installCount: marketplaceListings.installCount,
        feedItemId: sql<string | null>`${marketplaceListings.feedSubmission}->>'itemId'`,
        validPayload: validPayloadSql(marketplaceListings.kind, marketplaceListings.payload),
        botHandle: sql<
          string | null
        >`case when ${marketplaceListings.kind} = 'bot' then ${marketplaceListings.payload}->>'handle' end`,
        botRole: sql<
          string | null
        >`case when ${marketplaceListings.kind} = 'bot' then ${marketplaceListings.payload}->>'role' end`,
        botAppearance: sql<MarketplaceAppearance | null>`case when ${marketplaceListings.kind} = 'bot' then ${marketplaceListings.payload}->'appearance' end`,
      })
      .from(marketplaceListings)
      .innerJoin(organizations, eq(organizations.id, marketplaceListings.orgId))
      .where(and(eq(marketplaceListings.visibility, "public"), openOrg))
      .orderBy(desc(marketplaceListings.installCount), desc(marketplaceListings.createdAt)),
    db
      .select({
        id: marketplaceFeedRemote.id,
        kind: marketplaceFeedRemote.kind,
        name: marketplaceFeedRemote.name,
        summary: marketplaceFeedRemote.summary,
        category: marketplaceFeedRemote.category,
        tags: marketplaceFeedRemote.tags,
        authorName: marketplaceFeedRemote.authorName,
        validPayload: validPayloadSql(marketplaceFeedRemote.kind, marketplaceFeedRemote.payload),
        botHandle: sql<
          string | null
        >`case when ${marketplaceFeedRemote.kind} = 'bot' then ${marketplaceFeedRemote.payload}->>'handle' end`,
        botRole: sql<
          string | null
        >`case when ${marketplaceFeedRemote.kind} = 'bot' then ${marketplaceFeedRemote.payload}->>'role' end`,
        botAppearance: sql<MarketplaceAppearance | null>`case when ${marketplaceFeedRemote.kind} = 'bot' then ${marketplaceFeedRemote.payload}->'appearance' end`,
      })
      .from(marketplaceFeedRemote)
      .where(eq(marketplaceFeedRemote.unlisted, false))
      .orderBy(desc(marketplaceFeedRemote.publishedAt)),
  ]);

  const cards: PublicMarketplaceCard[] = [
    ...curated.bots.map(
      (b): PublicMarketplaceCard => ({
        id: b.id,
        kind: "bot",
        name: b.name,
        summary: b.summary,
        category: b.category,
        tags: b.tags,
        authorName: b.authorName,
        installCount: 0,
        bot: {
          handle: b.handle,
          role: b.role,
          appearance: (b.appearance as MarketplaceAppearance | null) ?? null,
        },
      }),
    ),
    ...curated.skills.map(
      (s): PublicMarketplaceCard => ({
        id: s.id,
        kind: "skill",
        name: s.name,
        summary: s.summary,
        category: s.category,
        tags: s.tags,
        authorName: s.authorName,
        installCount: 0,
        bot: null,
      }),
    ),
  ];

  // A listing of this server's that went to the feed shows once, as the listing.
  const ownFeedIds = new Set(listings.flatMap((l) => (l.feedItemId ? [l.feedItemId] : [])));
  for (const l of listings) {
    if (!l.validPayload) continue;
    cards.push({
      id: listingItemId(l.id),
      kind: l.kind,
      name: l.name,
      summary: l.summary,
      category: l.category,
      tags: l.tags,
      authorName: l.authorName,
      installCount: l.installCount,
      bot:
        l.kind === "bot"
          ? { handle: l.botHandle ?? "", role: l.botRole ?? "", appearance: l.botAppearance ?? null }
          : null,
    });
  }
  for (const f of feedItems) {
    if (ownFeedIds.has(f.id) || !f.validPayload) continue;
    cards.push({
      id: feedItemKey(f.id),
      kind: f.kind,
      name: f.name,
      summary: f.summary,
      category: f.category,
      tags: f.tags,
      authorName: f.authorName,
      installCount: 0,
      bot:
        f.kind === "bot"
          ? { handle: f.botHandle ?? "", role: f.botRole ?? "", appearance: f.botAppearance ?? null }
          : null,
    });
  }

  const totals =
    cards.length > 0
      ? await db
          .select({ itemKey: marketplaceInstalls.itemKey, total: count() })
          .from(marketplaceInstalls)
          .where(
            inArray(
              marketplaceInstalls.itemKey,
              cards.map((c) => c.id),
            ),
          )
          .groupBy(marketplaceInstalls.itemKey)
      : [];
  const totalOf = new Map(totals.map((t) => [t.itemKey, Number(t.total)]));
  return {
    items: cards.map((c) => ({ ...c, installCount: Math.max(c.installCount, totalOf.get(c.id) ?? 0) })),
  };
}

/** An item id the public Marketplace may name: built-in, feed or listing, nothing else. */
export const PUBLIC_ITEM_ID = /^(builtin-(bot|skill)-[a-z0-9-]{1,80}|(feed|listing)-[0-9a-f-]{36})$/;

/** One item's public page, null when no public item has that id. Direct PK lookup per id kind. */
export async function publicMarketplaceItem(
  db: Database,
  itemId: string,
  locale?: string | null,
): Promise<PublicMarketplaceItem | null> {
  if (!PUBLIC_ITEM_ID.test(itemId)) return null;

  if (itemId.startsWith("builtin-")) {
    const curated = catalogForLocale(locale);
    const now = new Date().toISOString();
    const bot = curated.bots.find((b) => b.id === itemId);
    const skill = bot ? undefined : curated.skills.find((s) => s.id === itemId);
    if (!bot && !skill) return null;
    const [installs] = await db
      .select({ total: count() })
      .from(marketplaceInstalls)
      .where(eq(marketplaceInstalls.itemKey, itemId));
    const installCount = Number(installs?.total ?? 0);
    if (bot) {
      return {
        id: bot.id,
        kind: "bot",
        name: bot.name,
        summary: bot.summary,
        description: bot.description,
        category: bot.category,
        tags: bot.tags,
        authorName: bot.authorName,
        version: 1,
        installCount,
        updatedAt: now,
        shareId: null,
        bot: {
          handle: bot.handle,
          role: bot.role,
          instructions: bot.instructions,
          appearance: (bot.appearance as MarketplaceAppearance | null) ?? null,
          skills: bot.skills.map((s) => ({ slug: s.slug, name: s.name, description: s.description })),
          knowledgeCount: bot.knowledge.length,
        },
        skill: null,
        preview: false,
      };
    }
    const s = skill as NonNullable<typeof skill>;
    return {
      id: s.id,
      kind: "skill",
      name: s.name,
      summary: s.summary,
      description: s.description,
      category: s.category,
      tags: s.tags,
      authorName: s.authorName,
      version: 1,
      installCount,
      updatedAt: now,
      shareId: null,
      bot: null,
      skill: { slug: s.slug, description: s.description, body: s.body },
      preview: false,
    };
  }

  const isListing = itemId.startsWith("listing-");
  const uuid = itemId.slice(isListing ? "listing-".length : "feed-".length);
  if (!UUID_RE.test(uuid)) return null;

  if (isListing) {
    const [[row], [installs]] = await Promise.all([
      db
        .select({ listing: marketplaceListings })
        .from(marketplaceListings)
        .innerJoin(organizations, eq(organizations.id, marketplaceListings.orgId))
        .where(and(eq(marketplaceListings.id, uuid), eq(marketplaceListings.visibility, "public"), openOrg))
        .limit(1),
      db.select({ total: count() }).from(marketplaceInstalls).where(eq(marketplaceInstalls.itemKey, itemId)),
    ]);
    if (!row) return null;
    const { listing } = row;
    const parts = itemPartsOf(listing.kind, listing.payload);
    if (!parts) return null;
    return {
      id: listingItemId(listing.id),
      kind: listing.kind,
      name: listing.name,
      summary: listing.summary,
      description: listing.description,
      category: listing.category,
      tags: listing.tags,
      authorName: listing.authorName,
      version: listing.version,
      installCount: Math.max(listing.installCount, Number(installs?.total ?? 0)),
      updatedAt: listing.updatedAt.toISOString(),
      shareId: listing.shareId,
      ...parts,
      preview: false,
    };
  }

  // Feed item: excluded when one of this server's own public listings already represents it.
  const [[feed], [ownListing], [installs]] = await Promise.all([
    db
      .select()
      .from(marketplaceFeedRemote)
      .where(and(eq(marketplaceFeedRemote.id, uuid), eq(marketplaceFeedRemote.unlisted, false)))
      .limit(1),
    db
      .select({ id: marketplaceListings.id })
      .from(marketplaceListings)
      .innerJoin(organizations, eq(organizations.id, marketplaceListings.orgId))
      .where(
        and(
          eq(marketplaceListings.visibility, "public"),
          openOrg,
          sql`${marketplaceListings.feedSubmission}->>'itemId' = ${uuid}`,
        ),
      )
      .limit(1),
    db.select({ total: count() }).from(marketplaceInstalls).where(eq(marketplaceInstalls.itemKey, itemId)),
  ]);
  if (!feed || ownListing) return null;
  const parts = itemPartsOf(feed.kind, feed.payload);
  if (!parts) return null;
  return {
    id: feedItemKey(feed.id),
    kind: feed.kind,
    name: feed.name,
    summary: feed.summary,
    description: feed.description,
    category: feed.category,
    tags: feed.tags,
    authorName: feed.authorName,
    version: feed.version,
    installCount: Number(installs?.total ?? 0),
    updatedAt: feed.publishedAt.toISOString(),
    shareId: null,
    ...parts,
    preview: false,
  };
}
