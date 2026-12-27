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
  /** Line 1 (a string is drawn as the semibold name; bold when unread). */
  title: ReactNode;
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
   * A conversation's row (Conversas, its lists, the search's conversations), docs/adr/doug-0045-simple-mode.md addendum
   * 2026-12-24. `group` (a channel, a thread, a mission): a 42 face, the name at 17 over one line of preview at 15 in
   * the quiet tone, the time in mono at the right, 62 high. `direct` (an agent or a person): a 34 face centred in the
   * same column and one line, 50 high: the name at 16, what was last said in the room it leaves, the time. `stacked`:
   * a direct row at a large text size (`directShape`), its words on two lines. No hairline between rows.
   */
  convo?: ConvoShape;
  /** The time at the compact row's size on a full row too. */
  smallTime?: boolean;
}

/** How a conversation's row is laid (`ListRow` `convo`). */
export type ConvoShape = "group" | "direct" | "stacked";

/** A group's face, which is also the column every conversation's face stands in, and an agent's or a person's. */
export const CONVO_AVATAR = 42;
export const DIRECT_AVATAR = 34;
/** Where a conversation row's words start: the page's side, the faces' column and the gap (16 + 42 + 12). */
export const CONVO_INSET = SIDE + CONVO_AVATAR + GAP;
/** A conversation row's name and time, grown by the person's text size like the variants (`scaleMetrics`). */
const CONVO_NAME = { fontSize: 17, lineHeight: 22 } as const;
const DIRECT_NAME = { fontSize: 16, lineHeight: 22 } as const;
const CONVO_TIME = { fontSize: 12.5, lineHeight: 18 } as const;
/** What was last said is left out of a direct row's line when less than this is left for it: never a scrap of a word. */
const DIRECT_SUB_MIN = 72;
/** Past this text size a direct row's name and words no longer share one line. */
const DIRECT_STACK_AT = 1.35;

/** A direct row's shape at a text size (the system's, capped as the row's words are, times the app's own). */
export const directShape = (scale: number): ConvoShape => (scale > DIRECT_STACK_AT ? "stacked" : "direct");
/**
 * A conversation row's second line: 15 on a 20 line, one line in the quiet tone. Whatever sits in that line (a preview,
 * what an agent is doing, what waits on you) takes it, so the line keeps one height. `useConvoPreview` grows it with
 * the person's text size.
 */
export const CONVO_PREVIEW: TextStyle = { fontSize: 15, lineHeight: 20 };
/** The same on a direct row's one line, beside the name. */
const DIRECT_PREVIEW = { fontSize: 14, lineHeight: 20 } as const;

