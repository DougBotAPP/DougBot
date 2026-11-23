import type { TFunction } from "i18next";
import type { PlaceGlyph, TabBarItem } from "@/ui/FloatingTabBar";

/**
 * The five places of the redesign (rule 3), in the bar's order, with their routes under `(tabs)`. Pure, so the order
 * and the dots are unit-tested. The route names stay what links already open (`/activity` is Decisões, `/reviews`
 * Revisão); Ferramentas is new (`/tools`).
 */
export type Place = "chats" | "portal" | "decisions" | "review" | "tools";

export const PLACES: readonly { place: Place; route: string; glyph: PlaceGlyph }[] = [
  { place: "chats", route: "(chats)", glyph: "chat" },
  { place: "portal", route: "portal", glyph: "portal" },
  { place: "decisions", route: "activity", glyph: "decisions" },
  { place: "review", route: "reviews", glyph: "review" },
  { place: "tools", route: "tools", glyph: "tools" },
];

/**
 * The bar's items: each place's word, its dot (something waits) and what a screen reader hears of it. Portal is there
 * in every workspace: where the approval portal isn't this one's (`portalOn` false) it opens "Em breve", with no dot.
 */
export function placeItems(t: TFunction, counts: Record<Place, number>, portalOn: boolean): TabBarItem[] {
  return PLACES.map((p) => {
    const count = p.place === "portal" && !portalOn ? 0 : Math.max(0, Math.floor(counts[p.place] || 0));
    const label = t(`mobile.vidro.place.${p.place}`);
    return {
      key: p.route,
      label,
      glyph: p.glyph,
      dot: count > 0,
      ...(count > 0 ? { a11y: t("mobile.vidro.waiting", { count }) } : {}),
    };
  });
}
