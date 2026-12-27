import { bodyTones } from "@dougbot/ui/agent/engine";
import { LinearGradient } from "expo-linear-gradient";
import { memo, useMemo } from "react";
import { Text as RNText, StyleSheet } from "react-native";

const GRADIENT_START = { x: 0, y: 0 } as const;
const GRADIENT_END = { x: 0, y: 1 } as const;

/**
 * An integration app's mark (ADR 0251), as the web's and DougBot's `RoleMark`: the app's color in glass on a
 * person's tile shape (rounded square corner 30% of the side, never a role's circle), its initial in white.
 * Decorative: the app's name is always beside it.
 */
export const AppMark = memo(function AppMark({
  color,
  name,
  size = 34,
}: {
  color: string;
  name: string;
  size?: number;
}) {
  const colors = useMemo<[string, string]>(() => {
    const tones = bodyTones(color);
    return [tones[3] ?? color, tones[1] ?? color];
  }, [color]);
  const initial = [...name.trim()][0]?.toUpperCase() ?? "?";
  return (
    <LinearGradient
      colors={colors}
      start={GRADIENT_START}
      end={GRADIENT_END}
      style={[styles.tile, { width: size, height: size, borderRadius: size * 0.3 }]}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
    >
      <RNText allowFontScaling={false} style={[styles.initial, { fontSize: Math.round(size * 0.44) }]}>
        {initial}
      </RNText>
    </LinearGradient>
  );
});

const styles = StyleSheet.create({
  tile: {
    alignItems: "center",
    justifyContent: "center",
    overflow: "hidden",
    borderWidth: 1,
    borderColor: "rgba(255,255,255,0.28)",
  },
  initial: {
    color: "#ffffff",
    fontWeight: "600",
    textShadowColor: "rgba(0,0,0,0.22)",
    textShadowOffset: { width: 0, height: 1 },
    textShadowRadius: 0,
  },
});
