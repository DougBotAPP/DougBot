import { LinearGradient } from "expo-linear-gradient";
import { memo } from "react";
import { StyleSheet, View } from "react-native";
import { stageLook } from "./glass-look";
import { useTheme } from "./theme";

/**
 * The stage behind the tab roots (rule 9 of the redesign): near black with a faint silver light from the top in dark,
 * ice and silver in light, a faint touch of green at the top right. Two static gradients, drawn once.
 */
export const Stage = memo(function Stage() {
  const { scheme } = useTheme();
  const look = stageLook(scheme);
  return (
    <View
      pointerEvents="none"
      style={[StyleSheet.absoluteFill, { backgroundColor: look.base }]}
      accessibilityElementsHidden
      importantForAccessibility="no"
    >
      <LinearGradient
        colors={look.light}
        locations={[0, 0.35, 0.7]}
        start={{ x: 0, y: 0 }}
        end={{ x: 0.55, y: 1 }}
        style={StyleSheet.absoluteFill}
      />
      <LinearGradient
        colors={look.touch}
        start={{ x: 1, y: 0 }}
        end={{ x: 0.45, y: 0.4 }}
        style={StyleSheet.absoluteFill}
      />
    </View>
  );
});
