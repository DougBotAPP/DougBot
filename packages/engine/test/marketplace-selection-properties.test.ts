import { expect, test } from "bun:test";
import { builtinCards, builtinItem, builtinOperation, catalogForLocale } from "../src/marketplace/catalog";

test("every curated lookup and public card matches its catalog position and owns its nested data", () => {
  for (const locale of ["pt-BR", "PT", "en", "es", undefined, null]) {
    const catalog = catalogForLocale(locale);
    const expected = structuredClone(catalog);
    const { bots, skills, operations } = catalog;
    const all = [...bots, ...skills];
    expect(new Set([...all, ...operations].map((x) => x.id)).size).toBe(all.length + operations.length);
    const cards = builtinCards(locale);
    expect(cards).toEqual(
      all.map(({ id, name, summary, category, tags, authorName, ...fields }) => {
        const bot =
          "handle" in fields ? { handle: fields.handle, role: fields.role, appearance: fields.appearance } : null;
        return { id, name, summary, category, tags, authorName, bot, kind: bot ? "bot" : "skill", installCount: 0 };
      }),
    );
    const originalCards = structuredClone(cards);
    for (const card of cards) {
      card.tags.push("changed");
      if (card.bot?.appearance) card.bot.appearance.color = "changed";
    }
    for (const entry of all) {
      const item = builtinItem(entry.id, locale);
      const reviewFirst = operations.some((op) => op.guide && op.members.some((m) => m.botId === entry.id));
      const target = "handle" in entry ? { ...entry, reviewFirst } : entry;
      expect(item).toEqual(target);
      if (!item) throw Error(entry.id);
      item.tags.length = 0;
      if ("handle" in item) {
        item.appearance.color = item.appearance.color === "rose" ? "sky" : "rose";
        item.skillSlugs.push("changed");
        for (const k of item.knowledge) k.content = "";
        for (const s of item.skills) s.body = "";
      }
      expect(builtinItem(entry.id, locale)).toEqual(target);
    }
    for (const op of operations) {
      const found = builtinOperation(op.id, catalog.locale);
      expect(found).toEqual(op);
      if (!found) throw Error(op.id);
      found.tags.length = found.connectors.length = 0;
      for (const member of found.members) {
        member.title = "";
        for (const r of member.routines) r.prompt = "";
      }
      if (found.guide)
        for (const parts of [found.guide.indicators, found.guide.examples, found.guide.checklist])
          parts.push("changed");
      expect(builtinOperation(op.id, catalog.locale)).toEqual(op);
    }
    for (const id of ["", "builtin-operation-unknown", "constructor", "__proto__"]) {
      expect(builtinItem(id, locale)).toBeUndefined();
      expect(builtinOperation(id, catalog.locale)).toBeUndefined();
    }
    expect(builtinCards(locale)).toEqual(originalCards);
    expect(catalog).toEqual(expected);
    expect(catalogForLocale(locale)).toEqual(expected);
  }
});
