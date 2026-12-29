import { LinearGradient } from "expo-linear-gradient";
import { memo, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Text as RNText, ScrollView, type ScrollViewInstance, StyleSheet, View } from "react-native";
import { Count } from "./Count";
import { type FilterFades, type FilterMetrics, INITIAL_FILTER_FADES, nextFilterFades } from "./filters-state";
import { GlassFill } from "./GlassFill";
import { type GlassLook, glassLook } from "./glass-look";
import { haptics } from "./haptics";
import { Icon } from "./Icon";
import type { IconName } from "./icons.data";
import { PressScale } from "./PressScale";
import { PAGE_X, TOOL_H, TOUCH } from "./rhythm";
import { SIMPLE_LAYOUT, useSimpleMode } from "./simple-mode";
import { systemText } from "./Text";
import { useTheme } from "./theme";
import { CHROME_MAX_SCALE, weights } from "./type-scale";

/** A chip's height (the mockups' `.chip`: 12-point words, 6 above and below). */
const CHIP_H = 30;

/** A chip's mark (`FilterItem.mark`): a sector's, drawn at this size by its caller. */
export const FILTER_MARK = 16;
const MARK = FILTER_MARK;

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
  /** A small picture before the words (Filters only): a sector's mark. Decorative, the label says what it is. */
  mark?: ReactNode;
  /** Starts another group of the same row (Filters only): a quiet rule before it. */
  divider?: boolean;
}

export interface FiltersProps {
  items: FilterItem[];
  /** The chosen key, or one per group when the row holds several groups (Revisão: who, kind, open or all). */
  value: string | readonly string[];
  onChange: (key: string) => void;
  /** A chip held down (a person's own category: its options), given its key; said to screen readers as its action. */
  onHold?: { label: (key: string) => string; run: (key: string) => void; keys: readonly string[] };
  /** A "+" at the row's end, a glass circle of the chips' height (rule 16a): what makes one more of them. */
  add?: { label: string; onPress: () => void };
}

const CHIP_HIT_SLOP = { top: (TOUCH - CHIP_H) / 2, bottom: (TOUCH - CHIP_H) / 2 } as const;

const FilterChip = memo(function FilterChip({
  item,
  on,
  look,
  color,
  lineColor,
  simple,
  held,
  onChange,
  onItemLayout,
}: {
  item: FilterItem;
  on: boolean;
  look: GlassLook;
  color: string;
  lineColor: string;
  simple: boolean;
  held: FiltersProps["onHold"] | undefined;
  onChange: (key: string) => void;
  onItemLayout: (key: string, x: number) => void;
}) {
  const pill = (
    <PressScale
      to={0.95}
      fill={false}
      haptic={false}
      onPress={() => {
        if (!on) haptics.selection();
        onChange(item.key);
      }}
      {...(held
        ? {
            onLongPress: () => {
              haptics.selection();
              held.run(item.key);
            },
            delayLongPress: 380,
            accessibilityActions: [{ name: "menu", label: held.label(item.key) }],
            onAccessibilityAction: (e: { nativeEvent: { actionName: string } }) => {
              if (e.nativeEvent.actionName === "menu") held.run(item.key);
            },
          }
        : {})}
      accessibilityRole="button"
      accessibilityState={{ selected: on }}
      // The slop makes the pill's target the 44 a finger needs without spacing the row out.
      hitSlop={CHIP_HIT_SLOP}
    >
      <View
        style={{
          minHeight: CHIP_H,
          paddingHorizontal: 14,
          // A mark at the start stands as far from the pill's end as from its top (the kit's `nest`).
          ...(item.mark ? { paddingLeft: (CHIP_H - MARK) / 2 } : {}),
          // Round, as the mockups' chips: a pill you press to filter.
          borderRadius: simple ? SIMPLE_LAYOUT.buttonRadius : CHIP_H / 2,
          overflow: "hidden",
          ...look.rim,
          borderWidth: look.rimWidth,
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
        }}
      >
        <GlassFill look={look} />
        {item.mark ? <View>{item.mark}</View> : null}
        <RNText
          maxFontSizeMultiplier={CHROME_MAX_SCALE}
          style={[systemText("caption", on ? weights.semibold : weights.regular), { color }]}
        >
          {item.label}
        </RNText>
        {item.count !== undefined ? <Count value={item.count} size={13} color={color} /> : null}
      </View>
    </PressScale>
  );
  if (!item.divider) {
    return <View onLayout={(e) => onItemLayout(item.key, e.nativeEvent.layout.x)}>{pill}</View>;
  }
  return (
    <View
      onLayout={(e) => onItemLayout(item.key, e.nativeEvent.layout.x)}
      style={{ flexDirection: "row", alignItems: "center", gap: 8 }}
    >
      <View
        style={{ width: 1, height: TOOL_H / 2, backgroundColor: lineColor }}
        accessibilityElementsHidden
        importantForAccessibility="no"
      />
      {pill}
    </View>
  );
});

/**
 * Horizontal glass chips over a list (the redesign's `.chip`): the chosen one tactile lime with directional specular
 * bevel in both themes, the others a faint glass plate, each rim a per-side border, no shadow. The row follows the
 * chosen one when it changes from outside.
 */
