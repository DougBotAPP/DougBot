import { BlurView } from "expo-blur";
import { LinearGradient } from "expo-linear-gradient";
import { memo, useEffect, useRef, useState } from "react";
import { AccessibilityInfo, Platform, Pressable, Text as RNText, StyleSheet, View } from "react-native";
import Animated, {
  useAnimatedStyle,
  useSharedValue,
  withSequence,
  withSpring,
  withTiming,
} from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import Svg, { Circle, Path, Rect } from "react-native-svg";
import { DB_FONTES } from "../brand/tokens";
import { barTint, GLASS_END, GLASS_START, glassInk, glassLook, pendingDot, stageLook } from "./glass-look";
import { haptics } from "./haptics";
import { TabPill } from "./motion/TabPill";
import { useTheme } from "./theme";
import { CHROME_MAX_SCALE } from "./type-scale";

/** The five places' glyphs (the mockups' own lines, 24 grid, stroke 1.6). */
export type PlaceGlyph = "chat" | "portal" | "decisions" | "review" | "tools";

export interface TabBarItem {
  key: string;
  label: string;
  glyph: PlaceGlyph;
  /** Something waits here: a dot over the glyph. */
  dot: boolean;
  /** Read after the label by a screen reader ("3 waiting"). */
  a11y?: string;
}

/** The chosen glyph's pop as the pill arrives. */
const POP = { damping: 12, stiffness: 320, mass: 0.6 };

/** The bar's height, its sides' margin, and the room a tab root keeps under its list for it (`tabBarRoom`). */
export const TAB_BAR_H = 64;
const SIDE = 14;
/** The bar floats this far over the home indicator's room (the mockups' 24 over a 34 indicator). */
export const tabBarBottom = (safeBottom: number) => Math.max(safeBottom - 10, 12);
/** What a scrolling tab root keeps free at its end so the last row clears the floating bar. */
export const tabBarRoom = (safeBottom: number) => tabBarBottom(safeBottom) + TAB_BAR_H + 16;

/** Reduce Transparency (iOS): the bars go solid, as the system's own. */
export function useReducedTransparency(): boolean {
  const [on, setOn] = useState(false);
  useEffect(() => {
    let alive = true;
    AccessibilityInfo.isReduceTransparencyEnabled?.()
      .then((v) => {
        if (alive) setOn(v);
      })
      .catch(() => {});
    const sub = AccessibilityInfo.addEventListener("reduceTransparencyChanged", setOn);
    return () => {
      alive = false;
      sub.remove();
    };
  }, []);
  return on;
}

/** Real blur only where it is cheap and wanted: iOS, transparency not reduced. Android gets the opaque tint. */
export const blurHere = (reducedTransparency: boolean) => Platform.OS === "ios" && !reducedTransparency;

function Glyph({ name, color, size = 19 }: { name: PlaceGlyph; color: string; size?: number }) {
  const p = {
    stroke: color,
    strokeWidth: 1.6,
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
    fill: "none",
  };
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24" accessible={false}>
      {name === "chat" ? <Path d="M4 5h16v11H9l-5 4z" {...p} /> : null}
      {name === "portal" ? (
        <>
          <Path d="M3 20V9l9-5 9 5v11" {...p} />
          <Path d="M9 20v-6h6v6" {...p} />
        </>
      ) : null}
      {name === "decisions" ? (
        <>
          <Circle cx={12} cy={12} r={9} {...p} />
          <Path d="M8 12l3 3 5-6" {...p} />
        </>
      ) : null}
      {name === "review" ? (
        <>
          <Rect x={3} y={5} width={18} height={14} rx={3} {...p} />
          <Path d="M10 9l5 3-5 3z" {...p} />
        </>
      ) : null}
      {name === "tools" ? (
        <>
          <Rect x={4} y={4} width={7} height={7} rx={2} {...p} />
          <Rect x={13} y={4} width={7} height={7} rx={2} {...p} />
          <Rect x={4} y={13} width={7} height={7} rx={2} {...p} />
          <Rect x={13} y={13} width={7} height={7} rx={2} {...p} />
        </>
      ) : null}
    </Svg>
  );
}

