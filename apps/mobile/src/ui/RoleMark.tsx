import { bodyTones } from "@dougbot/ui/agent/engine";
import { LinearGradient } from "expo-linear-gradient";
import { memo, useMemo } from "react";
import { StyleSheet, View } from "react-native";
import { Icon } from "./Icon";
import { roleMarkFit, roleMarkIcon } from "./role-mark";

const GRADIENT_START = { x: 0, y: 0 } as const;
const GRADIENT_END = { x: 0, y: 1 } as const;

/**
 * A workspace role's mark (ADR 0085), as the web's: the role's color in a full circle of glass (DougBot: no pixel dither; a soft light from the top) (never a
 * person's tile or an agent's cut corner), its icon in white on top with the web's one-point shadow. Decorative: the
 * role's name is always beside it. Without `icon` (Todos' and the owners' marks pass theirs) the circle alone.
 */
export const RoleMark = memo(function RoleMark({
  color,
  icon,
  size = 26,
}: {
  color: string;
  icon?: string | null;
  size?: number;
}) {
  const { icon: px } = roleMarkFit(size);
  const name = icon ? roleMarkIcon(icon) : null;
  const colors = useMemo<[string, string]>(() => {
    const tones = bodyTones(color);
    return [tones[3] ?? color, tones[1] ?? color];
  }, [color]);
  return (
    <LinearGradient
      colors={colors}
      start={GRADIENT_START}
      end={GRADIENT_END}
      style={[styles.circle, { width: size, height: size, borderRadius: size / 2 }]}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
    >
      {name ? (
        <>
          <View style={[StyleSheet.absoluteFill, styles.center, styles.shadow]}>
            <Icon name={name} size={px} color="rgba(0,0,0,0.22)" />
          </View>
          <View style={[StyleSheet.absoluteFill, styles.center]}>
            <Icon name={name} size={px} color="#ffffff" />
          </View>
        </>
      ) : null}
    </LinearGradient>
  );
});

const styles = StyleSheet.create({
  circle: {
    overflow: "hidden",
    borderWidth: 1,
    borderColor: "rgba(255,255,255,0.28)",
  },
  center: { alignItems: "center", justifyContent: "center" },
  shadow: { top: 1, bottom: -1 },
});
