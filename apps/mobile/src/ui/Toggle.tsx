import { useEffect } from "react";
import { Pressable, StyleSheet } from "react-native";
import Animated, {
  interpolateColor,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
  withTiming,
} from "react-native-reanimated";
import { glassLook } from "./glass-look";
import { haptics } from "./haptics";
import { Text } from "./Text";
import { useTheme } from "./theme";

export interface ToggleProps {
  value: boolean;
  onChange: (value: boolean) => void;
  /** Shown on the left of the switch (and read by screen readers). */
  label: string;
}

/** A custom switch (never the native one) in a row with its label. */
export function Toggle({ value, onChange, label }: ToggleProps) {
  const { colors } = useTheme();
  return (
    <Pressable
      onPress={() => {
        haptics.selection();
        onChange(!value);
      }}
      accessibilityRole="switch"
      accessibilityLabel={label}
      accessibilityState={{ checked: value }}
      style={({ pressed }) => [styles.row, pressed ? { backgroundColor: colors.sunken } : null]}
    >
      <Text variant="body" style={{ flex: 1 }}>
        {label}
      </Text>
      <ToggleSwitch value={value} />
    </Pressable>
  );
}

/**
 * Only the switch (track and knob), for rows that bring their own press and
 * label (a sheet action with an icon and a hint). The row carries
 * `accessibilityRole="switch"` and the checked state.
 */
export function ToggleSwitch({ value }: { value: boolean }) {
  const { motion, reducedMotion, scheme } = useTheme();
  const k = useSharedValue(value ? 1 : 0);
  useEffect(() => {
    k.value = reducedMotion ? withTiming(value ? 1 : 0, { duration: 0 }) : withSpring(value ? 1 : 0, motion.pop);
  }, [value, reducedMotion, motion.pop, k]);
  // The redesign's switch (docs/adr/doug-0057-redesign-vidro-celular.md): recessed well when off, tactile lime when on,
  // pure white knob with directional top specular rim and zero box shadows.
  const off = scheme === "dark" ? "rgba(255, 255, 255, 0.1)" : "rgba(13, 14, 12, 0.1)";
  const on = "#A6F516";
  const trackRim = value ? glassLook(scheme, "green").rim : glassLook(scheme, "well").rim;
  const knob = useAnimatedStyle(() => ({ transform: [{ translateX: 16 * k.value }] }));
  const track = useAnimatedStyle(() => ({ backgroundColor: interpolateColor(k.value, [0, 1], [off, on]) }));
  return (
    <Animated.View style={[switchStyles.track, trackRim, track]}>
      <Animated.View style={[switchStyles.knob, knob]} />
    </Animated.View>
  );
}

const switchStyles = StyleSheet.create({
  track: { width: 40, height: 24, borderRadius: 12, borderWidth: 1 },
  knob: {
    position: "absolute",
    top: 2,
    left: 2,
    width: 18,
    height: 18,
    borderRadius: 9,
    backgroundColor: "#FFFFFF",
    borderWidth: 1,
    borderTopColor: "#FFFFFF",
    borderLeftColor: "rgba(255, 255, 255, 0.85)",
    borderRightColor: "rgba(0, 0, 0, 0.14)",
    borderBottomColor: "rgba(0, 0, 0, 0.22)",
  },
});

const styles = StyleSheet.create({
  // A grouped row's 50 pt: 22 of text and 14 above and under it.
  row: { flexDirection: "row", alignItems: "center", gap: 12, paddingVertical: 14, paddingHorizontal: 14 },
});
