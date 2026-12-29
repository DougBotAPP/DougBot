import { SegmentedControl } from "@expo/ui/community/segmented-control";
import { memo, useCallback, useRef } from "react";
import { StyleSheet } from "react-native";
import type { SegmentedNativeProps } from "./segmented-native";
import { useTheme } from "./theme";

/** iOS draws a segmented control of words its own way (UISegmentedControl's look, through SwiftUI's picker). */
export const NATIVE_SEGMENTED = true;

function sameLabels(prev: readonly string[], next: readonly string[]): boolean {
  if (prev.length !== next.length) return false;
  for (let i = 0; i < prev.length; i++) if (prev[i] !== next[i]) return false;
  return true;
}

/**
 * The system's segmented control (docs/adr/doug-0070-native-chrome.md, addendum 2026-12-07): its own pill slides and
 * its own haptics, as wide as its box.
 */
export const SegmentedNative = memo(function SegmentedNative({ labels, index, onIndex, label }: SegmentedNativeProps) {
  const { scheme } = useTheme();
  const valuesRef = useRef<string[]>([]);
  if (!sameLabels(valuesRef.current, labels)) valuesRef.current = [...labels];
  const onIndexRef = useRef(onIndex);
  onIndexRef.current = onIndex;
  const handleChange = useCallback(
    (e: { nativeEvent: { selectedSegmentIndex: number } }) => onIndexRef.current(e.nativeEvent.selectedSegmentIndex),
    [],
  );
  return (
    <SegmentedControl
      values={valuesRef.current}
      selectedIndex={index}
      onChange={handleChange}
      appearance={scheme}
      {...(label ? { accessibilityLabel: label } : {})}
      style={styles.wide}
    />
  );
});

const styles = StyleSheet.create({ wide: { alignSelf: "stretch" } });
