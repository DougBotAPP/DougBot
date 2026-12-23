import { memo, type ReactNode } from "react";
import { Platform, Pressable, type PressableProps, StyleSheet, type TextStyle, View } from "react-native";
import { DB_FONTES } from "../brand/tokens";
import { Icon } from "./Icon";
import { Text, textLineOf } from "./Text";
import { useFontScale, useTextScale } from "./text-scale";
import { useTheme } from "./theme";
import { scaleMetrics, weights } from "./type-scale";

/** The avatar column of a full-width list row (52pt: an agent's body, a person's photo, a tile). */
export const LIST_AVATAR = 52;
/** The row's side margin: the screen's 16, as every list and card. */
const SIDE = 16;
/** The gap between the avatar and the text. */
const GAP = 12;
/** The unread dot sits nearer the text than the row's gap. */
const DOT_GAP = 10;
/** Where the hairline between rows starts: the text column (16 + 52 + 12 = 80). */
export const LIST_INSET = SIDE + LIST_AVATAR + GAP;

const IOS = Platform.OS === "ios";
const ANDROID = Platform.OS === "android";

/**
 * Android's own ripple under the finger, drawn by the system on the touch's first frame (the pressed fill waits for
 * JavaScript, a beat late on a busy list). Inside the row's bounds, never over its words; the fill stays for iOS.
 */
export const LIST_RIPPLE = {
  dark: { color: "rgba(255, 255, 255, 0.08)", foreground: false },
  light: { color: "rgba(0, 0, 0, 0.06)", foreground: false },
} as const;

/**
 * A row's second line on the app's type ruler: the `small` variant (15/20 on iOS, the subhead; Android its 14/20 body
 * medium) on a 20 line. For any text that sits in that line (a preview, what an agent is doing). It sets no size of
 * its own, so it grows with the person's text size like the rest of the row.
 */
export const LIST_PREVIEW: TextStyle = { lineHeight: 20 };
/** The time on line 1: the meta size (`TIME_VARIANT`), tabular figures. */
export const LIST_TIME: TextStyle = { fontVariant: ["tabular-nums"] };
/** The time's variant: the 13-point footnote on iOS, Android's 14 body medium as before. */
const TIME_VARIANT = IOS ? "footnote" : "small";

export interface ListRowProps extends Omit<PressableProps, "style" | "children"> {
  /** The 52pt avatar box's content. */
  leading: ReactNode;
  /** Optional pill anchored to the bottom-right corner of the avatar box (with background cutout ring). */
  avatarBadge?: ReactNode;
  /** Line 1 (a string is drawn as the semibold name; bold when unread). */
  title: ReactNode;
  /** Optional short muted role displayed inline beside `title` on line 1. */
  titleRole?: string | null;
  /** Lines of the title (default 1). */
  titleLines?: number;
  /** On the right of line 1 (the time, faint; darker when unread). */
  time?: string | null;
  /** A small faint line under the title (what and where: "Missão · #canal"). */
  over?: ReactNode;
  /** Line 2 (a string is drawn in the readable secondary color, up to two lines). */
  sub?: ReactNode;
  /** Lines of a string `sub` (default 2, 0: all of it). */
  subLines?: number;
  /** On the right of line 2 (a count badge, a state). */
  trailing?: ReactNode;
  /** A button on the right, centered on the row (the row itself opens nothing then). */
  action?: ReactNode;
  /** A hairline above, inset to the text column (every row but the first). */
  divider?: boolean;
  /** A red dot on the right, centered on the row (unread), as messaging apps do. */
  dot?: boolean;
  /** Something new in it: the name bold, the time and the preview darker. */
  unread?: boolean;
  /** The row's own background (in a white card on grouped gray: `raised`). Default: clear. */
  background?: string;
  /** A chevron on the right, centered on the row: the row opens a screen of its own. */
  chevron?: boolean;
  /** Pinned on top: a small pin before the time, so what the person pinned reads as pinned. */
  pinned?: boolean;
  /**
   * A conversation's row (Conversas, its lists, the search's conversations), as the owner's reference of 4 December
   * 2026: a 56 squircle face, the name bold at 18 with a dot after it when something is new, one line of preview at 15
   * in the quiet tone, the time in mono at the right, what it waits on or how it goes under it, a hairline between rows.
   */
  compact?: boolean;
  /** The time at the compact row's size on a full row too. */
  smallTime?: boolean;
}

