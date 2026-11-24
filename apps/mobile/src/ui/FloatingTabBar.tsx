import { type AgentPresetColor, gradientOf, mixHex } from "@dougbot/ui/agent/engine";
import { CREATE_RISE, CREATE_SPRING, createTileIn } from "@dougbot/ui/motion/micro";
import { BlurView } from "expo-blur";
import { LinearGradient } from "expo-linear-gradient";
import { memo, type ReactNode, useEffect, useRef, useState } from "react";
import {
  AccessibilityInfo,
  BackHandler,
  Platform,
  Pressable,
  Text as RNText,
  StyleSheet,
  useWindowDimensions,
  View,
} from "react-native";
import Animated, {
  interpolate,
  useAnimatedStyle,
  useSharedValue,
  withSequence,
  withSpring,
  withTiming,
} from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import Svg, { Circle, Path, Rect } from "react-native-svg";
import { scheduleOnRN } from "react-native-worklets";
import { DB_FONTES } from "../brand/tokens";
import { barTint, GLASS_END, GLASS_START, glassInk, glassLook, pendingDot, stageLook } from "./glass-look";
import { haptics } from "./haptics";
import { Icon, type IconName } from "./Icon";
import { TabLight } from "./motion/TabLight";
import { PressScale } from "./PressScale";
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

/** The chosen tab's glyph rises this far to make room for its word, which only the chosen tab shows. */
const LIFT = 7;
const LIFT_SPRING = { damping: 16, stiffness: 300, mass: 0.7 };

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
  const on = useSharedValue(selected ? 1 : 0);
  const first = useRef(true);
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    if (reducedMotion) {
      on.value = withTiming(selected ? 1 : 0, { duration: 160 });
      return;
    }
    on.value = withSpring(selected ? 1 : 0, LIFT_SPRING);
    if (selected) k.value = withSequence(withTiming(0.86, { duration: 90 }), withSpring(1, POP));
  }, [selected, reducedMotion, k, on]);
  const glyph = useAnimatedStyle(() => ({
    transform: [{ translateY: -LIFT * on.value }, { scale: k.value }],
  }));
  const word = useAnimatedStyle(() => ({
    opacity: on.value,
    transform: [{ translateY: (1 - on.value) * 5 }],
  }));
  const glyphColor = selected ? lightOf(scheme) : ink.ink3;
  return (
    <Pressable
      onPress={() => onPress(item.key)}
      onLongPress={() => onLongPress(item.key)}
      accessibilityRole="tab"
      accessibilityState={{ selected }}
      accessibilityLabel={item.a11y ? `${item.label}, ${item.a11y}` : item.label}
      style={({ pressed }) => [styles.tab, pressed && !selected ? { backgroundColor: ink.hair } : null]}
    >
      {/* The chosen tab is marked by the bar's one sliding light (`TabLight`); its glyph rises and its word fades in. */}
      <Animated.View style={glyph}>
        <Glyph name={item.glyph} color={glyphColor} />
        {item.dot ? (
          <View
            style={[
              styles.dot,
              { backgroundColor: dot.color, borderColor: dot.edge, borderWidth: scheme === "dark" ? 0 : 1.5 },
            ]}
          />
        ) : null}
      </Animated.View>
      <Animated.View pointerEvents="none" style={[styles.word, word]}>
        <RNText
          numberOfLines={1}
          adjustsFontSizeToFit
          minimumFontScale={0.85}
          maxFontSizeMultiplier={CHROME_MAX_SCALE}
          style={[styles.label, { color: ink.ink }]}
        >
          {item.label}
        </RNText>
      </Animated.View>
    </Pressable>
  );
});

/** The light and the chosen glyph: the app's lime in dark, its deep green in light. */
const lightOf = (scheme: "dark" | "light") => (scheme === "dark" ? "#C5FF52" : "#3F8500");

/** One thing the Create panel starts: its word, a short hint, its icon on a soft tile of its color. */
export interface CreateTile {
  key: string;
  label: string;
  sub: string;
  icon: IconName;
  color: AgentPresetColor;
  onPress(): void;
}

export interface CreatePanel {
  /** The panel's title ("Criar"). */
  title: string;
  /** What a screen reader hears of the "+" closed and open. */
  openLabel: string;
  closeLabel: string;
  tiles: readonly CreateTile[];
}

export interface FloatingTabBarProps {
  items: readonly TabBarItem[];
  /** The key of the tab on show. */
  current: string;
  onSelect(key: string): void;
  /** A press on the tab already on show (back to its top). */
  onReselect?(key: string): void;
  /** The "+" at the bar's end and what it opens. None: the bar is its tabs alone. */
  create?: CreatePanel;
}

