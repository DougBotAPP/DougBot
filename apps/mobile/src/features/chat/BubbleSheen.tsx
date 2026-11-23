import { LinearGradient } from "expo-linear-gradient";
import { memo } from "react";
import { StyleSheet } from "react-native";
import { GLASS_END, GLASS_START, type GlassLook } from "@/ui/glass-look";

/** The glass's sheen over a bubble's solid fill: one static gradient, under the words (`bubbleGlass`). */
export const BubbleSheen = memo(function BubbleSheen({ look }: { look: GlassLook }) {
  return (
    <LinearGradient
      pointerEvents="none"
      colors={look.fill}
      locations={look.locations}
      start={GLASS_START}
      end={GLASS_END}
      style={StyleSheet.absoluteFill}
    />
  );
});
