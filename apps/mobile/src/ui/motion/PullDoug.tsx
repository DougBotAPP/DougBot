import type { DougFaceName } from "@dougbot/ui/motion/doug-face";
import {
  HOP_MS,
  holdsOpen,
  PULL_DONE_MS,
  PULL_HEAD,
  type PullPhase,
  pullPhase,
  pullPose,
} from "@dougbot/ui/motion/pull";
import { cloneElement, type ReactElement, useEffect, useRef, useState } from "react";
import { Platform, type RefreshControlProps, StyleSheet, View } from "react-native";
import Animated, {
  Easing,
  type SharedValue,
  useAnimatedStyle,
  useDerivedValue,
  useFrameCallback,
  useSharedValue,
  withSequence,
  withTiming,
} from "react-native-reanimated";
import { useReducedMotion, useTheme } from "../theme";
import { DougFace } from "./DougFace";

/** Where he is drawn: iOS, where a pull opens a gap over the list. Android's list doesn't move: its wheel stays. */
export const PULL_WITH_DOUG = Platform.OS === "ios";

/** The lime the system's wheel takes where it stays (Android), on the stage's dark glass. */
const WHEEL = { dark: { tint: "#C5FF52", disc: "#1A1C1A" }, light: { tint: "#3F8500", disc: "#FFFFFF" } };

/**
 * A screen's refresh control with the Doug in it: on iOS the wheel goes clear (he stands in for it) and the list stays
 * open for his smile once the reload ends; on Android the system's wheel stays, in the brand's lime. Returns the
 * control to give the scroll view and what `PullDoug` needs.
 */
export function useDougRefresh(control: ReactElement<RefreshControlProps> | undefined) {
  const { scheme } = useTheme();
  const refreshing = control?.props.refreshing ?? false;
  const [doneAt, setDoneAt] = useState<number | null>(null);
  const was = useRef(refreshing);
  useEffect(() => {
    if (was.current && !refreshing && PULL_WITH_DOUG) {
      setDoneAt(Date.now());
      const t = setTimeout(() => setDoneAt(null), PULL_DONE_MS);
      was.current = refreshing;
      return () => clearTimeout(t);
    }
    if (refreshing) setDoneAt(null);
    was.current = refreshing;
  }, [refreshing]);
  const doneAgo = doneAt === null ? null : Date.now() - doneAt;
  const held = holdsOpen(refreshing, doneAgo, PULL_WITH_DOUG);
  const wheel = WHEEL[scheme === "dark" ? "dark" : "light"];
  const refreshControl = control
    ? cloneElement(control, {
        refreshing: held,
        ...(PULL_WITH_DOUG
          ? { tintColor: "transparent" }
          : { colors: [wheel.tint], progressBackgroundColor: wheel.disc, tintColor: wheel.tint }),
      })
    : undefined;
  return { refreshControl, refreshing, done: doneAt !== null };
}

/**
 * The Doug in the gap a pull opens over a list (docs/adr/doug-0060-animations.md): he rises from behind the list's
 * top edge in step with the finger, his eyes opening wider and looking up; past the threshold he is up, surprised,
 * and hops when the reload catches; reloading he looks left and right, bobbing; done, he smiles and slides back down
 * as the list closes. All of it from the scroll's offset on the UI thread. Reduced motion: he fades in and out, still.
 *
 * `y` is the list's scroll offset (negative while pulled); `top` the gap's top on screen (under the fixed header).
 */
export function PullDoug({
  y,
  top,
  refreshing,
  done,
}: {
  y: SharedValue<number>;
  top: number;
  refreshing: boolean;
  done: boolean;
}) {
  const reduced = useReducedMotion();
  const on = useSharedValue(refreshing);
  const finished = useSharedValue(done);
  const clock = useSharedValue(0);
  const hopY = useSharedValue(0);
  useEffect(() => {
    on.value = refreshing;
    clock.value = 0;
    // The pull caught: a little hop (the light tap is the refresh's own, `usePullRefresh`).
    if (refreshing && !reduced) {
      hopY.value = withSequence(
        withTiming(-7, { duration: HOP_MS / 2, easing: Easing.out(Easing.quad) }),
        withTiming(0, { duration: HOP_MS / 2, easing: Easing.in(Easing.quad) }),
      );
    }
  }, [refreshing, reduced, on, clock, hopY]);
  useEffect(() => {
    finished.value = done;
    if (done) clock.value = 0;
  }, [done, finished, clock]);
  // The clock runs only while it reloads or smiles: a pull alone needs nothing but the offset.
  useFrameCallback(
    (frame) => {
      clock.value += frame.timeSincePreviousFrame ?? 16;
    },
    PULL_WITH_DOUG && (refreshing || done) && !reduced,
  );

  const depth = useDerivedValue(() => (y.value < 0 ? -y.value : 0));
  const phase = useDerivedValue<PullPhase>(() =>
    on.value ? "refreshing" : finished.value ? "done" : pullPhase(depth.value, false, null),
  );
  const pose = useDerivedValue(() => pullPose(phase.value, depth.value, clock.value, reduced));
  const face = useDerivedValue<DougFaceName>(() => pose.value.face);
  const lookX = useDerivedValue(() => pose.value.lookX);
  const lookY = useDerivedValue(() => pose.value.lookY);
  const open = useDerivedValue(() => pose.value.open);

  // The gap: as tall as the pull, its bottom the list's edge; he is anchored there and rises out of it.
  const gap = useAnimatedStyle(() => ({ height: Math.min(depth.value, 160) }));
  const head = useAnimatedStyle(() => ({
    opacity: pose.value.opacity,
    transform: [{ translateY: (1 - pose.value.rise) * (PULL_HEAD + SINK) + pose.value.bob + hopY.value }],
  }));
  if (!PULL_WITH_DOUG) return null;
  return (
    <Animated.View pointerEvents="none" style={[styles.gap, { top }, gap]}>
      <View style={styles.bottom}>
        <Animated.View style={head}>
          <DougFace size={PULL_HEAD} art="head" alive={false} drive={{ face, lookX, lookY, open }} />
        </Animated.View>
      </View>
    </Animated.View>
  );
}

/** How far his chin stays under the edge when he is all the way up (he peeks, he doesn't climb out). */
const SINK = 6;

const styles = StyleSheet.create({
  gap: { position: "absolute", left: 0, right: 0, overflow: "hidden" },
  bottom: { position: "absolute", left: 0, right: 0, bottom: -SINK, alignItems: "center" },
});