/**
 * The floating glass tab bar of the redesign (rule 3: Conversas, Portal, Decisões, Revisão, Ferramentas, then the
 * "+"): one of the four layers with a real blur (iOS; an opaque tint on Android and with Reduce Transparency), its rim
 * a per-side border, the chosen tab marked by a light on the bar's top edge that stretches from tab to tab, its glyph
 * risen over its word, a dot where something waits. The "+" grows the bar itself up into the Create panel (the "+"
 * turning into an "×", the tiles coming in one after the other) over a dimmed screen; a tap outside, the "×", Android's
 * back or a tile puts it away (docs/adr/doug-0060-animations.md, addendum 2026-11-24). Under it a static fade into the
 * stage, so the list's end goes soft behind it as in the mockups.
 */
export function FloatingTabBar({ items, current, onSelect, onReselect, create }: FloatingTabBarProps) {
  const { scheme, reducedMotion } = useTheme();
  const safe = useSafeAreaInsets();
  const screen = useWindowDimensions();
  const reduced = useReducedTransparency();
  const blurred = blurHere(reduced);
  const card = glassLook(scheme, "card");
  const bottom = tabBarBottom(safe.bottom);
  const stage = stageLook(scheme).base;
  const rim = card.rimWidth;
  // The tabs' row width, for the sliding light.
  const [row, setRow] = useState(0);
  // Open is the wish; `shown` holds the full-screen layer until the panel has finished closing.
  const [open, setOpen] = useState(false);
  const [shown, setShown] = useState(false);
  const p = useSharedValue(0);
  const panelH = useSharedValue(0);
  useEffect(() => {
    if (open) setShown(true);
    const to = open ? 1 : 0;
    const done = (finished?: boolean) => {
      "worklet";
      if (finished && to === 0) scheduleOnRN(setShown, false);
    };
    p.value = reducedMotion ? withTiming(to, { duration: 180 }, done) : withSpring(to, CREATE_SPRING, done);
  }, [open, reducedMotion, p]);
  useEffect(() => {
    if (!open) return;
    const sub = BackHandler.addEventListener("hardwareBackPress", () => {
      setOpen(false);
      return true;
    });
    return () => sub.remove();
  }, [open]);
  const press = (key: string) => {
    if (key === current) onReselect?.(key);
    else {
      haptics.selection();
      onSelect(key);
    }
  };
  const toggle = () => {
    haptics.light();
    setOpen((o) => !o);
  };
  const start = (tile: CreateTile) => {
    setOpen(false);
    tile.onPress();
  };
  const closedRadius = TAB_BAR_H / 2;
  const grow = useAnimatedStyle(() => ({
    height: TAB_BAR_H + p.value * Math.max(0, panelH.value - 2),
    borderRadius: interpolate(p.value, [0, 1], [closedRadius, PANEL_RADIUS]),
  }));
  const clipRadius = useAnimatedStyle(() => ({
    borderRadius: interpolate(p.value, [0, 1], [closedRadius, PANEL_RADIUS]),
  }));
  const tabsFade = useAnimatedStyle(() => ({ opacity: interpolate(p.value, [0, 0.4], [1, 0], "clamp") }));
  const dim = useAnimatedStyle(() => ({ opacity: interpolate(p.value, [0, 1], [0, 1], "clamp") }));
  const foot = bottom + TAB_BAR_H + 56;
  return (
    <View pointerEvents="box-none" style={[styles.host, { height: shown ? screen.height : foot }]}>
      <LinearGradient
        pointerEvents="none"
        colors={[`${stage}00`, `${stage}CC`, stage]}
        locations={[0, 0.55, 1]}
        style={[styles.fade, { height: foot }]}
      />
      {shown ? (
        <Animated.View style={[StyleSheet.absoluteFill, styles.dim, dim]}>
          <Pressable
            style={StyleSheet.absoluteFill}
            onPress={() => setOpen(false)}
            accessibilityRole="button"
            accessibilityLabel={create?.closeLabel}
          />
        </Animated.View>
      ) : null}
      <Animated.View
        style={[
          styles.bar,
          { bottom, ...card.rim, borderWidth: rim },
          Platform.OS === "ios" ? styles.lift : null,
          grow,
        ]}
      >
        <Animated.View style={[StyleSheet.absoluteFill, styles.clip, clipRadius]}>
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
          {create && shown ? (
            <View
              onLayout={(e) => {
                panelH.value = e.nativeEvent.layout.height;
              }}
              pointerEvents={open ? "box-none" : "none"}
              accessibilityElementsHidden={!open}
              importantForAccessibility={open ? "auto" : "no-hide-descendants"}
              style={[
                styles.panel,
                { left: PANEL_PAD - rim, right: PANEL_PAD - rim, bottom: TAB_BAR_H - 2 * rim - 2 },
                { paddingTop: PANEL_PAD - rim },
              ]}
            >
              <Rise p={p} i={0}>
                <RNText
                  accessibilityRole="header"
                  maxFontSizeMultiplier={CHROME_MAX_SCALE}
                  style={[styles.title, { color: glassInk(scheme).ink }]}
                >
                  {create.title}
                </RNText>
              </Rise>
              <View style={styles.grid}>
                {pairs(create.tiles).map((pair, r) => (
                  <View key={pair.map((t) => t.key).join()} style={styles.gridRow}>
                    {pair.map((tile, c) => (
                      <Rise key={tile.key} p={p} i={1 + r * 2 + c} style={styles.cell}>
                        <PanelTile tile={tile} onPress={() => start(tile)} />
                      </Rise>
                    ))}
                    {pair.length === 1 ? <View style={styles.cell} /> : null}
                  </View>
                ))}
              </View>
            </View>
          ) : null}
        </Animated.View>
        <View style={[styles.row, { height: TAB_BAR_H - 12 - 2 * rim }]}>
          <Animated.View
            accessibilityRole="tablist"
            pointerEvents={open ? "none" : "auto"}
            accessibilityElementsHidden={open}
            importantForAccessibility={open ? "no-hide-descendants" : "auto"}
            onLayout={(e) => setRow(e.nativeEvent.layout.width)}
            style={[styles.tabs, tabsFade]}
          >
            <TabLight
              index={items.findIndex((i) => i.key === current)}
              count={items.length}
              width={row}
              top={6}
              color={lightOf(scheme)}
            />
            {items.map((item) => (
              <Tab key={item.key} item={item} selected={item.key === current} onPress={press} onLongPress={press} />
            ))}
          </Animated.View>
          {create ? (
            <>
              <Animated.View style={[styles.rule, { backgroundColor: glassInk(scheme).ink3 }, tabsFade]} />
              <PlusButton p={p} open={open} label={open ? create.closeLabel : create.openLabel} onPress={toggle} />
            </>
          ) : null}
        </View>
      </Animated.View>
    </View>
  );
}

