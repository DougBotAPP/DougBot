import { type ReactElement, type ReactNode, useCallback, useEffect, useMemo, useRef } from "react";
import { Dimensions, type LayoutChangeEvent, Platform, StyleSheet, View } from "react-native";
import {
  GestureDetector,
  GestureStateManager,
  type PanGestureConfig,
  usePanGesture,
} from "react-native-gesture-handler";
import Animated, {
  Easing,
  ReduceMotion,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
  withTiming,
} from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import { haptics } from "@/ui/haptics";
import { useLightMotion } from "@/ui/motion/light";
import { goBack } from "@/ui/navigation";
import {
  COMMIT_DISTANCE_RATIO,
  EDGE_ZONE_PX,
  shouldCommitSwipeBack,
  swipeBackProgress,
  swipeBackScrimOpacity,
} from "./swipe-back-logic";

/** How far a finger moves right before the page follows it, in points. */
const START_DX = 10;
/** A drag counts as sideways only while its horizontal travel beats the vertical one by this much. */
const SIDEWAYS_RATIO = 1.2;
/** How long the screen waits after going back before putting the page in place again, if it is still there. */
const RESET_AFTER_MS = 400;
/** The width of the shadow drawn along the page's left edge while it slides. */
const EDGE_SHADOW_W = 12;

/**
 * Android's edge swipe back (the iPhone's interactive pop): a drag that starts within `EDGE_ZONE_PX` of the left edge
 * and goes right carries the page with the finger, dimming what it uncovers, and letting go past the threshold or with
 * a flick goes back. Any other touch (a vertical scroll, a row swiped either way, a drag that starts further in) fails
 * the gesture at once and stays the content's own. On iOS, or when `enabled` is false, it is only its children.
 */
export function SwipeBackHost({ enabled = true, children }: { enabled?: boolean; children: ReactElement | ReactNode }) {
  if (Platform.OS !== "android" || !enabled) return <>{children}</>;
  return <AndroidSwipeBack>{children}</AndroidSwipeBack>;
}

