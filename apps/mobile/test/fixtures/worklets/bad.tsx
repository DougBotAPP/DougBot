import {
  useAnimatedReaction,
  useAnimatedStyle,
  useDerivedValue,
  useSharedValue,
  withTiming,
} from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import { haptics, plainHelper, workletHelper } from "./helpers";

const clampLocal = (v: number) => (Number.isFinite(v) ? v : 0);
function plainDecl(v: number) {
  return v * 2;
}
export function okWorklet(v: number) {
  "worklet";
  return v + 1;
}

export function useBad(onDone: () => void, setter: (n: number) => void) {
  const y = useSharedValue(0);
  const a = useAnimatedStyle(() => ({ opacity: clampLocal(y.value) }));
  const b = useDerivedValue(() => plainDecl(y.value) + okWorklet(1) + workletHelper(2));
  const c = useDerivedValue(() => plainHelper(y.value));
  useAnimatedReaction(
    () => y.value,
    (v) => {
      onDone();
      setter(v);
      haptics.light();
      scheduleOnRN(onDone);
      y.value = withTiming(0, { duration: 1 }, () => scheduleOnRN(setter, 1));
    },
  );
  return [a, b, c];
}
