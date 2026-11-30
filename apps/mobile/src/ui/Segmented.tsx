import { LinearGradient } from "expo-linear-gradient";
import { useEffect, useRef, useState } from "react";
import { Pressable, Text as RNText, StyleSheet, View } from "react-native";
import Animated, { Easing, useAnimatedStyle, useSharedValue, withTiming } from "react-native-reanimated";
import { Count } from "./Count";
import type { FiltersProps } from "./Filters";
import { GLASS_END, GLASS_START, glassLook } from "./glass-look";
import { haptics } from "./haptics";
import { Icon } from "./Icon";
import { TOOL_H, TOUCH } from "./rhythm";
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
const RADIUS = 12;
/** A screen's views: the button ruler's 48. */
const PAGE_H = 48;
const PAGE_RADIUS = Math.round(PAGE_H * 0.3);

/**
 * A segmented control (the redesign's `.seg`): a glass track, the selected segment in clear glass; the plate slides to
 * a new choice. Rims are per-side borders, never shadows.
 */
export function Segmented({ items, value, onChange, wide = false, size }: SegmentedProps) {
  const page = size === "page";
  const height = page ? PAGE_H : TOOL_H;
  const radius = page ? PAGE_RADIUS : RADIUS;
  const { colors, motion, reducedMotion, scheme } = useTheme();
  const dark = scheme === "dark";
  const track = glassLook(scheme, "card");
  // Dark keeps the glass track and lit clear cell; light uses a recessed neutral track with a crisp white plate so
  // the selected choice stands out on both the ice stage and inside white glass cards (never white on white).
  const cell = glassLook(scheme, "clear");
  const [boxes, setBoxes] = useState<Record<string, { x: number; width: number }>>({});
  const at = boxes[value];
  const x = useSharedValue(0);
  const width = useSharedValue(0);
  // The first place is taken at once; only a change of choice slides.
  const placed = useRef(false);
  useEffect(() => {
    if (!at) return;
    const timing = {
      duration: reducedMotion || !placed.current ? 0 : motion.base,
      easing: Easing.bezier(...motion.out),
    };
    x.value = withTiming(at.x, timing);
    width.value = withTiming(at.width, timing);
    placed.current = true;
  }, [at, x, width, reducedMotion, motion]);
  const plate = useAnimatedStyle(() => ({ transform: [{ translateX: x.value }], width: width.value }));
  const raised = dark
    ? { ...cell.rim, borderWidth: cell.rimWidth, overflow: "hidden" as const }
    : {
        backgroundColor: colors.raised,
        borderColor: "rgba(13, 14, 12, 0.1)",
        borderWidth: 1,
        overflow: "hidden" as const,
      };
  const cellFill = dark ? (
    <LinearGradient
      colors={cell.fill}
      locations={cell.locations}
      start={GLASS_START}
      end={GLASS_END}
      style={StyleSheet.absoluteFill}
    />
  ) : null;
  return (
    <View
      style={{
        flexDirection: "row",
        padding: PAD,
        borderRadius: radius,
        overflow: "hidden",
        ...(dark
          ? { ...track.rim, borderWidth: track.rimWidth }
          : { backgroundColor: "rgba(13, 14, 12, 0.065)", borderColor: "rgba(13, 14, 12, 0.09)", borderWidth: 1 }),
        alignSelf: wide ? "stretch" : "flex-start",
      }}
      accessibilityRole="tablist"
    >
      {dark ? (
        <LinearGradient
          colors={track.fill}
          locations={track.locations}
          start={GLASS_START}
          end={GLASS_END}
          style={StyleSheet.absoluteFill}
        />
      ) : null}
      {at ? (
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
              setBoxes((b) =>
                b[item.key]?.x === left && b[item.key]?.width === w ? b : { ...b, [item.key]: { x: left, width: w } },
              );
            }}
            style={({ pressed }) => [
              wide === "fit" ? { flexGrow: 1, flexShrink: 1 } : wide ? { flex: 1 } : null,
              pressed && !on ? { opacity: 0.6 } : null,
            ]}
            // The slop gives a segment the 44 a finger needs, past the track's own padding (a page's is 48 already).
            hitSlop={{
              top: Math.max(0, (TOUCH - height) / 2) + PAD,
              bottom: Math.max(0, (TOUCH - height) / 2) + PAD,
            }}
          >
            <View
              style={[
                {
                  // Inside the track's inset: the control is a toolbar's 32.
                  minHeight: TOOL_H - 2 * PAD,
                  paddingHorizontal: 12,
                  borderRadius: radius - PAD,
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "center",
                  gap: 6,
                },
                // A screen's views: the button's height, less the same inset.
                page ? { minHeight: PAGE_H - 2 * PAD } : null,
                on && !at ? raised : null,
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
}