/** The panel's corners: the closed bar's half height gives way to a card's round corner. */
const PANEL_RADIUS = 28;
/** The panel's inside, as a card's (`--card-pad`); its tiles' corners nest in its own (28 − 16). */
const PANEL_PAD = 16;
const TILE_RADIUS = PANEL_RADIUS - PANEL_PAD;
/** The "+", the main action of the bar: 48, round, 8 from the bar's edge like from its top. */
const PLUS = 48;
/** Its iridescent face: soft pastels turning a half turn as the panel opens. */
const IRIS = ["#FFC9E6", "#CFE0FF", "#C9FFE8", "#FFF1BA", "#FFC9E6"] as const;

function pairs<T>(list: readonly T[]): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += 2) out.push(list.slice(i, i + 2));
  return out;
}

/** One of the panel's pieces coming in `i`-th: fading in as it rises the last few points. */
function Rise({ p, i, style, children }: { p: { value: number }; i: number; style?: object; children: ReactNode }) {
  const look = useAnimatedStyle(() => {
    const k = createTileIn(p.value, i);
    return { opacity: k, transform: [{ translateY: (1 - k) * CREATE_RISE }] };
  });
  return <Animated.View style={[style, look]}>{children}</Animated.View>;
}

function PlusButton({
  p,
  open,
  label,
  onPress,
}: {
  p: { value: number };
  open: boolean;
  label: string;
  onPress(): void;
}) {
  const turn = useAnimatedStyle(() => ({ transform: [{ rotate: `${45 * p.value}deg` }] }));
  const iris = useAnimatedStyle(() => ({ transform: [{ rotate: `${180 * p.value}deg` }] }));
  return (
    <PressScale
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ expanded: open }}
      style={styles.plus}
    >
      <View style={styles.plusClip}>
        <Animated.View style={[styles.iris, iris]}>
          <LinearGradient colors={IRIS} start={{ x: 0, y: 0 }} end={{ x: 1, y: 1 }} style={StyleSheet.absoluteFill} />
        </Animated.View>
      </View>
      <Animated.View style={turn}>
        <Icon name="plus" size={20} color="#16181C" />
      </Animated.View>
    </PressScale>
  );
}

