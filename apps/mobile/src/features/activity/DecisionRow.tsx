import { memo, type ReactNode } from "react";
import { Pressable, Text as RNText, StyleSheet, View } from "react-native";
import { DB_FONTES } from "@/brand/tokens";
import { Icon, type IconName, useTheme } from "@/ui";
import { GlassCard } from "@/ui/GlassCard";
import { glassInk } from "@/ui/glass-look";

export interface DecisionRowProps {
  /** A 52 square: a picture, or the kind's icon on clear glass (`icon`). */
  leading?: ReactNode;
  icon?: IconName;
  title: string;
  /** Who · where · when, on one or two quiet lines. */
  sub?: string;
  /** The decision at the row's end (a kit Button, `size="sm"`). */
  action?: ReactNode;
  onPress?: () => void;
  accessibilityLabel?: string;
  /** What must stay in sight under the row (a limit's choices). */
  children?: ReactNode;
  /** A quiet line under it all ("Pede seu ok antes de…", the approvals level, ADR 0173). */
  footNote?: ReactNode;
}

/**
 * One decision as a glass row (the redesign's `.row2`, Decisões): a 52 square, the title, who · where · when, and the
 * action at the right. Plain views: no blur, no shadow, so a long list scrolls as plain rows do.
 */
export const DecisionRow = memo(function DecisionRow({
  leading,
  icon,
  title,
  sub,
  action,
  onPress,
  accessibilityLabel,
  children,
  footNote,
}: DecisionRowProps) {
  const { scheme } = useTheme();
  const ink = glassInk(scheme);
  return (
    <GlassCard radius={22}>
      <Pressable
        onPress={onPress}
        disabled={!onPress}
        accessibilityRole={onPress ? "button" : undefined}
        accessibilityLabel={accessibilityLabel ?? title}
        style={({ pressed }) => [styles.row, pressed ? styles.pressed : null]}
      >
        {leading ??
          (icon ? (
            <GlassCard kind="clear" radius={16} style={styles.tile}>
              <Icon name={icon} size={22} color={ink.ink} />
            </GlassCard>
          ) : null)}
        <View style={styles.words}>
          <RNText numberOfLines={2} style={[styles.title, { color: ink.ink }]}>
            {title}
          </RNText>
          {sub ? (
            <RNText numberOfLines={2} style={[styles.sub, { color: ink.ink2 }]}>
              {sub}
            </RNText>
          ) : null}
        </View>
        {action ? <View style={styles.action}>{action}</View> : null}
      </Pressable>
      {children || footNote ? (
        <View style={styles.below}>
          {children}
          {footNote}
        </View>
      ) : null}
    </GlassCard>
  );
});

const styles = StyleSheet.create({
  row: { flexDirection: "row", alignItems: "center", gap: 12, padding: 12 },
  pressed: { opacity: 0.85 },
  tile: { width: 52, height: 52, alignItems: "center", justifyContent: "center" },
  words: { flex: 1, minWidth: 0 },
  title: { fontFamily: DB_FONTES.texto500, fontSize: 15, lineHeight: 20 },
  sub: { fontFamily: DB_FONTES.texto400, fontSize: 12.5, lineHeight: 17, marginTop: 1 },
  action: { flexShrink: 0 },
  below: { paddingHorizontal: 12, paddingBottom: 12, gap: 8 },
});
