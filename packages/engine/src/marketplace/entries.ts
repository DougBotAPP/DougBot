import { count, type Database, inArray, schema } from "@dougbot/db";
import type { BuiltinBotEntry, BuiltinSkillEntry } from "./catalog";
import { feedItemKey } from "./feed-keys";
import { CURATED_ITEM_VERSION } from "./parts";

export { builtinItem } from "./catalog";

const { marketplaceInstalls, marketplaceFeedRemote: feed } = schema;
export const feedFields = {
  id: feed.id,
  kind: feed.kind,
  slug: feed.slug,
  name: feed.name,
  summary: feed.summary,
  description: feed.description,
  category: feed.category,
  tags: feed.tags,
  authorName: feed.authorName,
  payload: feed.payload,
  version: feed.version,
  publishedAt: feed.publishedAt,
};
export const listingItemId = (id: string) => `listing-${id}`;
type Builtin = (BuiltinBotEntry & { reviewFirst?: boolean }) | BuiltinSkillEntry;
export type Entry =
  | Builtin
  | typeof schema.marketplaceListings.$inferSelect
  | Pick<typeof feed.$inferSelect, keyof typeof feedFields>;

/** Fields shared by the public page and the workspace. Keep owner-only data out of this projection. */
export function entryFields(row: Entry) {
  return {
    id: "orgId" in row ? listingItemId(row.id) : "publishedAt" in row ? feedItemKey(row.id) : row.id,
    name: row.name,
    summary: row.summary,
    description: row.description,
    category: row.category,
    tags: row.tags,
    authorName: row.authorName,
    version: "version" in row ? row.version : CURATED_ITEM_VERSION,
  };
}

export async function totalInstalls(db: Database, keys: string[]) {
  const rows = await db
    .select({ itemKey: marketplaceInstalls.itemKey, total: count() })
    .from(marketplaceInstalls)
    .where(inArray(marketplaceInstalls.itemKey, keys))
    .groupBy(marketplaceInstalls.itemKey);
  return new Map(rows.map((row) => [row.itemKey, Number(row.total)]));
}

export function isBotPayload(
  payload: schema.MarketplaceBotPayload | schema.MarketplaceSkillPayload,
): payload is schema.MarketplaceBotPayload {
  return "handle" in payload && "instructions" in payload;
}

export function isSkillPayload(
  payload: schema.MarketplaceBotPayload | schema.MarketplaceSkillPayload,
): payload is schema.MarketplaceSkillPayload {
  return "slug" in payload && "body" in payload && !("handle" in payload);
}
