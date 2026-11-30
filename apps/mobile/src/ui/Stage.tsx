import { memo } from "react";
import { StyleSheet, View } from "react-native";
import { stageLook } from "./glass-look";
import { useTheme } from "./theme";

/**
 * The stage behind every screen of the redesign (rule 9, docs/adr/doug-0057-redesign-vidro-celular.md): flat OLED black
 * in dark (#070807), ice in light (#EEF0EC). One lightweight solid layer under everything, matching `origin/main` flat
 * card semantics without SVG radial gradients.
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
    />
  );
});

const styles = StyleSheet.create({
  fixed: { ...StyleSheet.absoluteFill },
});
