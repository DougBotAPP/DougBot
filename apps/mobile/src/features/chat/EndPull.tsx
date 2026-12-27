import { memo, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Platform, StyleSheet, View } from "react-native";
import { GestureStateManager, type PanGestureConfig, usePanGesture } from "react-native-gesture-handler";
import Animated, {
  Extrapolation,
  interpolate,
  ReduceMotion,
  type SharedValue,
  useAnimatedProps,
  useAnimatedReaction,
  useAnimatedStyle,
  useSharedValue,
  withSequence,
  withSpring,
  withTiming,
} from "react-native-reanimated";
import Svg, { Circle } from "react-native-svg";
import { scheduleOnRN } from "react-native-worklets";
import { haptics, Text, useTheme } from "@/ui";
import { CHROME_MAX_SCALE } from "@/ui/type-scale";
import { PULL_STEPS, pullStep, pullTravel, rubberBand } from "./end-pull";

const isIOS = Platform.OS === "ios";

/*
 * Pulling a conversation past its end (below the latest message) opens who or where it is: the agent's information,
 * or the group's. The face comes in a ring that fills as the finger goes; past the line a firm tap, and letting go
 * there opens it. Short of it, the list springs back and nothing opens.
 *
 * Nothing runs while nobody pulls: the reaction below reads the scroll only while the person drags (`dragging`), and
 * all of it is worklets on the UI thread. iOS draws its own rubber band past the end, so its pull is how far the list
 * went past the end; Android's list doesn't go past it, so a pan that starts at the end moves the list itself, on a
 * band of our own.
 */

const ANDROID_START = 6;
const ANDROID_HOLD_MS = 350;
const ANDROID_MOVE = 2;
const ANDROID_CANCEL = 12;
const ANDROID_SETTLE = { duration: 350, dampingRatio: 1, reduceMotion: ReduceMotion.System };
const RESET = { duration: 200, reduceMotion: ReduceMotion.System };

const RING_SIZE = 44;
const RING_STROKE = 3;
const RING_RADIUS = (RING_SIZE - RING_STROKE) / 2;
const RING_LENGTH = 2 * Math.PI * RING_RADIUS;
/** The face inside the ring. */
export const PULL_FACE = 26;
const AnimatedCircle = Animated.createAnimatedComponent(Circle);
const POP_UP = { duration: 110, reduceMotion: ReduceMotion.System };
const POP_DOWN = { duration: 260, dampingRatio: 0.6, reduceMotion: ReduceMotion.System };

/** A tick for each step of the ring, a firm one on the line, a light one when the finger comes back under it. */
function pullHaptic(step: number) {
  if (step >= PULL_STEPS) haptics.medium();
  else if (step > 0) haptics.selection();
  else haptics.light();
}

export interface EndPullMotion {
  /** The list's offset, on the UI thread. */
  scrollOffset: SharedValue<number>;
  /** The list sits at its end (Legend List's `isAtEnd`). */
  atEnd: SharedValue<boolean>;
  /** The person's finger is on the list (between the drag's start and end). */
  dragging: SharedValue<boolean>;
}

export function useChatEndPull({
  motion,
  enabled,
  onOpen,
}: {
  motion: EndPullMotion;
  enabled: boolean;
  onOpen: () => void;
}) {
  const progress = useSharedValue(0);
  const armed = useSharedValue(false);
  const on = useSharedValue(enabled);
  useEffect(() => {
    on.value = enabled;
  }, [enabled, on]);
  const openAction = useRef(onOpen);
  openAction.current = onOpen;
  const open = useCallback(() => openAction.current(), []);
  const { dragging, atEnd, scrollOffset } = motion;
  const shift = useSharedValue(0);
  const touchStart = useSharedValue({ x: 0, y: 0, at: 0, moving: false });
  const pullStart = useSharedValue(0);
  const pulling = useSharedValue(false);
  const endOffset = useSharedValue<number | null>(null);

  const update = useCallback(
    (moved: number) => {
      "worklet";
      const next = pullTravel(moved, isIOS);
      const wasArmed = armed.value;
      const before = pullStep(progress.value, wasArmed).step;
      const now = pullStep(next, wasArmed);
      progress.value = next;
      armed.value = now.armed;
      if (now.armed && !wasArmed) scheduleOnRN(pullHaptic, PULL_STEPS);
      else if (wasArmed && !now.armed) scheduleOnRN(pullHaptic, 0);
      else if (now.step > before && now.step < PULL_STEPS) scheduleOnRN(pullHaptic, now.step);
    },
    [progress, armed],
  );
  const release = useCallback(() => {
    "worklet";
    const opening = armed.value && on.value;
    armed.value = false;
    endOffset.value = null;
    if (opening) {
      scheduleOnRN(open);
      progress.value = 0;
    } else if (progress.value > 0) progress.value = withTiming(0, RESET);
  }, [armed, on, open, progress, endOffset]);

  // iOS: only while the finger is dragging at the list's end; returns a primitive offset (zero per-frame object
  // allocations and zero reaction callbacks while scrolling away from the end).
  useAnimatedReaction(
    () => (isIOS && dragging.value && atEnd.value ? scrollOffset.value : null),
    (current, previous) => {
      if (current === null) {
        if (previous === null) return;
        if (dragging.value) {
          endOffset.value = null;
          if (progress.value > 0) update(0);
        } else {
          release();
        }
        return;
      }
      if (previous === null) {
        armed.value = false;
        endOffset.value = null;
      }
      if (!on.value) return;
      const start = endOffset.value;
      if (start === null) {
        endOffset.value = current;
        return;
      }
      update(current - start);
    },
  );

  // Android: a pan that takes over only when it starts at the end and goes up, at once (a held finger, a sideways or
  // downward move leave it to the list).
  const config = useMemo<PanGestureConfig>(
    () => ({
      enabled: !isIOS,
      manualActivation: true,
      onTouchesDown: (event) => {
        "worklet";
        const touch = event.allTouches[0];
        if (!on.value || !touch) {
          GestureStateManager.fail(event.handlerTag);
          return;
        }
        touchStart.value = { x: touch.absoluteX, y: touch.absoluteY, at: Date.now(), moving: false };
        pulling.value = false;
      },
      onTouchesMove: (event) => {
        "worklet";
        const touch = event.allTouches[0];
        if (!touch || pulling.value) return;
        const start = touchStart.value;
        const up = start.y - touch.absoluteY;
        const side = touch.absoluteX - start.x;
        if (!start.moving && Math.hypot(up, side) > ANDROID_MOVE) {
          if (Date.now() - start.at > ANDROID_HOLD_MS) {
            GestureStateManager.fail(event.handlerTag);
            return;
          }
          touchStart.value = { ...start, moving: true };
        }
        if (Math.abs(side) > ANDROID_CANCEL || up < -ANDROID_CANCEL) GestureStateManager.fail(event.handlerTag);
        else if (up > ANDROID_START && atEnd.value) GestureStateManager.activate(event.handlerTag);
      },
      onActivate: (event) => {
        "worklet";
        pulling.value = true;
        pullStart.value = event.translationY;
      },
      onUpdate: (event) => {
        "worklet";
        const moved = rubberBand(Math.max(0, pullStart.value - event.translationY));
        shift.value = moved;
        update(moved);
      },
      onFinalize: () => {
        "worklet";
        pulling.value = false;
        if (shift.value > 0) shift.value = withSpring(0, ANDROID_SETTLE);
        release();
      },
    }),
    [on, atEnd, update, release, shift, touchStart, pullStart, pulling],
  );
  const gesture = usePanGesture(config);
  // Android moves the list itself while it pulls.
  const listStyle = useAnimatedStyle(() => ({ transform: [{ translateY: -shift.value }] }));

  return { progress, armed, gesture, listStyle };
}

