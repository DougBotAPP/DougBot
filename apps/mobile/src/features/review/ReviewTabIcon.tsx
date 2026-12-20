import { Icon } from "@/ui";
import { TabGlyphSvg } from "@/ui/TabGlyphSvg";

export function ReviewTabIcon({ decisions, color }: { decisions: boolean; color: string }) {
  return decisions ? (
    <Icon name="checkc" size={18} color={color} />
  ) : (
    <TabGlyphSvg glyph="review" selected={false} color={color} size={18} />
  );
}
