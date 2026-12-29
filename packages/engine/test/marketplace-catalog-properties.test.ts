import { expect, test } from "bun:test";
import { countQueries, eq, schema } from "@dougbot/db";
import {
  catalogForLocale,
  feedItemKey,
  listingItemId,
  listMarketplaceCatalog,
  PREVIEW_CHARS,
  previewText,
  publicMarketplaceCatalog,
  publicMarketplaceItem,
} from "../src/marketplace";
import { checkFeedContent } from "../src/marketplace/feed";
import { normalizeCategory, normalizeTags } from "../src/marketplace/service";
import { MARKETPLACE_CATEGORIES } from "../src/marketplace/types";
import { setup } from "./fixtures";

test("266c6d0386: previews end at a whole grapheme within both limits", () => {
  const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
  for (const part of ["a", "a\r\n", "z.\u0301", "😀", "🇧🇷", "e\u0301", "👩🏾‍🚀", "z. ", "a\n\n", "💡 work "]) {
    const full = part.repeat(720);
    const ends = new Set([0, ...Array.from(segmenter.segment(full), (s) => s.index + s.segment.length)]);
    for (let n = 1; n <= 720; n++) {
      const text = part.repeat(n),
        shown = previewText(text);
      expect(shown.endsWith("…")).toBe(true);
      const start = shown.slice(0, -1);
      expect(text.startsWith(start)).toBe(true);
      expect(ends.has(start.length)).toBe(true);
      expect(start.length).toBeLessThanOrEqual(Math.min(PREVIEW_CHARS, text.length * 0.4));
    }
  }
  expect(previewText("")).toBe("");
});

test("curated pages perform only the install count and do not share mutable fields across calls", async () => {
  const f = await setup();
  try {
    for (const locale of ["en", "pt-BR"]) {
      const catalog = catalogForLocale(locale);
      for (const entry of [...catalog.bots, ...catalog.skills]) {
        const { queries, result } = await countQueries(() => publicMarketplaceItem(f.db, entry.id, locale));
        expect(queries).toBe(1);
        expect(result).toMatchObject({ name: entry.name, tags: entry.tags, shareId: null, preview: false });
        result?.tags.push("mutated");
        if (result?.bot?.appearance) result.bot.appearance.color = "mutated";
        const fresh = await publicMarketplaceItem(f.db, entry.id, locale);
        expect(fresh?.tags).toEqual(entry.tags);
        if ("appearance" in entry) expect(fresh?.bot?.appearance).toEqual(entry.appearance);
      }
      expect(catalogForLocale(locale)).toEqual(catalog);
    }
    for (const key of ["builtin-bot-nothing-here", `feed-${"-".repeat(36)}`, "listing-invalid", "other"]) {
      const read = await countQueries(() => publicMarketplaceItem(f.db, key));
      expect(read.result).toBeNull();
      expect(read.queries).toBe(0);
    }
  } finally {
    await f.close();
  }
});

test("46e8d6908f: item reads match the public grid across link changes, unlisting, feed overlap and workspace closure", async () => {
  const f = await setup();
  const { db, org } = f;
  const {
    marketplaceFeedRemote: feed,
    marketplaceListings: listings,
    marketplaceInstalls: installs,
    organizations,
  } = schema;
  try {
    const payload = { slug: "source", description: "public details", body: "a complete body" };
    const id = crypto.randomUUID();
    const common = { name: "Source", slug: "published", kind: "skill" as const, payload, version: 2 };
    await db.insert(feed).values({ ...common, id, publishedAt: new Date(), releaseHash: "fixture" });
    const [listing] = await db
      .insert(listings)
      .values({ ...common, orgId: org.id, installCount: 3 })
      .returning();
    if (!listing) throw Error("listing");
    const local = listingItemId(listing.id),
      remote = feedItemKey(id);
    await db
      .insert(installs)
      .values([local, remote, remote].map((itemKey) => ({ itemKey, orgId: org.id, kind: "skill" as const })));
    for (let mask = 0; mask < 64; mask++) {
      const open = !(mask & 33),
        visible = !!(mask & 2),
        submitted = !!(mask & 4),
        unlisted = !!(mask & 8),
        shareId = mask & 16 ? "shared" : null;
      await db
        .update(organizations)
        .set({
          standing: mask & 32 ? "suspended" : "active",
          deletionDueAt: mask & 1 ? new Date(Date.now() + 86400000) : null,
        })
        .where(eq(organizations.id, org.id));
      await db
        .update(listings)
        .set({
          shareId,
          visibility: visible ? "public" : "org",
          feedSubmission: submitted
            ? {
                id: "submission",
                state: "approved",
                itemId: id,
                version: 2,
                note: null,
                sentAt: "now",
                checkedAt: "now",
              }
            : null,
        })
        .where(eq(listings.id, listing.id));
      await db.update(feed).set({ unlisted }).where(eq(feed.id, id));
      const grid = await publicMarketplaceCatalog(db);
      for (const key of [local, remote]) {
        const included = key === local ? open && visible : !unlisted && !(open && visible && submitted);
        const card = grid.items.find((x) => x.id === key);
        expect(Boolean(card)).toBe(included);
        const read = await countQueries(() => publicMarketplaceItem(db, key));
        expect(Boolean(read.result)).toBe(included);
        if (included) {
          expect(read.result).toMatchObject({
            ...card,
            shareId: key === local ? shareId : null,
            installCount: key === local ? 3 : 2,
            skill: payload,
          });
          expect(card).not.toHaveProperty("skill");
          expect(card).not.toHaveProperty("shareId");
        }
        expect(read.queries).toBe(1);
      }
    }
  } finally {
    await f.close();
  }
});

