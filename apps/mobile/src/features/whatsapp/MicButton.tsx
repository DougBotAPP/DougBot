import { LinearGradient } from "expo-linear-gradient";
import { useEffect, useRef } from "react";
import { StyleSheet, View } from "react-native";
import { GestureDetector, usePanGesture } from "react-native-gesture-handler";
import Animated, { type SharedValue, useAnimatedStyle, useSharedValue, withSpring } from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import { useReducedMotion, useTheme } from "@/ui";
import { GLASS_END, GLASS_START, glassBox, glassLook } from "@/ui/glass-look";
import { holdAt, SLIDE_CANCEL, SLIDE_LOCK } from "./logic";
import { WaGlyph } from "./look";

/** What the hold on the mic asks for, told once per hold. */
export interface MicHold {
  onStart: () => void;
  /** The finger let go where it held: send what was recorded. */
  onRelease: () => void;
  onCancel: () => void;
  onLock: () => void;
}

const SPRING = { damping: 18, stiffness: 260, mass: 1 };

/**
 * WhatsApp's green mic: hold it to record, let go to send, slide left to drop the take, slide up to lock it and keep
 * recording hands free. The finger's way (`dx`, `dy`, only leftward and upward) is shared with the strip that says
 * "slide to cancel" and the lock above it.
 */
export function MicButton({
  label,
  holding,
  hold,
  dx,
  dy,
}: {
  label: string;
  holding: boolean;
  hold: MicHold;
  dx: SharedValue<number>;
  dy: SharedValue<number>;
}) {
  const reduced = useReducedMotion();
  // The latest handlers, read when the gesture calls back: the screen makes new ones each render.
  const now = useRef(hold);
  now.current = hold;
  const start = () => now.current.onStart();
  const release = () => now.current.onRelease();
  const cancel = () => now.current.onCancel();
  const lock = () => now.current.onLock();
  /** 0 holding, 1 dropped, 2 locked: what the slide decided, so it is told once. */
  const decided = useSharedValue(0);

  const pan = usePanGesture({
    minDistance: 0,
    maxPointers: 1,
    onActivate: () => {
      "worklet";
      decided.value = 0;
      dx.value = 0;
      dy.value = 0;
      scheduleOnRN(start);
    },
    onUpdate: (e) => {
      "worklet";
      if (decided.value !== 0) return;
      dx.value = Math.min(0, e.translationX);
      dy.value = Math.min(0, e.translationY);
      const where = holdAt(e.translationX, e.translationY);
      if (where === "cancel") {
        decided.value = 1;
        scheduleOnRN(cancel);
      } else if (where === "lock") {
        decided.value = 2;
        scheduleOnRN(lock);
      }
    },
    onDeactivate: () => {
      "worklet";
      const was = decided.value;
      decided.value = 0;
      dx.value = withSpring(0, SPRING);
      dy.value = withSpring(0, SPRING);
      if (was === 0) scheduleOnRN(release);
    },
  });

  const grow = useSharedValue(0);
  useEffect(() => {
    grow.value = reduced ? (holding ? 1 : 0) : withSpring(holding ? 1 : 0, SPRING);
  }, [holding, reduced, grow]);
  // It follows the finger only while held, grown a quarter and a little in from the edge so it stays on the screen.
  const style = useAnimatedStyle(() => ({
    transform: [
      { translateX: grow.value * (Math.max(dx.value, -SLIDE_CANCEL) - 4) },
      { translateY: grow.value * Math.max(dy.value, -SLIDE_LOCK) },
      { scale: 1 + 0.25 * grow.value },
    ],
  }));
  const { scheme } = useTheme();
  const green = glassLook(scheme, "green");

  return (
    <GestureDetector gesture={pan}>
      <Animated.View
        accessible
        accessibilityRole="button"
        accessibilityLabel={label}
        // A screen reader can't hold: its double tap starts a locked recording, with delete and send beside it.
        accessibilityActions={[{ name: "activate" }]}
        onAccessibilityAction={() => {
          start();
          lock();
        }}
        style={[styles.round, glassBox(green, 20), style]}
      >
        <LinearGradient
          pointerEvents="none"
          colors={green.fill}
          locations={green.locations}
          start={GLASS_START}
          end={GLASS_END}
          style={StyleSheet.absoluteFill}
        />
        {/* In a view: on the web a positioned layer (the gradient) paints over a plain one. */}
        <View style={styles.glyph}>
          <WaGlyph name="mic" size={20} weight={2} color={green.ink} />
        </View>
      </Animated.View>
    </GestureDetector>
  );
}

const styles = StyleSheet.create({
  glyph: { ...StyleSheet.absoluteFill, alignItems: "center", justifyContent: "center" },
  round: { width: 40, height: 40, borderRadius: 20, alignItems: "center", justifyContent: "center" },
});