function PanelTile({ tile, onPress }: { tile: CreateTile; onPress(): void }) {
  const { scheme, colors } = useTheme();
  const plate = glassLook(scheme, "plate");
  const ink = glassInk(scheme);
  const [light, deep] = gradientOf(tile.color);
  const dark = scheme === "dark";
  return (
    <PressScale
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={`${tile.label}, ${tile.sub}`}
      fill={false}
      style={[styles.tile, { ...plate.rim, borderWidth: plate.rimWidth }]}
      contentStyle={styles.tileInside}
    >
      <LinearGradient
        colors={plate.fill}
        locations={plate.locations}
        start={GLASS_START}
        end={GLASS_END}
        style={[StyleSheet.absoluteFill, styles.tileFill]}
      />
      <View style={[styles.tint, { backgroundColor: mixHex(colors.raised, light, dark ? 0.3 : 0.45) }]}>
        <Icon name={tile.icon} size={16} color={dark ? light : deep} />
      </View>
      <RNText numberOfLines={1} maxFontSizeMultiplier={CHROME_MAX_SCALE} style={[styles.tileLabel, { color: ink.ink }]}>
        {tile.label}
      </RNText>
      <RNText numberOfLines={2} maxFontSizeMultiplier={CHROME_MAX_SCALE} style={[styles.tileSub, { color: ink.ink3 }]}>
        {tile.sub}
      </RNText>
    </PressScale>
  );
}

const styles = StyleSheet.create({
  host: { position: "absolute", left: 0, right: 0, bottom: 0 },
  fade: { position: "absolute", left: 0, right: 0, bottom: 0 },
  dim: { backgroundColor: "rgba(0, 0, 0, 0.32)" },
  bar: {
    position: "absolute",
    left: SIDE,
    right: SIDE,
    height: TAB_BAR_H,
    borderRadius: TAB_BAR_H / 2,
    justifyContent: "flex-end",
    padding: 6,
  },
  // One soft shadow under the bar on iOS only: one layer for the whole bar, never per row.
  lift: { shadowColor: "#000", shadowOpacity: 0.35, shadowRadius: 18, shadowOffset: { width: 0, height: 12 } },
  clip: { borderRadius: TAB_BAR_H / 2, overflow: "hidden" },
  row: { flexDirection: "row", alignItems: "center" },
  tabs: { flex: 1, flexDirection: "row", alignSelf: "stretch" },
  tab: { flex: 1, alignItems: "center", justifyContent: "center", borderRadius: 26 },
  word: { position: "absolute", left: -12, right: -12, bottom: 5, alignItems: "center" },
  label: { fontFamily: DB_FONTES.texto500, fontSize: 9.5, lineHeight: 12 },
  dot: { position: "absolute", top: -2, right: -5, width: 7, height: 7, borderRadius: 4 },
  rule: { width: StyleSheet.hairlineWidth * 2, height: 24, marginHorizontal: 8, opacity: 0.35 },
  plus: {
    width: PLUS,
    height: PLUS,
    borderRadius: PLUS / 2,
    marginRight: 2,
    alignItems: "center",
    justifyContent: "center",
  },
  plusClip: { position: "absolute", top: 0, left: 0, right: 0, bottom: 0, borderRadius: PLUS / 2, overflow: "hidden" },
  // Larger than the button so its corners never show as it turns.
  iris: { position: "absolute", left: -12, top: -12, width: PLUS + 24, height: PLUS + 24 },
  panel: { position: "absolute", gap: 12 },
  title: { fontFamily: DB_FONTES.titulo800, fontSize: 20, lineHeight: 24 },
  grid: { gap: 8 },
  gridRow: { flexDirection: "row", gap: 8 },
  cell: { flex: 1 },
  tile: { borderRadius: TILE_RADIUS, overflow: "hidden" },
  tileInside: { padding: 12, gap: 4, alignItems: "flex-start" },
  tileFill: { borderRadius: TILE_RADIUS },
  tint: { width: 32, height: 32, borderRadius: 10, alignItems: "center", justifyContent: "center", marginBottom: 4 },
  tileLabel: { fontFamily: DB_FONTES.texto600, fontSize: 14, lineHeight: 18 },
  tileSub: { fontFamily: DB_FONTES.texto400, fontSize: 12, lineHeight: 16 },
});