/** A conversation row's face box, its sides (the page's 16) and its gap to the words. */
export const COMPACT_AVATAR = 56;
const COMPACT_SIDE = 16;
const COMPACT_GAP = 12;
/** A conversation row's name and time, grown by the person's text size like the variants (`scaleMetrics`). */
const CONVO_NAME = { fontSize: 18, lineHeight: 23 } as const;
const CONVO_TIME = { fontSize: 12.5, lineHeight: 18 } as const;
/**
 * A conversation row's second line: 15 on a 20 line, one line in the quiet tone. Whatever sits in that line (a preview,
 * what an agent is doing, what waits on you) takes it, so the line keeps one height. `useConvoPreview` grows it with
 * the person's text size.
 */
export const CONVO_PREVIEW: TextStyle = { fontSize: 15, lineHeight: 20 };

/** `CONVO_PREVIEW` at the person's text size (Você › Tamanho do texto), as a variant grows. */
export function useConvoPreview(): TextStyle {
  const k = useTextScale();
  return k === 1 ? CONVO_PREVIEW : scaleMetrics(15, 20, k);
}
/**
 * The most a conversation row's words grow with the system's text size: twice. At the largest size they took over three
 * times, and every name ended in "…" ("Café…"); at twice, a name reads whole on its two lines.
 */
export const CONVO_MAX_SCALE = 2;

/**
 * One full-width row of a list: no card, the
 * 52pt avatar, the semibold 17 name and the time (13) on line 1, the preview (15/20, up to two lines) with a badge or
 * state on line 2, hairlines inset to the text column at 80, 76pt tall with a one-line preview. Unread: bold name,
 * darker time and preview. Conversas, Atividade and Agentes use it.
 */
export const ListRow = memo(function ListRow({
  leading,
  avatarBadge,
  title,
  titleRole,
  titleLines = 1,
  time,
  over,
  sub,
  subLines = 2,
  trailing,
  action,
  divider = false,
  dot = false,
  unread = false,
  background,
  chevron = false,
  pinned = false,
  compact = false,
  smallTime = false,
  ...press
}: ListRowProps) {
  const { colors: c, scheme } = useTheme();
  const fontScale = useFontScale();
  const appScale = useTextScale();
  const convoPreview = useConvoPreview();
  // A conversation's name and time are set sizes, grown by the person's text size as a variant would be.
  const convoName = compact ? scaleMetrics(CONVO_NAME.fontSize, CONVO_NAME.lineHeight, appScale) : null;
  const convoTime = compact || smallTime ? scaleMetrics(CONVO_TIME.fontSize, CONVO_TIME.lineHeight, appScale) : null;
  // A conversation row's words grow at most `CONVO_MAX_SCALE` with the system's size (the app's own size on top).
  const convoScale = appScale * Math.min(fontScale / appScale, CONVO_MAX_SCALE);
  // The badge or state stays on the preview's first line: centred on a two-line preview it sat between lines.
  const previewLine = compact
    ? textLineOf("small", convoScale, CONVO_PREVIEW).height
    : textLineOf("small", fontScale, LIST_PREVIEW).height;
  // The time likewise stays on the title's first line when the title takes two (Activity's sentences).
  const titleLine = compact
    ? textLineOf("title", convoScale, CONVO_NAME).height
    : textLineOf("title", fontScale).height;
  const rowStyle = [
    styles.row,
    compact ? styles.compactRow : null,
    background ? { backgroundColor: background } : null,
  ];
  return (
    <Pressable
      {...press}
      {...(ANDROID ? { android_ripple: scheme === "dark" ? LIST_RIPPLE.dark : LIST_RIPPLE.light } : {})}
      // On Android the native ripple draws press feedback directly; avoid allocating a per-press style callback.
      style={ANDROID ? rowStyle : ({ pressed }) => [...rowStyle, pressed && { backgroundColor: c.sunken }]}
    >
      {/* A hairline between rows, inset to the words' column; a conversation's at its own column (16 + 56 + 12). */}
      {divider ? (
        <View style={[styles.divider, compact ? styles.compactDivider : null, { backgroundColor: c.line2 }]} />
      ) : null}
      <View style={[styles.avatar, compact ? styles.compactAvatar : null]}>
        {leading}
        {avatarBadge ? (
          <View pointerEvents="none" style={[styles.avatarBadge, { borderColor: c.bg }]}>
            {avatarBadge}
          </View>
        ) : null}
      </View>
      <View style={[styles.tx, compact ? styles.compactTx : null]}>
        <View style={styles.l1}>
          {typeof title === "string" && titleRole ? (
            <View style={styles.titleWithRole}>
              <Text
                variant="title"
                numberOfLines={compact ? 1 : titleLines}
                {...(compact ? { maxFontSizeMultiplier: CONVO_MAX_SCALE } : {})}
                style={[styles.titleMaxRole, convoName, compact || unread ? styles.unreadName : null]}
              >
                {title}
              </Text>
              <Text
                variant="caption"
                tone="faint"
                numberOfLines={1}
                {...(compact ? { maxFontSizeMultiplier: CONVO_MAX_SCALE } : {})}
                style={styles.roleText}
              >
                {titleRole}
              </Text>
            </View>
          ) : typeof title === "string" ? (
            <Text
              variant="title"
              // A conversation's name wraps to a second line rather than ending in "…" (rule 17).
              numberOfLines={compact ? 2 : titleLines}
              {...(compact ? { maxFontSizeMultiplier: CONVO_MAX_SCALE } : {})}
              style={[styles.shrink, convoName, compact || unread ? styles.unreadName : null]}
            >
              {title}
            </Text>
          ) : (
            <View style={styles.shrink}>{title}</View>
          )}
          {time || pinned ? (
            <View style={[styles.time, styles.timeRow, { minHeight: titleLine }]}>
              {pinned ? <Icon name="pin" size={12} color={c.faint} /> : null}
              <Text
                variant={convoTime ? "caption" : TIME_VARIANT}
                tone="faint"
                style={[LIST_TIME, convoTime, compact ? styles.monoTime : unread && styles.unreadTime]}
              >
                {time}
              </Text>
            </View>
          ) : null}
        </View>
        {over}
        {sub || trailing ? (
          <View style={styles.l2}>
            <View style={styles.grow}>
              {typeof sub === "string" ? (
                <Text
                  variant="small"
                  tone={unread && !compact ? "ink2" : "muted"}
                  numberOfLines={compact ? 1 : subLines}
                  {...(compact ? { maxFontSizeMultiplier: CONVO_MAX_SCALE } : {})}
                  style={compact ? convoPreview : LIST_PREVIEW}
                >
                  {sub}
                </Text>
              ) : (
                sub
              )}
            </View>
            {trailing ? <View style={[styles.trailing, { minHeight: previewLine }]}>{trailing}</View> : null}
          </View>
        ) : null}
      </View>
      {/* In a box of its own: the kit's button sets its own alignment. */}
      {action ? <View>{action}</View> : null}
      {dot ? <View style={[styles.dot, { backgroundColor: c.badge }]} /> : null}
      {chevron ? <Icon name="right" size={15} color={c.faint} /> : null}
    </Pressable>
  );
});