/**
 * The ring above the composer: the face (`face`), its ring in `color` filling with the pull, and what letting go
 * opens under it. Hidden from VoiceOver: the same thing opens from the header. Nothing mounts until a pull starts.
 */
export const ChatEndPullRing = memo(function ChatEndPullRing({
  pull,
  face,
  color,
  label,
}: {
  pull: Pick<ReturnType<typeof useChatEndPull>, "progress" | "armed">;
  face: ReactNode;
  color: string;
  label: string;
}) {
  const { progress } = pull;
  // The ring and face mount only while a pull shows them: the conversation never pays for SVG or animated hooks otherwise.
  const [shown, setShown] = useState(false);
  useAnimatedReaction(
    () => progress.value > 0,
    (now, previous) => {
      if (now !== previous) scheduleOnRN(setShown, now);
    },
  );
  if (!shown) return null;
  return <ChatEndPullRingVisible pull={pull} face={face} color={color} label={label} />;
});

const ChatEndPullRingVisible = memo(function ChatEndPullRingVisible({
  pull: { progress, armed },
  face,
  color,
  label,
}: {
  pull: Pick<ReturnType<typeof useChatEndPull>, "progress" | "armed">;
  face: ReactNode;
  color: string;
  label: string;
}) {
  const { reducedMotion } = useTheme();
  const pop = useSharedValue(1);
  useAnimatedReaction(
    () => armed.value,
    (now, previous) => {
      if (now && previous === false && !reducedMotion)
        pop.value = withSequence(withTiming(1.15, POP_UP), withSpring(1, POP_DOWN));
    },
  );
  const style = useAnimatedStyle(() => {
    const value = progress.value;
    return {
      opacity: interpolate(value, [0, 0.15], [0, 1], Extrapolation.CLAMP),
      transform: [{ scale: reducedMotion ? 1 : interpolate(value, [0, 1], [0.6, 1], Extrapolation.CLAMP) }],
    };
  });
  const ringProps = useAnimatedProps(() => ({ strokeDashoffset: RING_LENGTH * (1 - progress.value) }));
  const faceStyle = useAnimatedStyle(() => ({ transform: [{ scale: pop.value }] }));
  return (
    <Animated.View
      pointerEvents="none"
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={[styles.ring, style]}
    >
      <View style={styles.circle}>
        <Svg width={RING_SIZE} height={RING_SIZE} style={styles.svg}>
          <AnimatedCircle
            cx={RING_SIZE / 2}
            cy={RING_SIZE / 2}
            r={RING_RADIUS}
            stroke={color}
            strokeWidth={RING_STROKE}
            strokeDasharray={RING_LENGTH}
            strokeLinecap="round"
            fill="none"
            animatedProps={ringProps}
          />
        </Svg>
        <Animated.View style={faceStyle}>{face}</Animated.View>
      </View>
      <Text variant="footnote" tone="muted" maxFontSizeMultiplier={CHROME_MAX_SCALE}>
        {label}
      </Text>
    </Animated.View>
  );
});

const styles = StyleSheet.create({
  ring: { position: "absolute", bottom: "100%", marginBottom: 10, alignSelf: "center", alignItems: "center", gap: 4 },
  circle: { width: RING_SIZE, height: RING_SIZE, alignItems: "center", justifyContent: "center" },
  svg: { position: "absolute", transform: [{ rotate: "-90deg" }] },
});
