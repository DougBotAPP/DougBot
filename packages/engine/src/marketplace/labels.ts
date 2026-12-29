import { cutText, pgSafeText } from "@dougbot/tokens/text";
import { MARKETPLACE_CATEGORIES, type MarketplaceCategory } from "./types";

const categories = new Set<string>(MARKETPLACE_CATEGORIES);
export function normalizeCategory(raw?: unknown): MarketplaceCategory {
  const clean = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  return categories.has(clean) ? (clean as MarketplaceCategory) : "productivity";
}

export function normalizeTags(raw?: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const tags = new Set<string>();
  for (const tag of raw) {
    if (typeof tag !== "string") continue;
    const clean = cutText(pgSafeText(tag).trim().toLowerCase(), 32).trimEnd();
    if (clean) tags.add(clean);
    if (tags.size === 10) break;
  }
  return [...tags];
}