/** `DIRECT_PREVIEW` at the person's text size. */
export const directPreview = (scale: number): TextStyle =>
  scaleMetrics(DIRECT_PREVIEW.fontSize, DIRECT_PREVIEW.lineHeight, scale);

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
  title,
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
  convo,
  smallTime = false,
  ...press
}: ListRowProps) {
  const { colors: c, scheme } = useTheme();
  const fontScale = useFontScale();
  const appScale = useTextScale();
  const direct = convo === "direct" || convo === "stacked";
  const convoPreview = convo
    ? direct
      ? directPreview(appScale)
      : appScale === 1
        ? CONVO_PREVIEW
        : scaleMetrics(15, 20, appScale)
    : undefined;
  // A conversation's name and time are set sizes, grown by the person's text size as a variant would be.
  const nameSize = direct ? DIRECT_NAME : CONVO_NAME;
  const convoName = convo ? scaleMetrics(nameSize.fontSize, nameSize.lineHeight, appScale) : null;
  const convoTime = convo || smallTime ? scaleMetrics(CONVO_TIME.fontSize, CONVO_TIME.lineHeight, appScale) : null;
  // A conversation row's words grow at most `CONVO_MAX_SCALE` with the system's size (the app's own size on top).
  const convoScale = appScale * Math.min(fontScale / appScale, CONVO_MAX_SCALE);
  // The badge or state stays on the preview's first line: centred on a two-line preview it sat between lines.
  const previewLine = convo
    ? textLineOf("small", convoScale, direct ? DIRECT_PREVIEW : CONVO_PREVIEW).height
    : textLineOf("small", fontScale, LIST_PREVIEW).height;
  // The time likewise stays on the title's first line when the title takes two (Activity's sentences).
  const titleLine = convo ? textLineOf("title", convoScale, nameSize).height : textLineOf("title", fontScale).height;
  const rowStyle = [
    styles.row,
    convo ? styles.convoRow : null,
    convo === "direct" ? styles.directRow : null,
    background ? { backgroundColor: background } : null,
  ];
  const titleNode =
    typeof title === "string" ? (
      <Text
        variant="title"
        // A conversation's name wraps to a second line rather than ending in "…" (rule 17).
        numberOfLines={convo ? 2 : titleLines}
        {...(convo ? { maxFontSizeMultiplier: CONVO_MAX_SCALE } : {})}
        style={[styles.shrink, convoName, unread ? styles.unreadName : null]}
      >
        {title}
      </Text>
    ) : (
      <View style={styles.shrink}>{title}</View>
    );
  const subNode =
    typeof sub === "string" ? (
      <Text
        variant="small"
        tone={unread && !convo ? "ink2" : "muted"}
        numberOfLines={convo ? 1 : subLines}
        {...(convo ? { maxFontSizeMultiplier: CONVO_MAX_SCALE } : {})}
        style={convo ? convoPreview : LIST_PREVIEW}
      >
        {sub}
      </Text>
    ) : (
      sub
    );
  const timeNode =
    time || pinned ? (
      <View
        style={[
          styles.time,
          styles.timeRow,
          direct && trailing ? styles.afterTrailing : null,
          { minHeight: titleLine },
        ]}
      >
        {pinned ? <Icon name="pin" size={12} color={c.faint} /> : null}
        <Text
          variant={convoTime ? "caption" : TIME_VARIANT}
          tone="faint"
          style={[LIST_TIME, convoTime, convo ? styles.monoTime : unread && styles.unreadTime]}
        >
          {time}
        </Text>
      </View>
    ) : null;
  return (
    <Pressable
      {...press}
      {...(ANDROID ? { android_ripple: scheme === "dark" ? LIST_RIPPLE.dark : LIST_RIPPLE.light } : {})}
      // On Android the native ripple draws press feedback directly; avoid allocating a per-press style callback.
      style={ANDROID ? rowStyle : ({ pressed }) => [...rowStyle, pressed && { backgroundColor: c.sunken }]}
    >
      {/* A hairline between rows, inset to the words' column. */}
      {divider ? <View style={[styles.divider, { backgroundColor: c.line2 }]} /> : null}
      <View style={[styles.avatar, convo ? styles.convoAvatar : null, direct ? styles.directAvatar : null]}>
        {leading}
      </View>
      {convo === "direct" ? (
        <View style={styles.direct}>
          {/* The words give way to each other, never to the edge: the name whole, what was said in what it leaves. With
              nothing said, what stands at the right (why it stopped) takes the room instead. */}
          <View style={[styles.directWords, sub ? styles.grow : styles.directAlone]}>
            {titleNode}
            {sub ? (
              // Too little room and the words fall to a second line nobody sees, instead of a letter and "…".
              <View style={[styles.directSub, { height: titleLine }]}>
                <View style={styles.directSubFirst} />
                <View style={[styles.directSubWords, { height: titleLine }]}>{subNode}</View>
              </View>
            ) : null}
          </View>
          {trailing ? <View style={styles.directTrailing}>{trailing}</View> : null}
          {timeNode}
        </View>
      ) : (
        <View style={styles.tx}>
          <View style={styles.l1}>
            {titleNode}
            {timeNode}
          </View>
          {over}
          {sub || trailing ? (
            <View style={styles.l2}>
              <View style={styles.grow}>{subNode}</View>
              {trailing ? <View style={[styles.trailing, { minHeight: previewLine }]}>{trailing}</View> : null}
            </View>
          ) : null}
        </View>
      )}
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
  // Two lines are 44 high beside a 42 face: 62 a row. A direct row's one line beside a 34 face: 50, over a finger's 48.
  convoRow: { paddingVertical: 9, minHeight: 62 },
  directRow: { paddingVertical: 8, minHeight: 50 },
  convoAvatar: { width: CONVO_AVATAR, height: CONVO_AVATAR },
  directAvatar: { height: DIRECT_AVATAR },
  monoTime: { fontFamily: DB_FONTES.codigo400 },
  direct: { flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 8 },
  directWords: { flexDirection: "row", alignItems: "flex-start", gap: 8 },
  directAlone: { flexGrow: 1, flexShrink: 0, maxWidth: "55%" },
  directSub: { flex: 1, minWidth: 0, flexDirection: "row", flexWrap: "wrap", overflow: "hidden" },
  directSubFirst: { width: 1, height: "100%" },
  directSubWords: {
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: DIRECT_SUB_MIN,
    minWidth: DIRECT_SUB_MIN,
    justifyContent: "center",
  },
  // Two auto margins on one line would split the room between them: the trailing's alone takes it.
  afterTrailing: { marginLeft: 0 },
  directTrailing: { flexShrink: 1, minWidth: 0, marginLeft: "auto" },
  dot: { width: 10, height: 10, borderRadius: 5, marginLeft: DOT_GAP - GAP },
  avatar: { width: LIST_AVATAR, height: LIST_AVATAR, alignItems: "center", justifyContent: "center" },
  tx: { flex: 1, minWidth: 0, gap: 2 },
  // The time and the badge stay on their line's first row when the name or the preview wraps.
  l1: { flexDirection: "row", alignItems: "flex-start", gap: 8 },
  l2: { flexDirection: "row", alignItems: "flex-start", gap: 10 },
  trailing: { justifyContent: "center" },
  grow: { flex: 1, minWidth: 0 },
  shrink: { flexShrink: 1 },
  unreadName: { fontWeight: weights.bold },
  time: { flexShrink: 0, marginLeft: "auto", justifyContent: "center" },
  timeRow: { flexDirection: "row", alignItems: "center", gap: 4 },
  unreadTime: { fontWeight: weights.medium },
});
