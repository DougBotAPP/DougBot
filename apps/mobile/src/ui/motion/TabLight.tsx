import { TAB_LIGHT, tabLightCenter } from "@dougbot/ui/motion/micro";
import { useEffect } from "react";
import { StyleSheet, View } from "react-native";
import Animated, { useAnimatedStyle, useSharedValue, withSpring, withTiming } from "react-native-reanimated";
import Svg, { Defs, Ellipse, RadialGradient, Stop } from "react-native-svg";
import { useReducedMotion } from "../theme";

/**
 * The chosen tab's light (docs/adr/doug-0060-animations.md, addendum 2026-11-24): a short line on the bar's top edge
 * over the tab, a soft round glow around it (a radial gradient, no edge anywhere: it spills a little over the bar's
 * top and fades into the glass below). Its two ends ride two springs, the front one quick and the
 * back one slow, so it stretches toward the tab it goes to and gathers there. It stands where the chosen tab is on the
 * first frame (no slide in from the side). Reduced motion: it fades across instead. `top` is how far above the row the
 * bar's top edge is.
 */
export function TabLight({
  index,
  count,
  width,
  top,
  color,
}: {
  index: number;
  count: number;
  width: number;
  top: number;
  color: string;
}) {
  const reduced = useReducedMotion();
  const half = TAB_LIGHT.width / 2;
  const start = tabLightCenter(index, count, width);
  const left = useSharedValue(start - half);
  const right = useSharedValue(start + half);
  const seen = useSharedValue(1);
  const placed = useSharedValue(width > 0);
  useEffect(() => {
    if (width <= 0 || count <= 0) return;
    const to = tabLightCenter(index, count, width);
    if (!placed.value || reduced) {
      if (placed.value && reduced) {
        seen.value = 0;
        seen.value = withTiming(1, { duration: 160 });
      }
      left.value = to - half;
      right.value = to + half;
      placed.value = true;
      return;
    }
    const rightward = to > (left.value + right.value) / 2;
    left.value = withSpring(to - half, rightward ? TAB_LIGHT.trail : TAB_LIGHT.lead);
    right.value = withSpring(to + half, rightward ? TAB_LIGHT.lead : TAB_LIGHT.trail);
  }, [index, count, width, reduced, half, left, right, seen, placed]);
  // Transform only: the line is drawn at its resting width and stretched, the glow follows its middle.
  const line = useAnimatedStyle(() => ({
    opacity: seen.value,
    transform: [
      { translateX: (left.value + right.value) / 2 - half },
      { scaleX: Math.max(0.4, (right.value - left.value) / TAB_LIGHT.width) },
    ],
  }));
  const glow = useAnimatedStyle(() => ({
    opacity: seen.value,
    transform: [{ translateX: (left.value + right.value) / 2 - TAB_LIGHT.glow / 2 }],
  }));
  if (width <= 0 || count <= 0) return null;
  return (
    <View pointerEvents="none" style={[styles.host, { top: -top }]}>
      <Animated.View style={[styles.glow, glow]}>
        <Svg width={TAB_LIGHT.glow} height={GLOW_H}>
          <Defs>
            <RadialGradient id="tab-light" cx="50%" cy="50%" rx="50%" ry="50%">
              <Stop offset="0" stopColor={color} stopOpacity={0.62} />
              <Stop offset="0.35" stopColor={color} stopOpacity={0.3} />
              <Stop offset="0.7" stopColor={color} stopOpacity={0.09} />
              <Stop offset="1" stopColor={color} stopOpacity={0} />
            </RadialGradient>
          </Defs>
          <Ellipse
            cx={TAB_LIGHT.glow / 2}
            cy={GLOW_H / 2}
            rx={TAB_LIGHT.glow / 2}
            ry={GLOW_H / 2}
            fill="url(#tab-light)"
          />
        </Svg>
      </Animated.View>
      <Animated.View style={[styles.line, { backgroundColor: color, shadowColor: color }, line]} />
    </View>
  );
}

/** The glow's size, and how far under the line its heart sits: a little spills over the bar's top, most falls on the glass. */
const GLOW_H = 72;
const GLOW_DROP = 8;

const styles = StyleSheet.create({
  host: { position: "absolute", left: 0, right: 0, height: 34 },
  line: {
    position: "absolute",
    top: 0,
    left: 0,
    width: TAB_LIGHT.width,
    height: 3,
    borderBottomLeftRadius: 2,
    borderBottomRightRadius: 2,
    shadowOpacity: 0.9,
    shadowRadius: 6,
    shadowOffset: { width: 0, height: 1 },
  },
  glow: { position: "absolute", top: 1.5 + GLOW_DROP - GLOW_H / 2, left: 0, width: TAB_LIGHT.glow, height: GLOW_H },
});
