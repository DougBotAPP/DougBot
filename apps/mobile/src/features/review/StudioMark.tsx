import { memo, useCallback, useMemo, useRef } from "react";
import { StyleSheet, View } from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import Animated, { useAnimatedStyle, useSharedValue } from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import { haptics, useTheme } from "@/ui";
import { useReviewWords } from "./media";
import { type FramePoint, frameSelection } from "./scene-logic";

type Box = { width: number; height: number };

export const StudioArea = memo(function StudioArea({
  point,
  box,
  color,
}: {
  point: FramePoint;
  box: Box;
  color: string;
}) {
  const { areaWidth = 0, areaHeight = 0 } = point;
  return (
    <View
      pointerEvents="none"
      style={[
        styles.area,
        {
          borderColor: color,
          left: (point.x - areaWidth / 2) * box.width,
          top: (point.y - areaHeight / 2) * box.height,
          width: areaWidth * box.width,
          height: areaHeight * box.height,
        },
      ]}
    />
  );
});

/** A quick scroll stays with the page. A held drag marks the frame, entirely on the UI thread until release. */
export const StudioMark = memo(function StudioMark({
  box,
  mark,
  pause,
}: {
  box: Box;
  mark: (point: FramePoint) => void;
  pause: () => void;
}) {
  const { colors: c } = useTheme();
  const w = useReviewWords();
  const { width, height } = box;
  const x = useSharedValue(0),
    y = useSharedValue(0),
    endX = useSharedValue(0),
    endY = useSharedValue(0),
    active = useSharedValue(false);
  // Read latest callbacks through a ref so native RNGH gestures stay stable across playback and state updates.
  const callbacks = useRef({ mark, pause });
  callbacks.current = { mark, pause };
  const start = useCallback(() => {
    callbacks.current.pause();
    haptics.light();
  }, []);
  const finish = useCallback(
    (a: number, b: number, x1: number, y1: number) =>
      callbacks.current.mark(frameSelection(width, height, a, b, x1, y1)),
    [width, height],
  );
  const single = useCallback(
    (a: number, b: number) => {
      start();
      callbacks.current.mark(frameSelection(width, height, a, b));
    },
    [start, width, height],
  );
  const gesture = useMemo(() => {
    const drag = Gesture.Pan()
      .maxPointers(1)
      .activateAfterLongPress(300)
      .onStart((e) => {
        x.value = e.x;
        y.value = e.y;
        endX.value = e.x;
        endY.value = e.y;
        active.value = true;
        scheduleOnRN(start);
      })
      .onUpdate((e) => {
        endX.value = Math.min(width, Math.max(0, e.x));
        endY.value = Math.min(height, Math.max(0, e.y));
      })
      .onEnd((e) => {
        scheduleOnRN(finish, x.value, y.value, e.x, e.y);
      })
      .onFinalize(() => {
        active.value = false;
      });
    const tap = Gesture.Tap()
      .maxDistance(10)
      .onEnd((e) => {
        scheduleOnRN(single, e.x, e.y);
      });
    return Gesture.Race(drag, tap);
  }, [active, endX, endY, finish, height, single, start, width, x, y]);
  const rect = useAnimatedStyle(() => ({
    opacity: active.value ? 1 : 0,
    left: Math.min(x.value, endX.value),
    top: Math.min(y.value, endY.value),
    width: Math.max(4, Math.abs(endX.value - x.value)),
    height: Math.max(4, Math.abs(endY.value - y.value)),
  }));
  return (
    <GestureDetector gesture={gesture}>
      <Animated.View
        style={StyleSheet.absoluteFill}
        accessible
        accessibilityRole="button"
        accessibilityLabel={w.tapHint}
        onAccessibilityTap={() => single(width / 2, height / 2)}
      >
        <Animated.View pointerEvents="none" style={[styles.area, { borderColor: c.green }, rect]} />
      </Animated.View>
    </GestureDetector>
  );
});
const styles = StyleSheet.create({
  area: { position: "absolute", borderRadius: 5, borderWidth: 2, backgroundColor: "rgba(0,0,0,0.12)" },
});
