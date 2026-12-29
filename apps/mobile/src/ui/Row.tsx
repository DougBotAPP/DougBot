import { memo, type ReactNode, useMemo } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import { Icon } from "./Icon";
import { CARD_PAD } from "./rhythm";
import { Text, textLineOf } from "./Text";
import { useFontScale } from "./text-scale";
import { useTheme } from "./theme";
import { leadBox } from "./type-scale";

/** The leading column: a tile or face of up to 36 pt, centered in it. */
const LEAD = 36;
/** A faded row's face and words, as the web's Offline rows. */
const FADED = 0.45;

export interface RowProps {
  leading?: ReactNode;
  title: string;
  subtitle?: string;
  /** Lines the subtitle may take (default 1). */
  subtitleLines?: number;
  /** Right side: a time, a badge (`<Count inverted />`)… */
  meta?: ReactNode;
  chevron?: boolean;
  onPress?: () => void;
  /** A hairline above (Card adds it between rows). */
  divider?: boolean;
  /** Under the text, in its column (a plan's meter, a note). */
  below?: ReactNode;
  /** Someone off for now (a members list's Offline): the face and the words dimmed, the meta as it is. */
  faded?: boolean;
}

interface RowContentProps {
  leading?: ReactNode;
  title: string;
  subtitle?: string | undefined;
  subtitleLines: number;
  meta?: ReactNode;
  chevron: boolean;
  divider: boolean;
  below?: ReactNode;
  faded: boolean;
  tall: boolean;
  line: { height: number; middle: number } | null;
  pressed: boolean;
  plateColor: string;
  lineColor: string;
  faintColor: string;
}

const RowContent = memo(function RowContent({
  leading,
  title,
  subtitle,
  subtitleLines,
  meta,
  chevron,
  divider,
  below,
  faded,
  tall,
  line,
  pressed,
  plateColor,
  lineColor,
  faintColor,
}: RowContentProps) {
  const fadeStyle = useMemo(() => ({ opacity: faded ? FADED : 1 }), [faded]);
  const dividerDynamic = useMemo(
    () => ({
      left: leading ? CARD_PAD + LEAD + 12 : CARD_PAD,
      backgroundColor: lineColor,
    }),
    [leading, lineColor],
  );
  const metaDynamic = useMemo(() => (line ? { minHeight: line.height } : null), [line]);
  const chevronStyle = useMemo(() => (line ? leadBox(line, 15) : null), [line]);
  return (
    <View
      style={[
        ROW_STYLE.box.default,
        tall ? styles.rowTall : styles.rowCenter,
        pressed ? { backgroundColor: plateColor } : styles.transparent,
      ]}
    >
      {divider ? <View style={[styles.divider, dividerDynamic]} /> : null}
      {/* One column for whatever leads (a 30 or 36 tile or face): the text and the hairline above start together. */}
      {leading ? <View style={[styles.leading, fadeStyle]}>{leading}</View> : null}
      <View style={[styles.text, fadeStyle]}>
        <Text variant="title" numberOfLines={1}>
          {title}
        </Text>
        {subtitle ? (
          <Text variant="small" numberOfLines={subtitleLines}>
            {subtitle}
          </Text>
        ) : null}
        {below}
      </View>
      {meta ? <View style={[styles.meta, metaDynamic]}>{meta}</View> : null}
      {chevron ? (
        <View style={chevronStyle}>
          <Icon name="right" size={15} color={faintColor} />
        </View>
      ) : null}
    </View>
  );
});

/** A list row: leading avatar or tile, title in ink, a muted line, meta on the right. */
export const Row = memo(function Row({
  leading,
  title,
  subtitle,
  subtitleLines = 1,
  meta,
  chevron = false,
  onPress,
  divider = false,
  below,
  faded = false,
}: RowProps) {
  const { colors } = useTheme();
  const fontScale = useFontScale();
  // A subtitle that wraps or something under it: the leading sits at the top and the meta and chevron on the
  // title's line (centred on the whole row they floated between lines). Short rows keep everything centred.
  const tall = subtitleLines > 1 || Boolean(below);
  const line = tall ? textLineOf("title", fontScale) : null;
  if (!onPress) {
    return (
      <RowContent
        leading={leading}
        title={title}
        subtitle={subtitle}
        subtitleLines={subtitleLines}
        meta={meta}
        chevron={chevron}
        divider={divider}
        below={below}
        faded={faded}
        tall={tall}
        line={line}
        pressed={false}
        plateColor={colors.plate}
        lineColor={colors.line2}
        faintColor={colors.faint}
      />
    );
  }
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={subtitle ? `${title}, ${subtitle}` : title}
    >
      {({ pressed }) => (
        <RowContent
          leading={leading}
          title={title}
          subtitle={subtitle}
          subtitleLines={subtitleLines}
          meta={meta}
          chevron={chevron}
          divider={divider}
          below={below}
          faded={faded}
          tall={tall}
          line={line}
          pressed={pressed}
          plateColor={colors.plate}
          lineColor={colors.line2}
          faintColor={colors.faint}
        />
      )}
    </Pressable>
  );
});

const ROW_STYLE = {
  box: {
    default: StyleSheet.create({
      row: {
        flexDirection: "row",
        gap: 12,
        paddingHorizontal: CARD_PAD,
        paddingVertical: 14,
        minHeight: 60,
      },
    }).row,
  },
};

const styles = StyleSheet.create({
  rowTall: { alignItems: "flex-start" },
  rowCenter: { alignItems: "center" },
  transparent: { backgroundColor: "transparent" },
  divider: {
    position: "absolute",
    top: 0,
    right: 0,
    height: StyleSheet.hairlineWidth,
  },
  leading: { width: LEAD, alignItems: "center" },
  text: { flex: 1, minWidth: 0 },
  meta: { alignItems: "flex-end", gap: 4, justifyContent: "center" },
});
