import { TAB_PILL_SPRING, tabPillX } from "@dougbot/ui/motion/micro";
import { LinearGradient } from "expo-linear-gradient";
import { useEffect } from "react";
import { StyleSheet } from "react-native";
import Animated, { useAnimatedStyle, useSharedValue, withSpring, withTiming } from "react-native-reanimated";
import { GLASS_END, GLASS_START, glassLook } from "../glass-look";
import { useReducedMotion, useTheme } from "../theme";

/**
 * The chosen tab's clear-glass pill, one for the whole bar, sliding to the tab on a spring (docs/adr/doug-0053-
 * animations.md) instead of jumping: the place you go is seen as a move. It stands where the chosen tab is on the
 * first frame (no slide in from the side). Reduced motion: it fades across instead.
 */
export function TabPill({ index, count, width }: { index: number; count: number; width: number }) {
  const { scheme } = useTheme();
  const reduced = useReducedMotion();
  const clear = glassLook(scheme, "clear");
  const x = useSharedValue(tabPillX(index, count, width));
  const seen = useSharedValue(1);
  const placed = useSharedValue(width > 0);
  useEffect(() => {
    const to = tabPillX(index, count, width);
    if (width <= 0) return;
    if (!placed.value || reduced) {
      if (placed.value && reduced) {
        seen.value = 0;
        seen.value = withTiming(1, { duration: 160 });
      }
      x.value = to;
      placed.value = true;
      return;
    }
    x.value = withSpring(to, TAB_PILL_SPRING);
  }, [index, count, width, reduced, x, seen, placed]);
  const style = useAnimatedStyle(() => ({ opacity: seen.value, transform: [{ translateX: x.value }] }));
  if (width <= 0 || count <= 0) return null;
  return (
    <Animated.View
      pointerEvents="none"
      style={[styles.pill, { width: width / count, ...clear.rim, borderWidth: clear.rimWidth }, style]}
    >
      <LinearGradient
        colors={clear.fill}
        locations={clear.locations}
        start={GLASS_START}
        end={GLASS_END}
        style={StyleSheet.absoluteFill}
      />
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  pill: { position: "absolute", left: 6, top: 6, bottom: 6, borderRadius: 26, overflow: "hidden" },
});
