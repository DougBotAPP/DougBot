import type { TFunction } from "i18next";
import { tabBadge } from "@/lib/nav";
import type { SFSymbolName } from "@/ui/headerActions";
import type { TabGlyph } from "@/ui/tabGlyphs";

/**
 * The five places of the redesign (rule 3), in the bar's order, with their routes under `(tabs)`. Pure, so the order
 * and the badges are unit-tested. The route names stay what links already open (`/activity` is Decisões, `/reviews`
 * Revisão); Ferramentas is `/tools`. Each has its SF Symbol (iOS's tab bar; the selected one is its `.fill`) and our
 * glyph (Android's, docs/adr/doug-0070-native-chrome.md).
 */
export type Place = "chats" | "portal" | "decisions" | "review" | "tools";

export const PLACES: readonly { place: Place; route: string; sf: SFSymbolName; glyph: TabGlyph }[] = [
  { place: "chats", route: "(chats)", sf: "bubble.left.and.bubble.right", glyph: "chat" },
  { place: "portal", route: "portal", sf: "house", glyph: "portal" },
  { place: "decisions", route: "activity", sf: "checkmark.circle", glyph: "decisions" },
  { place: "review", route: "reviews", sf: "play.rectangle", glyph: "review" },
  { place: "tools", route: "tools", sf: "square.grid.2x2", glyph: "tools" },
];

/**
 * How a place shows in the bar. In the lab's shape (docs/adr/doug-0045-simple-mode.md, addendum 2026-11-26, §3) a
 * decision is made on its card in the conversation, so Decisões' place is Notificações: the bell, the history.
 */
export function placeLook(p: (typeof PLACES)[number], lab: boolean): { sf: SFSymbolName; glyph: TabGlyph } {
  return lab && p.place === "decisions" ? { sf: "bell", glyph: "bell" } : { sf: p.sf, glyph: p.glyph };
}

/** A place in the system's tab bar: its word, its badge (nothing at zero) and what a screen reader hears of it. */
export interface PlaceItem {
  key: string;
  label: string;
  badge?: string;
  a11y?: string;
}

/**
 * The bar's items: each place's word, its badge (what waits there) and what a screen reader hears of it. Portal is
 * there in every workspace: where the approval portal isn't this one's (`portalOn` false) it opens "Em breve", with no
 * badge.
 */
export function placeItems(t: TFunction, counts: Record<Place, number>, portalOn: boolean, lab = false): PlaceItem[] {
  return PLACES.map((p) => {
    const count = p.place === "portal" && !portalOn ? 0 : Math.max(0, Math.floor(counts[p.place] || 0));
    const label = lab && p.place === "decisions" ? t("notifications.title") : t(`mobile.vidro.place.${p.place}`);
    const badge = tabBadge(count);
    return {
      key: p.route,
      label,
      ...(badge ? { badge, a11y: t("mobile.vidro.waiting", { count }) } : {}),
    };
  });
}
