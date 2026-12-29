import type { AgentColorName } from "@dougbot/ui/agent/engine";
import { memo, useMemo } from "react";
import { type StyleProp, StyleSheet, View, type ViewStyle } from "react-native";
import { useAppInFront } from "@/ui/motion/light";
import { useTheme } from "@/ui/theme";
import { Animated, usePulse } from "./Dither";
import { MAX_PLAN_ITEMS, type PlanState } from "./math";

export interface PlanTrackProps {
  /** The agent (kept for the callers; the track is neutral). */
  color: AgentColorName;
  /** One segment per plan item (the first 48). */
  items: PlanState[];
  /** The box's height (default 10); the segments are a thin line centered in it. */
  height?: number;
  style?: StyleProp<ViewStyle>;
}

/** The segments' thickness and the gap between two. */
const LINE = 4;
const GAP = 2;

/**
 * A mission's plan as a segmented line: done segments in the identity's lime (the web's `PlanStrip`), the running one
 * pulsing lightly while the app is in front, the rest in the rail's tone. Decorative: the screen says the plan in words.
 */
export const PlanTrack = memo(function PlanTrack({ items, height = 10, style }: PlanTrackProps) {
  const { colors } = useTheme();
  const appActive = useAppInFront();
  const list = useMemo(() => items.slice(0, MAX_PLAN_ITEMS), [items]);
  const hasRun = useMemo(() => list.includes("run"), [list]);
  const pulse = usePulse(appActive && hasRun);
  const thickness = Math.min(LINE, height);
  const segBase = useMemo(() => ({ height: thickness, borderRadius: thickness / 2 }), [thickness]);
  const todoStyle = useMemo(() => [styles.seg, segBase, { backgroundColor: colors.line }], [segBase, colors.line]);
  const doneStyle = useMemo(() => [styles.seg, segBase, { backgroundColor: colors.green }], [segBase, colors.green]);
  return (
    <View
      style={[styles.track, { height }, style]}
      pointerEvents="none"
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
    >
      {list.map((state, i) =>
        state === "run" ? (
          // biome-ignore lint/suspicious/noArrayIndexKey: the plan's order is its identity
          <Animated.View key={i} style={[doneStyle, pulse]} />
        ) : (
          // biome-ignore lint/suspicious/noArrayIndexKey: the plan's order is its identity
          <View key={i} style={state === "todo" ? todoStyle : doneStyle} />
        ),
      )}
    </View>
  );
});

const styles = StyleSheet.create({
  track: { alignSelf: "stretch", flexDirection: "row", alignItems: "center", gap: GAP },
  seg: { flex: 1, minWidth: 1 },
});