const Tab = memo(function Tab({
  item,
  selected,
  onPress,
  onLongPress,
}: {
  item: TabBarItem;
  selected: boolean;
  onPress: (key: string) => void;
  onLongPress: (key: string) => void;
}) {
  const { scheme, reducedMotion } = useTheme();
  const ink = glassInk(scheme);
  const dot = pendingDot(scheme);
  const k = useSharedValue(1);
  const first = useRef(true);
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    if (selected && !reducedMotion) k.value = withSequence(withTiming(0.86, { duration: 90 }), withSpring(1, POP));
  }, [selected, reducedMotion, k]);
  const pop = useAnimatedStyle(() => ({ transform: [{ scale: k.value }] }));
  const glyphColor = selected ? (scheme === "dark" ? "#C5FF52" : ink.green) : ink.ink3;
  return (
    <Pressable
      onPress={() => onPress(item.key)}
      onLongPress={() => onLongPress(item.key)}
      accessibilityRole="tab"
      accessibilityState={{ selected }}
      accessibilityLabel={item.a11y ? `${item.label}, ${item.a11y}` : item.label}
      style={styles.tab}
    >
      {/* The chosen tab's glass is the bar's one sliding pill (`TabPill`); the glyph pops as it arrives. */}
      <Animated.View style={pop}>
        <Glyph name={item.glyph} color={glyphColor} />
      </Animated.View>
      {item.dot ? (
        <View
          style={[
            styles.dot,
            { backgroundColor: dot.color, borderColor: dot.edge, borderWidth: scheme === "dark" ? 0 : 1.5 },
          ]}
        />
      ) : null}
      <RNText
        numberOfLines={1}
        maxFontSizeMultiplier={CHROME_MAX_SCALE}
        style={[styles.label, { color: selected ? ink.ink : ink.ink3 }]}
      >
        {item.label}
      </RNText>
    </Pressable>
  );
});

export interface FloatingTabBarProps {
  items: readonly TabBarItem[];
  /** The key of the tab on show. */
  current: string;
  onSelect(key: string): void;
  /** A press on the tab already on show (back to its top). */
  onReselect?(key: string): void;
}

/**
 * The floating glass tab bar of the redesign (rule 3: exactly Conversas, Portal, Decisões, Revisão, Ferramentas): one
 * of the four layers with a real blur (iOS; an opaque tint on Android and with Reduce Transparency), its rim a
 * per-side border, the chosen tab in clear glass, a dot where something waits. Under it a static fade into the stage,
 * so the list's end goes soft behind it as in the mockups.
 */
export function FloatingTabBar({ items, current, onSelect, onReselect }: FloatingTabBarProps) {
  const { scheme } = useTheme();
  const safe = useSafeAreaInsets();
  const reduced = useReducedTransparency();
  const blurred = blurHere(reduced);
  const card = glassLook(scheme, "card");
  const bottom = tabBarBottom(safe.bottom);
  const stage = stageLook(scheme).base;
  // The bar's inner width (its padding off), for the sliding pill.
  const [inner, setInner] = useState(0);
  const press = (key: string) => {
    if (key === current) onReselect?.(key);
    else {
      haptics.selection();
      onSelect(key);
    }
  };
  return (
    <View pointerEvents="box-none" style={[styles.host, { height: bottom + TAB_BAR_H + 56 }]}>
      <LinearGradient
        pointerEvents="none"
        colors={[`${stage}00`, `${stage}CC`, stage]}
        locations={[0, 0.55, 1]}
        style={StyleSheet.absoluteFill}
      />
      <View
        accessibilityRole="tablist"
        onLayout={(e) => setInner(e.nativeEvent.layout.width - 12 - 2 * card.rimWidth)}
        style={[
          styles.bar,
          { bottom, ...card.rim, borderWidth: card.rimWidth },
          Platform.OS === "ios" ? (scheme === "dark" ? styles.lift : styles.liftLight) : null,
        ]}
      >
        <View style={[StyleSheet.absoluteFill, styles.clip]}>
          {blurred ? (
            <BlurView intensity={40} tint={scheme === "dark" ? "dark" : "light"} style={StyleSheet.absoluteFill} />
          ) : null}
          <View style={[StyleSheet.absoluteFill, { backgroundColor: barTint(scheme, blurred) }]} />
          <LinearGradient
            colors={card.fill}
            locations={card.locations}
            start={GLASS_START}
            end={GLASS_END}
            style={StyleSheet.absoluteFill}
          />
        </View>
        <TabPill index={items.findIndex((i) => i.key === current)} count={items.length} width={inner} />
        {items.map((item) => (
          <Tab key={item.key} item={item} selected={item.key === current} onPress={press} onLongPress={press} />
        ))}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  host: { position: "absolute", left: 0, right: 0, bottom: 0 },
  bar: {
    position: "absolute",
    left: SIDE,
    right: SIDE,
    height: TAB_BAR_H,
    borderRadius: TAB_BAR_H / 2,
    flexDirection: "row",
    padding: 6,
  },
  // One soft shadow under the bar on iOS only: one layer for the whole bar, never per row.
  lift: { shadowColor: "#000", shadowOpacity: 0.35, shadowRadius: 18, shadowOffset: { width: 0, height: 12 } },
  liftLight: { shadowColor: "#0D0E0C", shadowOpacity: 0.1, shadowRadius: 14, shadowOffset: { width: 0, height: 8 } },
  clip: { borderRadius: TAB_BAR_H / 2, overflow: "hidden" },
  tab: { flex: 1, alignItems: "center", justifyContent: "center", gap: 3, borderRadius: 26 },
  label: { fontFamily: DB_FONTES.texto500, fontSize: 9.5, lineHeight: 12 },
  dot: { position: "absolute", top: 7, left: "57%", width: 7, height: 7, borderRadius: 4 },
});
