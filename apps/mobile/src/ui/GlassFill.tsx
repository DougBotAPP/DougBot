import { memo } from "react";
import { StyleSheet, View } from "react-native";
import type { GlassLook } from "./glass-look";

/**
 * A glass piece's fill: its one solid surface (docs/adr/doug-0070-native-chrome.md, §5), where a gradient was. A plain
 * view, under what the piece holds.
 */
export const GlassFill = memo(function GlassFill({ look }: { look: Pick<GlassLook, "solid"> }) {
  return <View pointerEvents="none" style={[StyleSheet.absoluteFill, { backgroundColor: look.solid }]} />;
});
