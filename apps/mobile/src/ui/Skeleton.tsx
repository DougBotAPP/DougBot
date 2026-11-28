import { useEffect } from "react";
import { StyleSheet, View } from "react-native";
import {
  cancelAnimation,
  Easing,
  useAnimatedStyle,
  useSharedValue,
  withRepeat,
  withSequence,
  withTiming,
} from "react-native-reanimated";
import { LIST_AVATAR } from "./ListRow";
import { Bone, SheenProvider } from "./motion/Sheen";
import { useStillMotion } from "./motion/still";

/**
 * The shape of a list while it loads: rows with the avatar's square and two bars where the name and the preview
 * go, in the brand's silver with one sheen crossing them (`Sheen`). A list that loads this way changes nothing when the data lands (the rows are the
 * same height), where a spinner or the word "Loading" left a blank page. With reduced motion the bars stay still.
 */
export function SkeletonRow({ name = 42, preview = 80 }: { name?: number; preview?: number }) {
  return (
    <SheenProvider>
      <View style={styles.row} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
        <Bone width={LIST_AVATAR} height={LIST_AVATAR} radius={Math.round(LIST_AVATAR * 0.3)} x={16} />
        <View style={styles.tx}>
          <Bone width={`${name}%`} height={14} radius={6} x={TEXT_X} />
          <Bone width={`${preview}%`} height={12} radius={6} x={TEXT_X} />
        </View>
      </View>
    </SheenProvider>
  );
}

/** A few rows of a list, as `SkeletonRow`, each a little different so it reads as a list and not a pattern. One sheen
 * crosses them all. */
export function SkeletonList({ rows = 4 }: { rows?: number }) {
  return (
    <SheenProvider>
      <View>
        {SHAPES.slice(0, rows).map((s, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: fixed shapes, never reordered
          <SkeletonRow key={i} name={s[0]} preview={s[1]} />
        ))}
      </View>
    </SheenProvider>
  );
}

/** Where the text column starts on the screen: 16 at the side, the avatar, 12 to the text. */
const TEXT_X = 16 + LIST_AVATAR + 12;

/** Row shapes: the name's and the preview's widths, in percent of the text column. */
const SHAPES: [number, number][] = [
  [42, 80],
  [55, 70],
  [38, 86],
  [60, 64],
  [48, 75],
  [34, 78],
];

/** The soft pulse every bone shares: 1 → 0.55 → 1 over 1.4 s, still with reduced motion and off screen. */
export function usePulse() {
  const still = useStillMotion();
  const k = useSharedValue(1);
  useEffect(() => {
    if (still) {
      cancelAnimation(k);
      k.value = 0.8;
      return;
    }
    k.value = withRepeat(
      withSequence(
        withTiming(0.55, { duration: 700, easing: Easing.inOut(Easing.quad) }),
        withTiming(1, { duration: 700, easing: Easing.inOut(Easing.quad) }),
      ),
      -1,
    );
    return () => cancelAnimation(k);
  }, [k, still]);
  return useAnimatedStyle(() => ({ opacity: k.value }));
}

const styles = StyleSheet.create({
  // The same box as `ListRow`: 16 at the sides, the 52 avatar, 12 to the text, 76 tall.
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    paddingVertical: 12,
    paddingHorizontal: 16,
    minHeight: 76,
  },
  tx: { flex: 1, minWidth: 0, gap: 8 },
});