export function Filters({ items, value, onChange, onHold, add }: FiltersProps) {
  const simple = useSimpleMode();
  const { colors, scheme } = useTheme();
  const chosenLook = useMemo(() => glassLook(scheme, "green", simple, colors), [scheme, simple, colors]);
  const plain = useMemo(() => glassLook(scheme, "plate", simple), [scheme, simple]);
  const row = useRef<ScrollViewInstance>(null);
  const lefts = useRef(new Map<string, number>());
  const chosenSet = useMemo(() => new Set(typeof value === "string" ? [value] : value), [value]);
  const holdKeySet = useMemo(() => (onHold ? new Set(onHold.keys) : null), [onHold]);
  // A row of groups: it follows the one alone; with several chosen, the one tapped is already in sight.
  const follow = typeof value === "string" ? value : null;
  useEffect(() => {
    const left = follow === null ? undefined : lefts.current.get(follow);
    if (left !== undefined) row.current?.scrollTo({ x: Math.max(0, left - PEEK), animated: true });
  }, [follow]);
  // A soft fade on the side that has more chips (the redesign): the row says it scrolls, no chip ends cut hard.
  // Keep numeric scroll geometry in a ref so scrolling only triggers a React render when a fade edge flips.
  const metricsRef = useRef<FilterMetrics>({ width: 0, content: 0, x: 0 });
  const fadesRef = useRef<FilterFades>(INITIAL_FILTER_FADES);
  const [fades, setFades] = useState<FilterFades>(INITIAL_FILTER_FADES);
  const syncFades = useCallback(() => {
    const next = nextFilterFades(fadesRef.current, metricsRef.current);
    if (next !== fadesRef.current) {
      fadesRef.current = next;
      setFades(next);
    }
  }, []);
  const onItemLayout = useCallback((key: string, x: number) => {
    lefts.current.set(key, x);
  }, []);
  const bg = colors.bg.slice(0, 7);
  return (
    <View style={[{ flexGrow: 0, flexShrink: 0 }, add ? styles.withAdd : null]}>
      <View style={add ? styles.scrollPart : undefined}>
        <ScrollView
          ref={row}
          horizontal
          showsHorizontalScrollIndicator={false}
          keyboardShouldPersistTaps="handled"
          // A ScrollView grows and shrinks by default: in a screen's column beside another one, the chips took half the
          // height, and under a list that fills the rest (the tasks board) they were squeezed and cut at the bottom.
          style={{ flexGrow: 0, flexShrink: 0 }}
          contentContainerStyle={{ gap: 6, paddingLeft: PAGE_X, paddingRight: add ? 8 : PAGE_X, paddingBottom: 4 }}
          onLayout={(e) => {
            metricsRef.current.width = e.nativeEvent.layout.width;
            syncFades();
          }}
          onContentSizeChange={(content) => {
            metricsRef.current.content = content;
            syncFades();
          }}
          onScroll={(e) => {
            metricsRef.current.x = Math.round(e.nativeEvent.contentOffset.x);
            syncFades();
          }}
          scrollEventThrottle={32}
        >
          {items.map((item) => {
            const on = chosenSet.has(item.key);
            return (
              <FilterChip
                key={item.key}
                item={item}
                on={on}
                look={on ? chosenLook : plain}
                color={on ? chosenLook.ink : colors.muted}
                lineColor={colors.line}
                simple={simple}
                held={holdKeySet?.has(item.key) ? onHold : undefined}
                onChange={onChange}
                onItemLayout={onItemLayout}
              />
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
      {add ? (
        <View style={styles.addSpot}>
          <PressScale
            to={0.9}
            fill={false}
            haptic={false}
            onPress={() => {
              haptics.selection();
              add.onPress();
            }}
            accessibilityRole="button"
            accessibilityLabel={add.label}
            hitSlop={{ top: (TOUCH - CHIP_H) / 2, bottom: (TOUCH - CHIP_H) / 2, left: 4, right: 4 }}
          >
            <View style={[styles.add, { ...plain.rim, borderWidth: plain.rimWidth }]}>
              <GlassFill look={plain} />
              {/* In a view of its own: on the web a bare svg paints under the fill laid over it. */}
              <View>
                <Icon name="plus" size={14} color={colors.muted} />
              </View>
            </View>
          </PressScale>
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  // With a "+": the chips scroll on its left, the "+" stays in sight at the row's end, the page's side from the edge.
  withAdd: { flexDirection: "row", alignItems: "flex-start" },
  scrollPart: { flex: 1, minWidth: 0 },
  addSpot: { marginRight: PAGE_X },
  // A round glass "+" of the chips' height, centred in it as the chips' words are.
  add: {
    width: CHIP_H,
    height: CHIP_H,
    borderRadius: CHIP_H / 2,
    overflow: "hidden",
    alignItems: "center",
    justifyContent: "center",
  },
  // Wide enough to read as a fade, narrow enough that a chip under it is still read.
  fade: { position: "absolute", top: 0, bottom: 4, width: 28 },
});
