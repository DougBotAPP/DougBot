import { Children, isValidElement, memo, type ReactNode } from "react";
import { Pressable, Text as RNText, StyleSheet, View } from "react-native";
import { DB_FONTES } from "../brand/tokens";
import { GlassCard } from "./GlassCard";
import { glassInk, glassLook } from "./glass-look";
import { haptics } from "./haptics";
import { Icon, type IconName } from "./Icon";
import { useSimpleMode } from "./simple-mode";
import { ToggleSwitch } from "./Toggle";
import { useTheme } from "./theme";
import { CHROME_MAX_SCALE } from "./type-scale";

/**
 * A glass menu (`.g.menu` of the redesign): rows on one glass card, a hairline between them, each with an optional
 * clear-glass icon tile, its words, a short value and a chevron, or a switch. Used by the settings sheet and the
 * agent's profile.
 */
export function GlassMenu({ children }: { children: ReactNode }) {
  const { scheme } = useTheme();
  const hair = glassInk(scheme).hair;
  const rows = Children.toArray(children).filter(isValidElement);
  return (
    <GlassCard radius={22}>
      {rows.map((row, i) => (
        <View key={row.key ?? i}>
          {i > 0 ? <View style={[styles.hair, { backgroundColor: hair }]} /> : null}
          {row}
        </View>
      ))}
    </GlassCard>
  );
}

export interface GlassMenuRowProps {
  label: string;
  /** A second line under the label (an app's folders). */
  sub?: string;
  icon?: IconName;
  /** A drawn mark instead of the icon (an app's logo, an agent's face). */
  leading?: ReactNode;
  /** A short value before the chevron ("11", "64%", "antes de postar"). */
  value?: string;
  /** A switch at the row's end instead of the chevron. */
  toggle?: boolean;
  /** Its own mark at the row's end instead of the chevron (the open workspace's check, a count). */
  trailing?: ReactNode;
  /** The label in semibold, as a name in a list of them (the mockups' `.wsrow b`). */
  strong?: boolean;
  /** Faded but still pressable (a workspace whose server didn't answer the last refresh). */
  faint?: boolean;
  danger?: boolean;
  disabled?: boolean;
  onPress?: () => void;
}

export const GlassMenuRow = memo(function GlassMenuRow({
  label,
  sub,
  icon,
  leading,
  value,
  toggle,
  trailing,
  strong = false,
  faint = false,
  danger = false,
  disabled = false,
  onPress,
}: GlassMenuRowProps) {
  const simple = useSimpleMode();
  const { colors, scheme } = useTheme();
  const ink = glassInk(scheme);
  const plate = glassLook(scheme, "plate", simple);
  const dangerColor = scheme === "dark" ? "#FF8A8A" : colors.danger;
  const isSwitch = toggle !== undefined;
  return (
    <Pressable
      onPress={() => {
        if (isSwitch) haptics.selection();
        onPress?.();
      }}
      disabled={disabled || !onPress}
      accessibilityRole={isSwitch ? "switch" : "button"}
      accessibilityLabel={value ? `${label}, ${value}` : label}
      {...(isSwitch ? { accessibilityState: { checked: toggle, disabled } } : {})}
      style={({ pressed }) => [
        styles.row,
        pressed ? { backgroundColor: ink.hair } : null,
        disabled || faint ? styles.off : null,
      ]}
    >
      {leading ? (
        leading
      ) : icon ? (
        <View style={[styles.iconSlot, { backgroundColor: plate.solid, ...plate.rim }]}>
          <Icon name={icon} size={18} color={danger ? dangerColor : ink.ink} />
        </View>
      ) : null}
      <View style={styles.words}>
        <RNText style={[styles.label, strong ? styles.strong : null, { color: danger ? dangerColor : ink.ink }]}>
          {label}
        </RNText>
        {sub ? (
          <RNText numberOfLines={1} style={[styles.sub, { color: ink.ink3 }]}>
            {sub}
          </RNText>
        ) : null}
      </View>
      {isSwitch ? (
        <ToggleSwitch value={toggle} />
      ) : trailing !== undefined ? (
        trailing
      ) : onPress && !danger ? (
        <RNText maxFontSizeMultiplier={CHROME_MAX_SCALE} style={[styles.value, { color: ink.ink3 }]}>
          {value ? `${value} ›` : "›"}
        </RNText>
      ) : null}
    </Pressable>
  );
});

const styles = StyleSheet.create({
  hair: { height: StyleSheet.hairlineWidth, marginHorizontal: 16 },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    paddingHorizontal: 16,
    paddingVertical: 13,
    minHeight: 50,
  },
  off: { opacity: 0.5 },
  iconSlot: {
    width: 30,
    height: 30,
    borderRadius: 10,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  words: { flex: 1, minWidth: 0 },
  label: { fontFamily: DB_FONTES.texto400, fontSize: 14.5, lineHeight: 21 },
  strong: { fontFamily: DB_FONTES.texto600 },
  sub: { fontFamily: DB_FONTES.texto400, fontSize: 13, lineHeight: 19 },
  value: { fontFamily: DB_FONTES.texto400, fontSize: 13, lineHeight: 19 },
});
