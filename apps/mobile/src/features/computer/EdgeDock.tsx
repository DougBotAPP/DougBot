import type { ReactNode } from "react";
import { ActivityIndicator, StyleSheet, View } from "react-native";
import { CHROME_MAX_SCALE, Glass, Icon, IconButton, type IconName, liquidHere, PressScale, Text, useTheme } from "@/ui";
import { glassLook } from "@/ui/glass-look";
import { useSimpleMode } from "@/ui/simple-mode";
import {
  DOCK_CAPSULE_PAD,
  DOCK_DONE_HEIGHT,
  DOCK_DONE_RADIUS,
  DOCK_GAP,
  DOCK_HIT_SLOP,
  dockDoneLook,
} from "./edge-dock";

export {
  DOCK_CAPSULE_HEIGHT,
  DOCK_CAPSULE_PAD,
  DOCK_DONE_HEIGHT,
  DOCK_DONE_RADIUS,
  DOCK_GAP,
  DOCK_HIT_SLOP,
  DOCK_ICON_SIZE,
  type DockDoneLook,
  dockDoneLook,
} from "./edge-dock";

/**
 * What can be done with the agent's screen right now, on the glass capsule the sideways view docks at its side
 * (`TouchDock`). Upright, it sits in normal flex flow cleanly beneath the screen viewport (`DOCK_GAP` below it) so
 * the full remote desktop stays visible and clickable. `inside`: within a full-bleed cover box, near its bottom.
 */
export function EdgeDock({ children, inside = false }: { children: ReactNode; inside?: boolean }) {
  const simple = useSimpleMode();
  const { scheme, shadows } = useTheme();
  // The redesign's glass pill: the bright rim of clear glass, one color per side.
  const rim = glassLook(scheme, "clear", simple);
  return (
    <View pointerEvents="box-none" style={[styles.dock, inside && styles.inside]}>
      <View style={[styles.lift, { boxShadow: shadows.e2 }]}>
        <Glass liquid intensity={70} style={[styles.glass, rim.rim, { borderWidth: rim.rimWidth }]}>
          {children}
        </Glass>
      </View>
    </View>
  );
}

/** A compact tool on the capsule: the keyboard, laying the view down, or adding a note. */
export function DockIcon({ icon, label, onPress }: { icon: IconName; label: string; onPress: () => void }) {
  return <IconButton icon={icon} label={label} onPress={onPress} small />;
}

/** An action in words on the capsule ("Assumir o controle", "Tentar de novo"). */
export function DockText({
  label,
  icon,
  onPress,
  loading = false,
}: {
  label: string;
  icon?: IconName;
  onPress: () => void;
  loading?: boolean;
}) {
  const { colors } = useTheme();
  return (
    <PressScale
      to={0.94}
      fill={false}
      onPress={onPress}
      disabled={loading}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ busy: loading }}
      hitSlop={DOCK_HIT_SLOP}
      style={styles.pill}
      contentStyle={styles.pillIn}
    >
      {loading ? (
        <ActivityIndicator size="small" color={colors.ink2} />
      ) : icon ? (
        <Icon name={icon} size={16} color={colors.ink2} />
      ) : null}
      <Text variant="small" tone="ink" maxFontSizeMultiplier={CHROME_MAX_SCALE} style={styles.label} numberOfLines={1}>
        {label}
      </Text>
    </PressScale>
  );
}

/**
 * The way out of control, the screen's main action: "Pronto" when the agent asked, "Devolver" when the person took it,
 * rendered as a compact, centered, translucent Vidro Lima glassmorphic pill inside the capsule.
 */
export function DockDone({
  label,
  onPress,
  loading = false,
}: {
  label: string;
  onPress: () => void;
  loading?: boolean;
}) {
  const { scheme } = useTheme();
  const simple = useSimpleMode();
  const look = dockDoneLook(scheme, simple);
  return (
    <PressScale
      to={0.92}
      fill={false}
      onPress={onPress}
      disabled={loading}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ busy: loading }}
      hitSlop={DOCK_HIT_SLOP}
      style={styles.donePress}
    >
      <Glass
        liquid
        interactive={false}
        solid={simple}
        intensity={50}
        tint={look.tint}
        opaque={look.opaque}
        style={[styles.doneGlass, look.rim, { borderWidth: look.rimWidth }]}
      >
        {liquidHere && !simple ? (
          <View pointerEvents="none" style={[StyleSheet.absoluteFill, { backgroundColor: look.tint }]} />
        ) : null}
        {loading ? (
          <ActivityIndicator size="small" color={look.ink} />
        ) : (
          <Icon name="check" size={15} color={look.ink} />
        )}
        <Text
          variant="small"
          maxFontSizeMultiplier={CHROME_MAX_SCALE}
          style={[styles.label, { color: look.ink }]}
          numberOfLines={1}
        >
          {label}
        </Text>
      </Glass>
    </PressScale>
  );
}

/** Between the tools and the way out. */
export function DockRule() {
  const { colors } = useTheme();
  return <View style={[styles.rule, { backgroundColor: colors.line2 }]} />;
}

const styles = StyleSheet.create({
  // The same air over and under it: what follows (a request's card, the trackpad, the keys) never touches the capsule.
  dock: { alignItems: "center", marginTop: DOCK_GAP, marginBottom: DOCK_GAP, flexShrink: 0 },
  inside: { position: "absolute", left: 0, right: 0, bottom: 12, marginTop: 0, marginBottom: 0 },
  lift: { borderRadius: 999, maxWidth: "94%" },
  // Uniform inner padding around the 34 pt action pills: concentric 17 pt radius inside the capsule.
  glass: {
    flexDirection: "row",
    alignItems: "center",
    gap: 2,
    padding: DOCK_CAPSULE_PAD,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: "hidden",
  },
  pill: { borderRadius: DOCK_DONE_RADIUS, flexShrink: 1, overflow: "hidden" },
  pillIn: {
    height: DOCK_DONE_HEIGHT,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 7,
    paddingHorizontal: 14,
  },
  donePress: { borderRadius: DOCK_DONE_RADIUS, flexShrink: 1, overflow: "hidden" },
  doneGlass: {
    height: DOCK_DONE_HEIGHT,
    borderRadius: DOCK_DONE_RADIUS,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 5,
    paddingHorizontal: 12,
    overflow: "hidden",
  },
  label: { fontWeight: "600", flexShrink: 1 },
  rule: { width: StyleSheet.hairlineWidth, height: 18, marginHorizontal: 5 },
});
