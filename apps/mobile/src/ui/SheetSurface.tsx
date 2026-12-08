import { type ReactNode, useMemo } from "react";
import { Platform, StyleSheet, View } from "react-native";
import { sheetColors } from "./palette";
import { ThemeColorsOverride, useTheme } from "./theme";

/**
 * What a native form sheet's content sits in (`useFormSheetOptions`): the sheet's colors (in dark, a step above
 * the screen behind it and its cards one more, `sheetColors`) and, on Android, the grabber the system only
 * draws on iOS. Wraps the route's whole content; the grabber lies over its top edge and takes no touches (the
 * sheet itself is what drags), and a hairline lit rim along its top edge, the depth iOS's glass gives its own.
 */
export function SheetSurface({ children }: { children: ReactNode }) {
  const { colors, scheme } = useTheme();
  const inside = useMemo(() => sheetColors(colors, scheme), [colors, scheme]);
  return (
    <ThemeColorsOverride colors={inside}>
      {children}
      {Platform.OS === "android" ? (
        <View pointerEvents="none" style={[styles.rim, { borderTopColor: scheme === "dark" ? RIM_DARK : RIM_LIGHT }]} />
      ) : null}
      {Platform.OS === "android" ? (
        <View pointerEvents="none" style={styles.grabberRow}>
          <View style={[styles.grabber, { backgroundColor: colors.grabber }]} />
        </View>
      ) : null}
    </ThemeColorsOverride>
  );
}

/** The rim's light: faint on the dark stage, near white on the light one (the in-app sheet's `EDGE_*`). */
const RIM_DARK = "rgba(255, 255, 255, 0.16)";
const RIM_LIGHT = "rgba(255, 255, 255, 0.9)";
/** The system's form sheet corners on Android (Material 3's extra large shape). */
const SHEET_CORNER = 28;

const styles = StyleSheet.create({
  // Follows the sheet's rounded top corners, so the line tapers into them instead of crossing them.
  rim: {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
    height: SHEET_CORNER,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopLeftRadius: SHEET_CORNER,
    borderTopRightRadius: SHEET_CORNER,
  },
  // Where iOS draws its own: centered near the top edge, 36 × 5.
  grabberRow: { position: "absolute", top: 6, left: 0, right: 0, alignItems: "center" },
  grabber: { width: 36, height: 5, borderRadius: 2.5 },
});
