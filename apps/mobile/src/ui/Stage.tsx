import { LinearGradient } from "expo-linear-gradient";
import { memo } from "react";
import { StyleSheet, View } from "react-native";
import { stageLook } from "./glass-look";
import { useTheme } from "./theme";

/**
 * The stage behind every screen of the redesign (rule 9, docs/adr/doug-0057-redesign-vidro-celular.md): OLED black
 * in dark (#070807), ice in light (#EEF0EC), with a subtle ambient lime-green focal glow at the top-left behind header
 * and decisions glass and a subtle, non-invasive cool silver glow at the bottom-right behind the floating tab bar and
 * search glass. Rendered with corner-bounded native LinearGradient layers (zero Skia offscreen canvas, zero
 * animations, zero shared values, zero per-frame redraws).
 */
export const Stage = memo(function Stage() {
  const { scheme } = useTheme();
  const look = stageLook(scheme);
  return (
    <View
      pointerEvents="none"
      style={[styles.fixed, { backgroundColor: look.base }]}
      accessibilityElementsHidden
      importantForAccessibility="no"
    >
      <LinearGradient
        pointerEvents="none"
        colors={look.topLeftGreen.fallback}
        locations={[0, 0.45, 1]}
        start={{ x: 0, y: 0 }}
        end={{ x: 0.85, y: 0.9 }}
        style={styles.topLeftGlow}
      />
      <LinearGradient
        pointerEvents="none"
        colors={look.bottomRightSilver.fallback}
        locations={[0, 0.45, 1]}
        start={{ x: 1, y: 1 }}
        end={{ x: 0.22, y: 0 }}
        style={styles.bottomRightGlow}
      />
    </View>
  );
});

const styles = StyleSheet.create({
  fixed: { ...StyleSheet.absoluteFill },
  topLeftGlow: { position: "absolute", top: 0, left: 0, width: "86%", height: "38%" },
  bottomRightGlow: { position: "absolute", bottom: 0, right: 0, width: "74%", height: "36%" },
});
