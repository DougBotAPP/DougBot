import { LinearGradient } from "expo-linear-gradient";
import { memo, type ReactNode } from "react";
import { type StyleProp, StyleSheet, View, type ViewStyle } from "react-native";
import { GLASS_END, GLASS_START, type GlassKind, glassBox, glassLook, litCorner } from "./glass-look";
import { PressRim } from "./motion/press";
import { useTheme } from "./theme";

export interface GlassCardProps {
  /** `card` by default: a panel, a widget, a tile, a decision row. */
  kind?: GlassKind;
  radius?: number;
  /** The lit top-left corner of the card that leads the screen (`.g.lit`). */
  lit?: boolean;
  style?: StyleProp<ViewStyle>;
  children?: ReactNode;
}

/**
 * Glass with no blur (docs/adr/doug-0057-redesign-vidro-celular.md): a translucent gradient fill and a rim drawn as a per-side
 * border, two native views and nothing composited per frame, so a list of them scrolls as plain views do. Real blur is
 * only on the bars and sheets (`Glass`).
 */
export const GlassCard = memo(function GlassCard({
  kind = "card",
  radius = 22,
  lit = false,
  style,
  children,
}: GlassCardProps) {
  const { scheme } = useTheme();
  const look = glassLook(scheme, kind);
  return (
    <View style={[glassBox(look, radius), style]}>
      <LinearGradient
        pointerEvents="none"
        colors={look.fill}
        locations={look.locations}
        start={GLASS_START}
        end={GLASS_END}
        style={StyleSheet.absoluteFill}
      />
      {lit ? (
        <LinearGradient
          pointerEvents="none"
          colors={litCorner(scheme)}
          start={{ x: 0, y: 0 }}
          end={{ x: 0.65, y: 0.7 }}
          style={StyleSheet.absoluteFill}
        />
      ) : null}
      {children}
      <PressRim radius={radius} scheme={scheme} />
    </View>
  );
});
