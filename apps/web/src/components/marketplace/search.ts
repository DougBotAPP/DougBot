import type { MarketplaceBotView, MarketplaceSkillView } from "@dougbot/client";
import { matchesWords } from "@dougbot/ui";

/** What the search reads of an item, as the server's own search does. */
const textOf = (item: MarketplaceBotView | MarketplaceSkillView) =>
  [
    item.name,
    item.slug,
    item.summary,
    item.description,
    item.category,
    ...item.tags,
    ...("handle" in item ? [item.handle, item.role, ...item.skills.flatMap((s) => [s.name, s.slug])] : []),
  ].join(" ");

export const searchItems = <T extends MarketplaceBotView | MarketplaceSkillView>(items: T[], query: string): T[] =>
  query.trim() ? items.filter((item) => matchesWords(textOf(item), query)) : items;
