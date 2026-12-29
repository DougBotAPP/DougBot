import { memo, type ReactNode, useContext } from "react";
import { type StyleProp, View, type ViewStyle } from "react-native";
import { type GlassKind, glassBox, glassLook } from "./glass-look";
import { PressDepth, PressRim } from "./motion/press";
import { SIMPLE_LAYOUT, useSimpleMode } from "./simple-mode";
import { useTheme } from "./theme";

export interface GlassCardProps {
  /** `card` by default: a panel, a widget, a tile, a decision row. */
  kind?: GlassKind;
  radius?: number;
  /** Kept for callers: the card that leads the screen once had a lit corner; the flat surface has none. */
  lit?: boolean;
  style?: StyleProp<ViewStyle>;
  children?: ReactNode;
}

/**
 * A card of the redesign, flat (docs/adr/doug-0070-native-chrome.md, §5): one light, solid surface and one subtle
 * silver edge, a single native view, as the system's own grouped surfaces. No gradient, no blur, no box shadow, so a
 * list of them scrolls as plain views do.
 */
export const GlassCard = memo(function GlassCard({ kind = "card", radius = 22, style, children }: GlassCardProps) {
  const { scheme, colors } = useTheme();
  const simple = useSimpleMode();
  const pressDepth = useContext(PressDepth);
  const look = glassLook(scheme, kind, simple, colors);
  return (
    <View
      style={[
        glassBox(look, radius),
        { backgroundColor: look.solid },
        style,
        simple && { backgroundColor: look.solid, borderRadius: Math.min(radius, SIMPLE_LAYOUT.cardRadius) },
      ]}
    >
      {children}
      {simple || !pressDepth ? null : <PressRim radius={radius} scheme={scheme} />}
    </View>
  );
});
