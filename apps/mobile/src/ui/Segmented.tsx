import { memo, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, Text as RNText, View } from "react-native";
import Animated, { useAnimatedStyle, useSharedValue, withSpring } from "react-native-reanimated";
import { Count } from "./Count";
import type { FiltersProps } from "./Filters";
import { GlassFill } from "./GlassFill";
import { glassLook } from "./glass-look";
import { haptics } from "./haptics";
import { Icon } from "./Icon";
import { TOOL_H, TOUCH } from "./rhythm";
import { NATIVE_SEGMENTED, SegmentedNative } from "./SegmentedNative";
import { SIMPLE_LAYOUT, useSimpleMode } from "./simple-mode";
import { systemText } from "./Text";
import { useTheme } from "./theme";
import { CHROME_MAX_SCALE, weights } from "./type-scale";

export type SegmentedProps = Omit<FiltersProps, "value"> & {
  /** The one chosen (a segmented control holds one group). */
  value: string;
  /**
   * As wide as its box, the segments sharing it evenly (a screen's views, as an agent's Hoje · Acesso · Memória).
   * `fit`: each as wide as its words first, so long labels stay on one line (a form's choice).
   */
  wide?: boolean | "fit";
  /**
   * `page`: the views of a whole screen (an agent's Hoje · Acesso · Memória). As tall as the screen's own button (48),
   * its words a size up: at a toolbar's 32 it read as a filter beside a 48 button and 52 rows.
   */
  size?: "page";
};

/** The track's inset around the segments; a segment's corner is the track's less it, so the two stay concentric. */
const PAD = 4;
/** 30% of the control's height, as every control's corner. */
const RADIUS = 14;
/** A screen's views: the button ruler's 48. */
const PAGE_H = 48;
const PAGE_RADIUS = 16;
const PLATE_SPRING = { mass: 1, damping: 22, stiffness: 320 } as const;

/**
 * A segmented control (the redesign's `.seg`): a recessed glass well track, the selected segment an elevated luminous
 * lens; the plate glides via spring physics to a new choice. Rims are directional per-side borders, never shadows.
 */
export const Segmented = memo(function Segmented(props: SegmentedProps) {
  const simple = useSimpleMode();
  const { items, value, onChange, wide } = props;
  // Words alone across the whole width: on iOS the system's own control (doug-0070's addendum 2026-12-07). Counts,
  // icons, drawn labels and segments sized to their words keep ours, which the system's can't show.
  const words: string[] = [];
  for (const item of items) if (typeof item.label === "string" && !item.count && !item.icon) words.push(item.label);
  if (NATIVE_SEGMENTED && wide === true && words.length === items.length && !simple) {
    return (
      <SegmentedNative
        labels={words}
        index={Math.max(
          0,
          items.findIndex((item) => item.key === value),
        )}
        onIndex={(n) => {
          const picked = items[n];
          if (picked && picked.key !== value) onChange(picked.key);
        }}
      />
    );
  }
  return <OwnSegmented {...props} />;
});