const styles = StyleSheet.create({
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: GAP,
    paddingVertical: 12,
    paddingHorizontal: SIDE,
    minHeight: 76,
  },
  divider: { position: "absolute", top: 0, left: LIST_INSET, right: 0, height: StyleSheet.hairlineWidth },
  // 10 above and below a 54 face: 74 a row, the air that sets one conversation apart from the next.
  compactRow: { paddingVertical: 10, paddingHorizontal: COMPACT_SIDE, gap: COMPACT_GAP, minHeight: 74 },
  compactAvatar: { width: COMPACT_AVATAR, height: COMPACT_AVATAR },
  compactDivider: { left: COMPACT_SIDE + COMPACT_AVATAR + COMPACT_GAP },
  monoTime: { fontFamily: DB_FONTES.codigo400 },
  compactTx: { gap: 2 },
  dot: { width: 10, height: 10, borderRadius: 5, marginLeft: DOT_GAP - GAP },
  avatar: { width: LIST_AVATAR, height: LIST_AVATAR, alignItems: "center", justifyContent: "center" },
  avatarBadge: { position: "absolute", right: -4, bottom: -3, borderWidth: 2, borderRadius: 12, overflow: "hidden" },
  tx: { flex: 1, minWidth: 0, gap: 2 },
  // The time and the badge stay on their line's first row when the name or the preview wraps.
  l1: { flexDirection: "row", alignItems: "flex-start", gap: 8 },
  titleWithRole: { flexDirection: "row", alignItems: "baseline", gap: 6, flexShrink: 1, minWidth: 0 },
  titleMaxRole: { flexShrink: 1 },
  roleText: { flexShrink: 2, minWidth: 0 },
  l2: { flexDirection: "row", alignItems: "flex-start", gap: 10 },
  trailing: { justifyContent: "center" },
  grow: { flex: 1, minWidth: 0 },
  shrink: { flexShrink: 1 },
  unreadName: { fontWeight: weights.bold },
  time: { flexShrink: 0, marginLeft: "auto", justifyContent: "center" },
  timeRow: { flexDirection: "row", alignItems: "center", gap: 4 },
  unreadTime: { fontWeight: weights.medium },
});
