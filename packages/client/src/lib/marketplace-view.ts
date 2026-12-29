import type { MarketplaceBotView, MarketplaceOperationView, MarketplaceSkillView } from "../marketplace/types";

/** What the search reads of an item, as the server's own search does. The web and the phone read the Marketplace alike. */
type Item = MarketplaceBotView | MarketplaceSkillView | MarketplaceOperationView;

/** Every word of the query in the text, ignoring case and accents: the kit's `matchesWords`, which this package can't import. */
const fold = (s: string) => s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

const textOf = (item: Item) =>
  [
    item.name,
    item.slug,
    item.summary,
    item.description,
    item.category,
    ...item.tags,
    ...("handle" in item ? [item.handle, item.role, ...item.skills.flatMap((s) => [s.name, s.slug])] : []),
    ...("members" in item ? item.members.flatMap((m) => [m.title, m.role, ...m.skills.map((s) => s.name)]) : []),
  ].join(" ");

const foldedCache = new WeakMap<object, string>();
function foldedOf(item: Item): string {
  const cached = foldedCache.get(item);
  if (cached !== undefined) return cached;
  const hay = fold(textOf(item));
  foldedCache.set(item, hay);
  return hay;
}

export const searchItems = <T extends Item>(items: T[], query: string): T[] => {
  const trimmed = query.trim();
  if (!trimmed) return items;
  const words = fold(trimmed).split(/\s+/);
  return items.filter((item) => {
    const hay = foldedOf(item);
    for (let i = 0; i < words.length; i++) {
      if (!hay.includes(words[i] as string)) return false;
    }
    return true;
  });
};

/** The handle an operation's member would get, as the server makes it (`projectSlug` in the engine). */
export function handleExample(project: string, key: string) {
  const plain = project
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  let slug = plain;
  if (plain.length > 19) {
    const cut = plain.slice(0, 19);
    const atWord = cut.lastIndexOf("-");
    slug = (atWord >= 4 ? cut.slice(0, atWord) : cut).replace(/-+$/, "");
  }
  return `${slug || "proj"}-${key}`;
}