function AndroidSwipeBack({ children }: { children: ReactElement | ReactNode }) {
  const widthSv = useSharedValue(Dimensions.get("window").width);
  const light = useLightMotion();
  const tx = useSharedValue(0);
  const start = useSharedValue({ x: 0, y: 0 });
  const crossed = useSharedValue(false);
  const fired = useSharedValue(false);
  const mounted = useRef(true);
  const resetTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const onHostLayout = useCallback(
    (e: LayoutChangeEvent) => {
      const next = e.nativeEvent.layout.width;
      if (Number.isFinite(next) && next > 0 && next !== widthSv.value) widthSv.value = next;
    },
    [widthSv],
  );

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (resetTimer.current) clearTimeout(resetTimer.current);
    };
  }, []);

  // Back to the screen underneath; if this page is still on screen a moment later (nothing to go back to), it slides
  // into place again instead of staying pushed off to the side.
  const handleBack = useCallback(() => {
    goBack();
    if (resetTimer.current) clearTimeout(resetTimer.current);
    resetTimer.current = setTimeout(() => {
      if (!mounted.current) return;
      tx.value = 0;
      fired.value = false;
    }, RESET_AFTER_MS);
  }, [tx, fired]);

  const config = useMemo<PanGestureConfig>(
    () => ({
      manualActivation: true,
      onTouchesDown: (event) => {
        "worklet";
        const touch = event.allTouches[0];
        if (!touch || event.allTouches.length > 1 || fired.value || !(touch.x <= EDGE_ZONE_PX)) {
          GestureStateManager.fail(event.handlerTag);
          return;
        }
        start.value = { x: touch.absoluteX, y: touch.absoluteY };
        crossed.value = false;
      },
      onTouchesMove: (event) => {
        "worklet";
        const touch = event.allTouches[0];
        if (!touch) return;
        const dx = touch.absoluteX - start.value.x;
        const dy = touch.absoluteY - start.value.y;
        if (!Number.isFinite(dx) || !Number.isFinite(dy)) {
          GestureStateManager.fail(event.handlerTag);
          return;
        }
        if (dx < -START_DX || (Math.abs(dy) > START_DX && Math.abs(dy) * SIDEWAYS_RATIO >= Math.abs(dx))) {
          GestureStateManager.fail(event.handlerTag);
          return;
        }
        if (dx > START_DX && Math.abs(dx) > Math.abs(dy) * SIDEWAYS_RATIO)
          GestureStateManager.activate(event.handlerTag);
      },
      onUpdate: (event) => {
        "worklet";
        const width = widthSv.value;
        const moved = Number.isFinite(event.translationX) ? Math.max(0, event.translationX) : 0;
        tx.value = Number.isFinite(width) && width > 0 ? Math.min(moved, width) : moved;
        const past = tx.value > width * COMMIT_DISTANCE_RATIO;
        if (past && !crossed.value) {
          crossed.value = true;
          scheduleOnRN(haptics.selection);
        } else if (!past && crossed.value) crossed.value = false;
      },
      onDeactivate: (event) => {
        "worklet";
        const width = widthSv.value;
        if (!event.canceled && !fired.value && shouldCommitSwipeBack(tx.value, event.velocityX, width)) {
          fired.value = true;
          if (light) {
            tx.value = withTiming(
              width,
              { duration: 180, easing: Easing.out(Easing.cubic), reduceMotion: ReduceMotion.Never },
              (done) => {
                if (done) scheduleOnRN(handleBack);
                else {
                  fired.value = false;
                  tx.value = 0;
                }
              },
            );
          } else {
            scheduleOnRN(handleBack);
          }
          return;
        }
        tx.value = light
          ? withSpring(0, { damping: 24, stiffness: 320, mass: 1, reduceMotion: ReduceMotion.Never })
          : 0;
      },
      onFinalize: () => {
        "worklet";
        crossed.value = false;
      },
    }),
    [widthSv, light, handleBack, tx, start, crossed, fired],
  );
  const gesture = usePanGesture(config);

  const cardStyle = useAnimatedStyle(() => ({ transform: [{ translateX: tx.value }] }));
  const scrimStyle = useAnimatedStyle(() => {
    if (tx.value <= 0) return { opacity: 0, display: "none" as const };
    const progress = swipeBackProgress(tx.value, widthSv.value);
    return {
      opacity: progress > 0 ? swipeBackScrimOpacity(progress) : 0,
      display: progress > 0 ? ("flex" as const) : ("none" as const),
    };
  });
  const shadowStyle = useAnimatedStyle(() => {
    if (tx.value <= 0) return { opacity: 0, display: "none" as const };
    const progress = swipeBackProgress(tx.value, widthSv.value);
    return {
      opacity: progress > 0 ? 1 - progress : 0,
      display: progress > 0 ? ("flex" as const) : ("none" as const),
    };
  });

  return (
    <View style={styles.host} onLayout={onHostLayout}>
      <Animated.View pointerEvents="none" style={[styles.scrim, scrimStyle]} />
      <GestureDetector gesture={gesture}>
        <Animated.View style={[styles.card, cardStyle]}>
          <Animated.View pointerEvents="none" style={[styles.edgeShadow, shadowStyle]} />
          {children}
        </Animated.View>
      </GestureDetector>
    </View>
  );
}

const styles = StyleSheet.create({
  host: { flex: 1 },
  scrim: { position: "absolute", top: 0, right: 0, bottom: 0, left: 0, backgroundColor: "#000000" },
  card: { flex: 1 },
  edgeShadow: {
    position: "absolute",
    top: 0,
    bottom: 0,
    left: -EDGE_SHADOW_W,
    width: EDGE_SHADOW_W,
    backgroundColor: "rgba(0, 0, 0, 0.12)",
  },
});
