import { LinearGradient } from "expo-linear-gradient";
import { memo, useEffect, useState } from "react";
import { type StyleProp, StyleSheet, View, type ViewStyle } from "react-native";
import Animated, {
  cancelAnimation,
  Easing,
  useAnimatedStyle,
  useSharedValue,
  withRepeat,
  withTiming,
} from "react-native-reanimated";
import { useAppActive } from "@/lib/useAppActive";
import { bottomEdgeGlowLook } from "../glass-look";
import { useTheme } from "../theme";
import {
  BOTTOM_GLOW_HALF_MS,
  BOTTOM_GLOW_HALO_H,
  BOTTOM_GLOW_LINE_H,
  BOTTOM_GLOW_LOCATIONS,
  bottomEdgeBeamGeometry,
} from "./header-polish";
import { useStillMotion } from "./still";

export interface BottomEdgeGlowProps {
  /** Fraction of width kept clear on each end so the gradient line stays away from rounded corners (default 0.1). */
  insetFraction?: number;
  /** External pause flag (e.g. when a host navigator loses focus outside a `LivePause` provider). */
  paused?: boolean;
  /** Optional container width; when omitted, measured once via `onLayout`. */
  width?: number;
  style?: StyleProp<ViewStyle>;
}

const HORIZONTAL_START = { x: 0, y: 0.5 } as const;
const HORIZONTAL_END = { x: 1, y: 0.5 } as const;

/**
 * Thin green gradient line ONLY on a surface's bottom edge, slowly travelling left↔right (~5 s cycle, ease-in-out),
 * with a soft multi-tier green halo underneath (stacked gradients only, no offscreen shadow layers or JS timers).
 *
 * Runs purely on the UI thread via Reanimated `translateX`. Automatically pauses when the screen is not focused
 * (`LivePause` or `paused` prop) or when the app is backgrounded (`useAppActive`), and stays static centered when
 * Reduce Motion is enabled.
 */
export const BottomEdgeGlow = memo(function BottomEdgeGlow({
  insetFraction = 0.1,
  paused = false,
  width: fixedWidth,
  style,
}: BottomEdgeGlowProps) {
  const { scheme } = useTheme();
  const appActive = useAppActive();
  const still = useStillMotion(paused || !appActive);
  const [measured, setMeasured] = useState(0);
  const width = fixedWidth !== undefined && Number.isFinite(fixedWidth) && fixedWidth > 0 ? fixedWidth : measured;
  const geom = bottomEdgeBeamGeometry(width, insetFraction);
  const look = bottomEdgeGlowLook(scheme);

  const progress = useSharedValue(0.5);
  useEffect(() => {
    if (still || geom.trackWidth <= 0) {
      cancelAnimation(progress);
      progress.value = 0.5;
      return;
    }
    progress.value = 0;
    progress.value = withRepeat(
      withTiming(1, { duration: BOTTOM_GLOW_HALF_MS, easing: Easing.inOut(Easing.sin) }),
      -1,
      true,
    );
    return () => cancelAnimation(progress);
  }, [still, geom.trackWidth, progress]);

  const startX = geom.startX;
  const travel = geom.travel;
  const beamStyle = useAnimatedStyle(() => {
    const x = startX + progress.value * travel;
    return {
      transform: [{ translateX: Number.isFinite(x) ? x : 0 }],
    };
  });

  return (
    <View
      pointerEvents="none"
      onLayout={
        fixedWidth === undefined
          ? (e) => {
              const w = e.nativeEvent.layout.width;
              if (Number.isFinite(w) && w > 0 && Math.abs(w - measured) > 0.5) setMeasured(w);
            }
          : undefined
      }
      style={[styles.host, style]}
    >
      {geom.trackWidth > 0 && geom.beamWidth > 0 ? (
        <View style={[styles.track, { left: geom.insetX, width: geom.trackWidth }]}>
          <Animated.View style={[styles.beam, { width: geom.beamWidth }, beamStyle]}>
            {/* Faint green halo under the bottom edge (stacked horizontal fades, zero offscreen shadow layers). */}
            <LinearGradient
              colors={look.haloFar}
              locations={BOTTOM_GLOW_LOCATIONS}
              start={HORIZONTAL_START}
              end={HORIZONTAL_END}
              style={styles.haloFar}
            />
            <LinearGradient
              colors={look.haloMid}
              locations={BOTTOM_GLOW_LOCATIONS}
              start={HORIZONTAL_START}
              end={HORIZONTAL_END}
              style={styles.haloMid}
            />
            <LinearGradient
              colors={look.haloNear}
              locations={BOTTOM_GLOW_LOCATIONS}
              start={HORIZONTAL_START}
              end={HORIZONTAL_END}
              style={styles.haloNear}
            />
            {/* The crisp 1.5 pt green gradient line along the bottom edge itself. */}
            <LinearGradient
              colors={look.line}
              locations={BOTTOM_GLOW_LOCATIONS}
              start={HORIZONTAL_START}
              end={HORIZONTAL_END}
              style={styles.line}
            />
          </Animated.View>
        </View>
      ) : null}
    </View>
  );
});

const TOTAL_H = BOTTOM_GLOW_LINE_H + BOTTOM_GLOW_HALO_H;

const styles = StyleSheet.create({
  host: { height: TOTAL_H },
  track: { position: "absolute", top: 0, height: TOTAL_H, overflow: "hidden" },
  beam: { position: "absolute", top: 0, left: 0, height: TOTAL_H },
  line: { position: "absolute", top: 0, left: 0, right: 0, height: BOTTOM_GLOW_LINE_H, borderRadius: 1 },
  haloNear: { position: "absolute", top: BOTTOM_GLOW_LINE_H, left: 0, right: 0, height: 2.5 },
  haloMid: { position: "absolute", top: BOTTOM_GLOW_LINE_H, left: 0, right: 0, height: 5.5 },
  haloFar: { position: "absolute", top: BOTTOM_GLOW_LINE_H, left: 0, right: 0, height: BOTTOM_GLOW_HALO_H },
});