/** The app's own segmented control: Android, the board, and what the system's can't show. */
const OwnSegmented = memo(function OwnSegmented({ items, value, onChange, wide = false, size }: SegmentedProps) {
  const page = size === "page";
  const height = page ? PAGE_H : TOOL_H;
  const simple = useSimpleMode();
  const radius = simple ? SIMPLE_LAYOUT.cardRadius : page ? PAGE_RADIUS : RADIUS;
  const { colors, reducedMotion, scheme } = useTheme();
  const track = glassLook(scheme, "well", simple);
  // The chosen lens: pure white elevated card in light, bright clear glass step in dark.
  const cell = glassLook(scheme, simple ? "plate" : scheme === "light" ? "card" : "clear", simple);
  const boxesRef = useRef<Record<string, { x: number; width: number }>>({});
  const [ready, setReady] = useState(false);
  const valueRef = useRef(value);
  valueRef.current = value;
  const reducedRef = useRef(reducedMotion);
  reducedRef.current = reducedMotion;
  const x = useSharedValue(0);
  const width = useSharedValue(0);
  // The first place is taken at once; only a change of choice slides.
  const placed = useRef(false);
  useEffect(() => {
    const at = boxesRef.current[value];
    if (!at) return;
    if (reducedMotion || !placed.current) {
      x.value = at.x;
      width.value = at.width;
    } else {
      x.value = withSpring(at.x, PLATE_SPRING);
      width.value = withSpring(at.width, PLATE_SPRING);
    }
    placed.current = true;
  }, [value, x, width, reducedMotion]);
  const plate = useAnimatedStyle(() => ({ transform: [{ translateX: x.value }], width: width.value }));
  // The chosen segment: clear glass with its rim (the mockups' `.seg span.s`).
  const raised = useMemo(() => ({ ...cell.rim, borderWidth: cell.rimWidth, overflow: "hidden" as const }), [cell]);
  const hitSlop = useMemo(
    () => ({
      top: Math.max(0, (TOUCH - height) / 2) + PAD,
      bottom: Math.max(0, (TOUCH - height) / 2) + PAD,
    }),
    [height],
  );
  const cellFill = <GlassFill look={cell} />;
  return (
    <View
      style={{
        flexDirection: "row",
        padding: PAD,
        borderRadius: radius,
        overflow: "hidden",
        ...track.rim,
        borderWidth: track.rimWidth,
        alignSelf: wide ? "stretch" : "flex-start",
      }}
      accessibilityRole="tablist"
    >
      <GlassFill look={track} />
      {ready ? (
        <Animated.View
          pointerEvents="none"
          style={[{ position: "absolute", left: 0, top: PAD, bottom: PAD, borderRadius: radius - PAD }, raised, plate]}
        >
          {cellFill}
        </Animated.View>
      ) : null}
      {items.map((item) => {
        const on = item.key === value;
        return (
          <Pressable
            key={item.key}
            onPress={() => {
              if (!on) haptics.selection();
              onChange(item.key);
            }}
            accessibilityRole="tab"
            accessibilityState={{ selected: on }}
            accessibilityLabel={item.accessibilityLabel}
            onLayout={(e) => {
              const { x: left, width: w } = e.nativeEvent.layout;
              const prev = boxesRef.current[item.key];
              if (prev && prev.x === left && prev.width === w) return;
              boxesRef.current[item.key] = { x: left, width: w };
              if (item.key === valueRef.current) {
                if (reducedRef.current || !placed.current) {
                  x.value = left;
                  width.value = w;
                } else {
                  x.value = withSpring(left, PLATE_SPRING);
                  width.value = withSpring(w, PLATE_SPRING);
                }
                placed.current = true;
                setReady(true);
              }
            }}
            style={({ pressed }) => [
              wide === "fit" ? { flexGrow: 1, flexShrink: 1 } : wide ? { flex: 1 } : null,
              pressed && !on ? { opacity: 0.6 } : null,
            ]}
            // The slop gives a segment the 44 a finger needs, past the track's own padding (a page's is 48 already).
            hitSlop={hitSlop}
          >
            <View
              style={[
                {
                  // Inside the track's inset: the control is a toolbar's 32.
                  minHeight: TOOL_H - 2 * PAD,
                  paddingHorizontal: 14,
                  borderRadius: radius - PAD,
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "center",
                  gap: 6,
                },
                // A screen's views: the button's height, less the same inset.
                page ? { minHeight: PAGE_H - 2 * PAD } : null,
                on && !ready ? raised : null,
              ]}
            >
              {item.icon ? <Icon name={item.icon} size={13} color={on ? colors.ink : colors.muted} /> : null}
              <RNText
                maxFontSizeMultiplier={CHROME_MAX_SCALE}
                // A segment's word never breaks in two ("Cronogra/ma"): it shrinks a little to keep its line.
                numberOfLines={1}
                adjustsFontSizeToFit
                minimumFontScale={0.75}
                style={[
                  systemText(page ? "callout" : "footnote", weights.medium),
                  { color: on ? colors.ink : colors.muted },
                ]}
              >
                {item.label}
              </RNText>
              {item.count !== undefined ? (
                <Count value={item.count} size={13} color={on ? colors.ink : colors.muted} />
              ) : null}
            </View>
          </Pressable>
        );
      })}
    </View>
  );
});
