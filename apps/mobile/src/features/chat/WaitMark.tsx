import { memo, useEffect } from "react";
import Animated, {
  cancelAnimation,
  useAnimatedStyle,
  useSharedValue,
  withRepeat,
  withSequence,
  withTiming,
} from "react-native-reanimated";
import { useAppInFront } from "@/ui/motion/light";
import { useStillMotion } from "@/ui/motion/still";
import { useColors } from "../shared/hooks";

/**
 * The small amber square that breathes while a request waits on the person; `still` in lists and chips (ADR 0084
 * addendum: it moves only inside the conversation). Stops in the background too (ADR 0147).
 */
export const WaitMark = memo(function WaitMark({ size = 8, still = false }: { size?: number; still?: boolean }) {
  const c = useColors();
  const appActive = useAppInFront();
  // Still with Reduce Motion, in lists, off screen, and while the app is not in front.
  const quiet = useStillMotion(still || !appActive);
  const fade = useSharedValue(1);
  useEffect(() => {
    if (quiet) {
      cancelAnimation(fade);
      fade.value = 1;
      return;
    }
    fade.value = withRepeat(withSequence(withTiming(0.55, { duration: 800 }), withTiming(1, { duration: 800 })), -1);
    return () => cancelAnimation(fade);
  }, [quiet, fade]);
  const style = useAnimatedStyle(() => ({ opacity: fade.value }));
  return (
    <Animated.View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={[{ width: size, height: size, borderRadius: 2, backgroundColor: c.amber }, style]}
    />
  );
});