test("the workspace keeps source metadata and one reference per bot for repeated bundled skills", async () => {
  const f = await setup();
  try {
    const { db, org, owner } = f;
    const skill = { name: "Índice", slug: "index", description: "A skill", body: "Use it" };
    const skillListing = {
      name: skill.name,
      kind: "skill" as const,
      slug: "listing-slug",
      payload: skill,
      orgId: org.id,
    };
    const [saved] = await db.insert(schema.marketplaceListings).values(skillListing).returning();
    if (!saved) throw Error("skill");
    const bots = Array.from({ length: 32 }, (_, i) => ({
      orgId: org.id,
      name: `Bot ${i}`,
      kind: "bot" as const,
      slug: `bot-${i}`,
      payload: {
        handle: `bot-${i}`,
        instructions: "instructions",
        knowledge: [],
        role: "role",
        appearance: null,
        skills: [skill, skill, skill],
      },
    }));
    const botRows = await db.insert(schema.marketplaceListings).values(bots).returning();
    for (const q of ["", "INDICE", "índice", "index"]) {
      const { skills, bots } = await listMarketplaceCatalog(db, owner.id, org.id, { q });
      const found = skills.find((s) => s.id === listingItemId(saved.id));
      expect(found?.description).toBe(skill.description);
      expect(found?.slug).toBe(skill.slug);
      expect(found?.usedByBots.map((b) => b.id).sort()).toEqual(botRows.map((b) => listingItemId(b.id)).sort());
      expect(bots.filter((b) => b.source === "listing")).toHaveLength(botRows.length);
    }
  } finally {
    await f.close();
  }
});

test("the SQL card projection agrees with item payload checks and omits the private fields of each source", async () => {
  const f = await setup();
  try {
    const { db, org } = f;
    const skill = { slug: "source", body: "complete text", description: "description" };
    const bot = {
      handle: "source",
      role: "test",
      instructions: "complete text",
      appearance: { color: "sky", eyes: "dots", accessory: "hat" },
      skills: [],
      knowledge: [],
    };
    const keys = new Map<string, boolean>();
    for (const kind of ["bot", "skill"] as const) {
      for (const payload of [skill, bot, { ...bot, appearance: null }]) {
        const id = crypto.randomUUID();
        const common = { id, slug: id, kind, name: id, payload, version: 4 };
        await db
          .insert(schema.marketplaceListings)
          .values({ ...common, orgId: org.id, visibility: "public", shareId: id });
        await db
          .insert(schema.marketplaceFeedRemote)
          .values({ ...common, publishedAt: new Date(), releaseHash: "fixture", shareId: id });
        for (const key of [listingItemId(id), feedItemKey(id)]) keys.set(key, "handle" in payload === (kind === "bot"));
      }
    }
    const grid = await publicMarketplaceCatalog(db);
    for (const [key, visible] of keys) {
      const card = grid.items.find((item) => item.id === key);
      const item = await publicMarketplaceItem(db, key);
      expect(!!card).toBe(visible);
      expect(!!item).toBe(visible);
      if (!item) continue;
      const { id, kind, name, summary, category, tags, authorName, installCount, bot } = item;
      expect(card).toEqual({
        id,
        kind,
        name,
        summary,
        category,
        tags,
        authorName,
        installCount,
        bot: bot ? { handle: bot.handle, role: bot.role, appearance: bot.appearance } : null,
      });
      expect(item.shareId).toBe(key.startsWith("listing-") ? name : null);
    }
  } finally {
    await f.close();
  }
});

test("marketplace labels preserve the first ten distinct safe prefixes on publication and feed reads", () => {
  for (const category of [...MARKETPLACE_CATEGORIES, " INVALID ", "", null]) {
    const input = category?.toUpperCase();
    const want = category && category !== " INVALID " ? category : "productivity";
    expect(want).toBe(normalizeCategory(input));
    for (const n of [31, 30, 32, 33, 0, 1, 29]) {
      const head = "A".repeat(n);
      const tags = [
        `${head}🚀`,
        `${head}  b`,
        `${head}\ud800x`,
        `${head}\udc00`,
        `${head}\0`,
        head.toLowerCase(),
        "  ",
        "İ",
        " É ",
        ...Array.from({ length: 15 }, (_, i) => String(i)),
      ];
      const expected = new Set<string>();
      for (const tag of tags) {
        const chars = Array.from(tag)
          .filter((c) => !/[\0\uD800-\uDFFF]/u.test(c))
          .join("")
          .trim()
          .toLowerCase();
        let prefix = "";
        for (const c of chars) {
          if (prefix.length + c.length > 32) break;
          prefix += c;
        }
        if (prefix.trim()) expected.add(prefix.trim());
      }
      const top = [...expected].slice(0, 10);
      expect(normalizeTags(tags)).toEqual(top);
      expect(normalizeTags(top)).toEqual(top);
      const feed = checkFeedContent(
        {
          kind: "skill",
          slug: "s",
          name: "N",
          tags: [3, null, ...tags],
          category: input,
          payload: { slug: "s", body: "x" },
        },
        { secrets: false },
      );
      expect(feed.tags).toEqual(top);
      expect(feed.category).toBe(want);
    }
  }
});
