import { SegmentedControl } from "@expo/ui/community/segmented-control";
import { StyleSheet } from "react-native";
import type { SegmentedNativeProps } from "./segmented-native";
import { useTheme } from "./theme";

/** iOS draws a segmented control of words its own way (UISegmentedControl's look, through SwiftUI's picker). */
export const NATIVE_SEGMENTED = true;

/**
 * The system's segmented control (docs/adr/doug-0070-native-chrome.md, addendum 2026-12-07): its own pill slides and
 * its own haptics, as wide as its box.
 */
export function SegmentedNative({ labels, index, onIndex, label }: SegmentedNativeProps) {
  const { scheme } = useTheme();
  return (
    <SegmentedControl
      values={[...labels]}
      selectedIndex={index}
      onChange={(e) => onIndex(e.nativeEvent.selectedSegmentIndex)}
      appearance={scheme}
      {...(label ? { accessibilityLabel: label } : {})}
      style={styles.wide}
    />
  );
}

const styles = StyleSheet.create({ wide: { alignSelf: "stretch" } });
