import { memo, type ReactNode } from "react";
import { Platform, StyleSheet, View } from "react-native";
import { Glass } from "./Glass";
import { glassLook } from "./glass-look";
import { Icon, type IconName } from "./Icon";
import { PressScale } from "./PressScale";
import type { Scheme } from "./palette";
import { TOOL_H, TOUCH } from "./rhythm";
import { SIMPLE_LAYOUT, useSimpleMode } from "./simple-mode";
import { useTheme } from "./theme";

export interface IconButtonProps {
  icon: IconName;
  /** Drawn in place of the icon (a maker's logo). */
  mark?: ReactNode;
  onPress: () => void;
  /** For screen readers (always required: the button has no visible text). */
  label: string;
  /** A floating button (close, back, more over a sheet or the sky): a glass circle. */
  plate?: boolean;
  /** In a row or a list's heading: the toolbar's 32, its target still a finger's 44. */
  small?: boolean;
  disabled?: boolean;
}

/** Its side: a bar that holds more of them on one side than the other balances with an empty one this wide. */
export const ICON_BUTTON_SIZE = 40;
const SIZE = ICON_BUTTON_SIZE;

function plateEdgeOf(scheme: Scheme, simple: boolean) {
  const look = glassLook(scheme, "plate", simple);
  return { borderWidth: look.rimWidth, ...look.rim };
}

/**
 * A 40-point icon button (32 in a row, `small`): transparent, or a floating glass circle (`plate`), round like the
 * system's own sheet and bar buttons: Liquid Glass on iOS 26, the blur before it, on Android the GPU's blur where it
 * has a target and a frosted plate where not, both with the glass's directional rim (`usePlateEdge`), never a shadow.
 */
export const IconButton = memo(function IconButton({
  icon,
  mark,
  onPress,
  label,
  plate = false,
  small = false,
  disabled = false,
}: IconButtonProps) {
  const { colors, scheme } = useTheme();
  const side = small ? TOOL_H : SIZE;
  const simple = useSimpleMode();
  const edge = plate && Platform.OS !== "ios" ? plateEdgeOf(scheme, simple) : null;
  const glyph = simple ? (small ? 20 : 22) : small ? 18 : 20;
  const radius = simple ? SIMPLE_LAYOUT.buttonRadius : side / 2;
  return (
    <PressScale
      to={0.9}
      depth={false}
      onPress={onPress}
      disabled={disabled}
      accessibilityRole="button"
      accessibilityLabel={label}
      hitSlop={small ? (TOUCH - TOOL_H) / 2 : 4}
      style={{ width: side, height: side, borderRadius: radius }}
    >
      {plate ? (
        <Glass liquid intensity={40} style={[styles.center, { borderRadius: radius }, edge]}>
          {mark ?? <Icon name={icon} size={glyph} color={colors.ink2} />}
        </Glass>
      ) : (
        <View style={styles.center}>{mark ?? <Icon name={icon} size={glyph} color={colors.ink2} />}</View>
      )}
    </PressScale>
  );
});

/**
 * The edge of a plate on Android: the glass's directional rim (`glassLook`'s plate, the top catchlight brighter than
 * the sides and the bottom), drawn as a per-side border with no offscreen shadow; nothing on iOS, where it is glass.
 */
export function usePlateEdge() {
  const simple = useSimpleMode();
  const { scheme } = useTheme();
  if (Platform.OS === "ios") return null;
  return plateEdgeOf(scheme, simple);
}

const styles = StyleSheet.create({
  center: { flexGrow: 1, alignItems: "center", justifyContent: "center" },
});
