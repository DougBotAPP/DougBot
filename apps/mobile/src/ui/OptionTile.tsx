import { memo, type ReactNode, useMemo } from "react";
import { type StyleProp, StyleSheet, View, type ViewStyle } from "react-native";
import { glassBox, glassLook } from "./glass-look";
import { Icon } from "./Icon";
import { PressScale } from "./PressScale";
import { useSimpleMode } from "./simple-mode";
import { useTheme } from "./theme";

/**
 * The web's `OptionCard` (`.ac-option`): an elevated specular glass card that, chosen, sinks into a recessed `"well"`
 * with a tactile lime check badge in its corner, never a box shadow.
 */
export const OptionTile = memo(function OptionTile({
  pressed,
  onPress,
  children,
  label,
  style,
}: {
  pressed: boolean;
  onPress: () => void;
  children: ReactNode;
  /** What a screen reader says (the tile's words). */
  label: string;
  style?: StyleProp<ViewStyle>;
}) {
  const simple = useSimpleMode();
  const { scheme, colors } = useTheme();
  const look = useMemo(
    () => glassLook(scheme, pressed ? "well" : "card", simple, colors),
    [scheme, pressed, simple, colors],
  );
  const checkLook = useMemo(() => glassLook(scheme, "green", simple, colors), [scheme, simple, colors]);
  const innerOverride = useMemo<ViewStyle | null>(() => {
    if (!style) return null;
    const flat = StyleSheet.flatten(style);
    if (!flat) return null;
    const out: ViewStyle = {
      ...(flat.padding !== undefined ? { padding: flat.padding } : {}),
      ...(flat.paddingHorizontal !== undefined ? { paddingHorizontal: flat.paddingHorizontal } : {}),
      ...(flat.paddingVertical !== undefined ? { paddingVertical: flat.paddingVertical } : {}),
      ...(flat.gap !== undefined ? { gap: flat.gap } : {}),
    };
    return Object.keys(out).length > 0 ? out : null;
  }, [style]);
  const boxStyle = useMemo(
    () => [glassBox(look, 18), { backgroundColor: look.solid }, style, styles.noPad],
    [look, style],
  );
  const contentStyle = useMemo(() => (innerOverride ? [styles.tile, innerOverride] : styles.tile), [innerOverride]);
  const checkStyle = useMemo(
    () => [styles.check, { backgroundColor: checkLook.solid, ...checkLook.rim, borderWidth: 1 }],
    [checkLook],
  );
  return (
    <PressScale
      to={0.97}
      fill
      haptic
      onPress={onPress}
      accessibilityRole="button"
      accessibilityState={{ selected: pressed }}
      accessibilityLabel={label}
      style={boxStyle}
      contentStyle={contentStyle}
    >
      {children}
      {pressed ? (
        <View style={checkStyle}>
          <Icon name="check" size={12} color={checkLook.ink} />
        </View>
      ) : null}
    </PressScale>
  );
});

const styles = StyleSheet.create({
  noPad: { padding: 0, paddingHorizontal: 0, paddingVertical: 0 },
  tile: { padding: 16 },
  check: {
    position: "absolute",
    top: 12,
    right: 12,
    width: 20,
    height: 20,
    borderRadius: 10,
    alignItems: "center",
    justifyContent: "center",
  },
});
