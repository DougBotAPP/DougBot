import { LinearGradient } from "expo-linear-gradient";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { Pressable, Text as RNText, ScrollView, type ScrollViewInstance, StyleSheet, View } from "react-native";
import { Count } from "./Count";
import { fadesOf } from "./filters-edges";
import { GLASS_END, GLASS_START, glassLook } from "./glass-look";
import { haptics } from "./haptics";
import type { IconName } from "./icons.data";
import { PAGE_X, TOOL_H, TOUCH } from "./rhythm";
import { systemText } from "./Text";
import { useTheme } from "./theme";
import { CHROME_MAX_SCALE, weights } from "./type-scale";

/** A chip's height (the mockups' `.chip`: 12-point words, 6 above and below). */
const CHIP_H = 30;

/** How much of the pill before stays in sight when the row follows the selected one. */
const PEEK = 40;

export interface FilterItem {
  key: string;
  /** Words, or text of its own sizes inside the label's (Segmented only: Tamanho do texto's growing A's). */
  label: ReactNode;
  count?: number;
  /** A small icon before the label (Segmented only). */
  icon?: IconName;
  /** What a screen reader says where the label doesn't say it in words (Segmented only). */
  accessibilityLabel?: string;
  /** Starts another group of the same row (Filters only): a quiet rule before it. */
  divider?: boolean;
}

export interface FiltersProps {
  items: FilterItem[];
  /** The chosen key, or one per group when the row holds several groups (Revisão: who, kind, open or all). */
  value: string | readonly string[];
  onChange: (key: string) => void;
}

/**
 * Horizontal glass chips over a list (the redesign's `.chip`): the chosen one solid lime in dark and clear glass in
 * light, the others a faint plate, each rim a per-side border, no shadow. The row follows the chosen one when it
 * changes from outside.
 */
export function Filters({ items, value, onChange }: FiltersProps) {
  const { colors, scheme } = useTheme();
  // The chosen chip: solid lime in dark, clear glass in light (the mockups' `.chip.s`); the others a faint plate.
  const chosenLook = glassLook(scheme, scheme === "dark" ? "green" : "clear");
  const plain = glassLook(scheme, "plate");
  const row = useRef<ScrollViewInstance>(null);
  const lefts = useRef(new Map<string, number>());
  const chosen = typeof value === "string" ? [value] : value;
  // A row of groups: it follows the one alone; with several chosen, the one tapped is already in sight.
  const follow = typeof value === "string" ? value : null;
  useEffect(() => {
    const left = follow === null ? undefined : lefts.current.get(follow);
    if (left !== undefined) row.current?.scrollTo({ x: Math.max(0, left - PEEK), animated: true });
  }, [follow]);
  // A soft fade on the side that has more chips (the redesign): the row says it scrolls, no chip ends cut hard.
  const [edges, setEdges] = useState({ width: 0, content: 0, x: 0 });
  const fades = fadesOf(edges.width, edges.content, edges.x);
  const bg = colors.bg.slice(0, 7);
  return (
    <View style={{ flexGrow: 0, flexShrink: 0 }}>
      <ScrollView
        ref={row}
        horizontal
        showsHorizontalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
        // A ScrollView grows and shrinks by default: in a screen's column beside another one, the chips took half the
        // height, and under a list that fills the rest (the tasks board) they were squeezed and cut at the bottom.
        style={{ flexGrow: 0, flexShrink: 0 }}
        contentContainerStyle={{ gap: 6, paddingHorizontal: PAGE_X, paddingBottom: 4 }}
        onLayout={(e) => {
          const width = e.nativeEvent.layout.width;
          setEdges((v) => (v.width === width ? v : { ...v, width }));
        }}
        onContentSizeChange={(content) => setEdges((v) => (v.content === content ? v : { ...v, content }))}
        onScroll={(e) => {
          const x = Math.round(e.nativeEvent.contentOffset.x);
          setEdges((v) => (v.x === x ? v : { ...v, x }));
        }}
        scrollEventThrottle={32}
      >
        {items.map((item) => {
          const on = chosen.includes(item.key);
          const look = on ? chosenLook : plain;
          const color = on ? chosenLook.ink : colors.muted;
          const pill = (
            <Pressable
              key={item.key}
              onLayout={(e) => lefts.current.set(item.key, e.nativeEvent.layout.x)}
              onPress={() => {
                if (!on) haptics.selection();
                onChange(item.key);
              }}
              accessibilityRole="button"
              accessibilityState={{ selected: on }}
              // The slop makes the pill's target the 44 a finger needs without spacing the row out.
              hitSlop={{ top: (TOUCH - CHIP_H) / 2, bottom: (TOUCH - CHIP_H) / 2 }}
              style={({ pressed }) => (pressed && !on ? { opacity: 0.6 } : null)}
            >
              <View
                style={{
                  minHeight: CHIP_H,
                  paddingHorizontal: 12,
                  // Round, as the mockups' chips: a pill you press to filter.
                  borderRadius: CHIP_H / 2,
                  overflow: "hidden",
                  ...look.rim,
                  borderWidth: look.rimWidth,
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 6,
                }}
              >
                <LinearGradient
                  colors={look.fill}
                  locations={look.locations}
                  start={GLASS_START}
                  end={GLASS_END}
                  style={StyleSheet.absoluteFill}
                />
                <RNText
                  maxFontSizeMultiplier={CHROME_MAX_SCALE}
                  style={[systemText("caption", on ? weights.semibold : weights.regular), { color }]}
                >
                  {item.label}
                </RNText>
                {item.count !== undefined ? <Count value={item.count} size={13} color={color} /> : null}
              </View>
            </Pressable>
          );
          if (!item.divider) return pill;
          return (
            <View key={item.key} style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              <View
                style={{ width: 1, height: TOOL_H / 2, backgroundColor: colors.line }}
                accessibilityElementsHidden
                importantForAccessibility="no"
              />
              {pill}
            </View>
          );
        })}
      </ScrollView>
      {fades.left ? (
        <LinearGradient
          pointerEvents="none"
          colors={[bg, `${bg}00`]}
          start={{ x: 0, y: 0 }}
          end={{ x: 1, y: 0 }}
          style={[styles.fade, { left: 0 }]}
        />
      ) : null}
      {fades.right ? (
        <LinearGradient
          pointerEvents="none"
          colors={[`${bg}00`, bg]}
          start={{ x: 0, y: 0 }}
          end={{ x: 1, y: 0 }}
          style={[styles.fade, { right: 0 }]}
        />
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  // Wide enough to read as a fade, narrow enough that a chip under it is still read.
  fade: { position: "absolute", top: 0, bottom: 4, width: 28 },
});
