import type { ReactNode } from "react";
import { StyleSheet, View } from "react-native";

/**
 * A view of our own on the left of Android's native bar (the back plate, a screen's own button). The bar sets the title
 * flush against it, so a round plate sat on the title's first letter: this holds the title this far from it. iOS spaces
 * its own bar buttons.
 */
export const BAR_LEFT_GAP = 12;

export function BarLeft({ children }: { children: ReactNode }) {
  return <View style={styles.left}>{children}</View>;
}

// Padding, never a margin: the bar measures the view it is given, and a margin around it isn't part of that.
const styles = StyleSheet.create({ left: { paddingRight: BAR_LEFT_GAP } });
