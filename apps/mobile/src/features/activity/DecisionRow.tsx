import { Image } from "expo-image";
import { memo, type ReactNode, useMemo, useState } from "react";
import { Pressable, Text as RNText, StyleSheet, View } from "react-native";
import { DB_FONTES } from "@/brand/tokens";
import { appHeaders, lastCookie } from "@/lib/auth";
import { photoSource } from "@/lib/photo";
import { serverUrl } from "@/lib/server";
import { Icon, type IconName, useTheme } from "@/ui";
import { GlassCard } from "@/ui/GlassCard";
import { glassInk } from "@/ui/glass-look";

export interface DecisionRowProps {
  /** A 52 square: a picture, or the kind's icon on clear glass (`icon`). */
  leading?: ReactNode;
  icon?: IconName;
  /**
   * The thing's own picture (a post's cover, a file's first frame): a server path to its small copy
   * (`portalThumbPath`, `noticeThumbPath`). Shown in the 52 square in place of the icon, which stays until it loads
   * and when there is none.
   */
  thumb?: string | null;
  title: string;
  /** Who · where · when, on one short quiet line. */
  sub?: string;
  /** What action is required ("Precisa aprovar", "Precisa responder"). */
  badge?: string;
  /** The decision at the row's end (a kit Button, `size="sm"`). */
  action?: ReactNode;
  onPress?: () => void;
  onLongPress?: () => void;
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
  thumb,
  title,
  sub,
  badge,
  action,
  onPress,
  onLongPress,
  accessibilityLabel,
  children,
  footNote,
}: DecisionRowProps) {
  const { scheme } = useTheme();
  const ink = glassInk(scheme);
  return (
    <GlassCard radius={22}>
      <View style={styles.row}>
        <Pressable
          onPress={onPress}
          onLongPress={onLongPress}
          disabled={!onPress}
          accessibilityRole={onPress ? "button" : undefined}
          accessibilityLabel={accessibilityLabel ?? title}
          style={({ pressed }) => [styles.main, pressed ? styles.pressed : null]}
        >
          {leading ??
            (icon || thumb ? (
              <GlassCard kind="clear" radius={16} style={styles.tile}>
                {icon ? <Icon name={icon} size={22} color={ink.ink} /> : null}
                {thumb ? <Thumb path={thumb} /> : null}
              </GlassCard>
            ) : null)}
          <View style={styles.words}>
            <RNText numberOfLines={3} style={[styles.title, { color: ink.ink }]}>
              {title}
            </RNText>
            {sub ? (
              <RNText numberOfLines={3} style={[styles.sub, { color: ink.ink2 }]}>
                {sub}
              </RNText>
            ) : null}
            {badge ? (
              <View style={[styles.badgeRow]}>
                <View style={[styles.badge, { borderColor: ink.hair }]}>
                  <RNText numberOfLines={1} style={[styles.badgeText, { color: ink.ink }]}>
                    {badge}
                  </RNText>
                </View>
                {onPress ? <Icon name="right" size={14} color={ink.ink3} /> : null}
              </View>
            ) : null}
          </View>
        </Pressable>
        {action ? <View style={styles.action}>{action}</View> : null}
      </View>
      {children || footNote ? (
        <View style={styles.below}>
          {children}
          {footNote}
        </View>
      ) : null}
    </GlassCard>
  );
});

/**
 * A thumbnail over the icon tile: the server's small copy (never the full file), with the session's headers, cached in
 * memory and on disk, decoded at the tile's size; gone again (the icon shows) when there is none or it fails.
 */
export const Thumb = memo(function Thumb({ path }: { path: string }) {
  const [failed, setFailed] = useState(false);
  const source = useMemo(() => photoSource(path, serverUrl(), appHeaders(lastCookie())), [path]);
  if (!source || failed) return null;
  return (
    <Image
      source={source}
      recyclingKey={path}
      cachePolicy="memory-disk"
      contentFit="cover"
      transition={120}
      onError={() => setFailed(true)}
      accessibilityIgnoresInvertColors
      style={styles.thumb}
    />
  );
});

const styles = StyleSheet.create({
  row: { flexDirection: "row", alignItems: "center", gap: 10, padding: 12 },
  main: { flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 12 },
  pressed: { opacity: 0.85 },
  tile: { width: 52, height: 52, alignItems: "center", justifyContent: "center" },
  thumb: { position: "absolute", left: 0, top: 0, right: 0, bottom: 0, borderRadius: 14 },
  words: { flex: 1, minWidth: 0 },
  title: { fontFamily: DB_FONTES.texto500, fontSize: 15, lineHeight: 20 },
  sub: { fontFamily: DB_FONTES.texto400, fontSize: 12.5, lineHeight: 17, marginTop: 2 },
  badgeRow: { flexDirection: "row", alignItems: "center", gap: 4, marginTop: 6 },
  badge: {
    alignSelf: "flex-start",
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  badgeText: { fontFamily: DB_FONTES.texto500, fontSize: 11.5, lineHeight: 15 },
  action: { flexShrink: 0 },
  below: { paddingHorizontal: 12, paddingBottom: 12, gap: 8 },
});
