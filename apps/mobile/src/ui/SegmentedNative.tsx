import type { SegmentedNativeProps } from "./segmented-native";

/** Android and the board keep the app's own segmented control. */
export const NATIVE_SEGMENTED = false;

/** Never drawn where `NATIVE_SEGMENTED` is off. */
export function SegmentedNative(_props: SegmentedNativeProps): null {
  return null;
}
