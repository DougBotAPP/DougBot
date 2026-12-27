import { memo, type ReactNode, useCallback, useEffect, useState } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import Animated, {
  FadeIn,
  LayoutAnimationConfig,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
} from "react-native-reanimated";
import { DB_FONTES } from "@/brand/tokens";
import { readValueSync, STORED, writeValue } from "@/lib/storage";
import { Count, Icon, IconButton, LIST_INSET, SCREEN_X, Text, useReducedMotion, useTheme, weights } from "@/ui";
import { glassInk } from "@/ui/glass-look";
import { useColors } from "../shared/hooks";
import {
  HOME_SECTIONS,
  type HomeSection,
  parseCollapsed,
  parseHomeCollapsed,
  toggleCollapsed,
  toggleHomeCollapsed,
} from "./logic";

/**
 * The sections the person collapsed, remembered across launches: Conversas' by default, or another list's
 * (`store`, `keys`: the Threads tab's Missões and Threads; null `keys`: any ids, Agentes' groups).
 */
export function useCollapsedSections<K extends string = HomeSection>(
  store: string = STORED.homeCollapsed,
  keys: readonly K[] | null = HOME_SECTIONS as unknown as readonly K[],
) {
  const [collapsed, setCollapsed] = useState<K[]>(() => parseCollapsed(readValueSync(store), keys));
  /** Any change to the list, remembered (Conversas' parts: open or close them all, `features/chats/sectors.ts`). */
  const change = useCallback(
    (edit: (list: K[]) => K[]) => {
      setCollapsed((list) => {
        const next = edit(list);
        void writeValue(store, next.length > 0 ? JSON.stringify(next) : null);
        return next;
      });
    },
    [store],
  );
  const toggle = useCallback((key: K) => change((list) => toggleCollapsed(list, key, keys)), [change, keys]);
  return { collapsed, toggle, change };
}

/** Conversas' closed sections, remembered: the fixed ones and the channel categories (any key, ADR 0080). */
export function useHomeCollapsed() {
  const [collapsed, setCollapsed] = useState<string[]>(() => parseHomeCollapsed(readValueSync(STORED.homeCollapsed)));
  const toggle = useCallback((key: string) => {
    setCollapsed((list) => {
      const next = toggleHomeCollapsed(list, key);
      void writeValue(STORED.homeCollapsed, next.length > 0 ? JSON.stringify(next) : null);
      return next;
    });
  }, []);
  return { collapsed, toggle };
}

const SectionChevron = memo(function SectionChevron({
  collapsed,
  reduced,
  color,
}: {
  collapsed: boolean;
  reduced: boolean;
  color: string;
}) {
  const angle = useSharedValue(collapsed ? -90 : 0);
  useEffect(() => {
    const next = collapsed ? -90 : 0;
    angle.value = reduced ? next : withTiming(next, { duration: 200 });
  }, [collapsed, reduced, angle]);
  const chevron = useAnimatedStyle(() => ({
    transform: [{ rotate: `${angle.value}deg` }],
  }));
  return (
    <Animated.View style={chevron}>
      <Icon name="chev" size={15} color={color} />
    </Animated.View>
  );
});

/**
 * A section of Conversas: the title, its count (medium, faint) and a chevron that
 * turns when collapsed; tapping the header collapses or opens it.
 */
export const CollapsibleSection = memo(function CollapsibleSection({
  title,
  count,
  collapsed,
  onToggle,
  menu,
  menuDots = true,
  mark,
  summary,
  kept,
  panel = false,
  children,
}: {
  title: string;
  count: number;
  collapsed: boolean;
  onToggle: () => void;
  /**
   * A channel category's or a setor's menu, for who may change it: a long press on the header, and a "…" before the
   * chevron, so it is found without knowing the long press.
   */
  menu?: { label: string; onPress: () => void };
  /** False: the menu is on the long press alone, no "…" (Conversas' sector parts, one each would crowd the list). */
  menuDots?: boolean;
  /** Before the title: a sector's mark. */
  mark?: ReactNode;
  /** In the header while closed, before the chevron, and said with the title (a sector part: who works, unread). */
  summary?: { node: ReactNode; label: string } | null;
  /** Shown while closed (a category's unread channels). */
  kept?: ReactNode;
  /** Its rows in the site's panel (Início): a rounded card one step above the stage, inset from the sides. */
  panel?: boolean;
  children: ReactNode;
}) {
  const c = useColors();
  const { scheme } = useTheme();
  const reduced = useReducedMotion();
  // The redesign (rule 12's lists): Início's rows sit on the stage, no card around them.
  const box = (node: ReactNode) => (panel ? <View style={styles.panel}>{node}</View> : node);
  const heading = (
    <Text
      variant={mark ? "label" : "small"}
      tone="ink"
      style={[styles.title, panel ? [styles.panelTitle, { color: glassInk(scheme).ink3 }] : null]}
      accessibilityRole="header"
      numberOfLines={mark ? undefined : 1}
    >
      {panel ? title.toUpperCase() : title}
    </Text>
  );
  const activity = collapsed && summary ? summary.node : null;
  const label = mark ? `${title}, ${count}` : title;
  return (
    <View>
      <Pressable
        onPress={onToggle}
        {...(menu
          ? {
              onLongPress: menu.onPress,
              delayLongPress: 380,
              accessibilityActions: [{ name: "menu", label: menu.label }],
              onAccessibilityAction: (e: { nativeEvent: { actionName: string } }) => {
                if (e.nativeEvent.actionName === "menu") menu.onPress();
              },
            }
          : {})}
        accessibilityRole="button"
        accessibilityLabel={collapsed && summary ? `${label}, ${summary.label}` : label}
        accessibilityState={{ expanded: !collapsed }}
        style={({ pressed }) => [
          styles.head,
          mark ? styles.partHead : null,
          panel ? styles.panelHead : null,
          pressed && styles.pressed,
        ]}
      >
        {mark ? (
          <View style={styles.partContent}>
            <View style={styles.partTitle}>
              {mark}
              {heading}
              <Count value={count} size={11} inverted fill={glassInk(scheme).hair} color={c.muted} />
            </View>
            {activity}
          </View>
        ) : (
          <>
            {heading}
            {panel ? null : <Count value={count} size={15} weight={weights.medium} color={c.faint} />}
            <View style={styles.grow} />
            {activity}
          </>
        )}
        {menu && menuDots && !panel ? (
          <View style={styles.menu}>
            <IconButton icon="more" small label={menu.label} onPress={menu.onPress} />
          </View>
        ) : null}
        {panel ? null : <SectionChevron collapsed={collapsed} reduced={reduced} color={c.faint} />}
      </Pressable>
      {collapsed && kept ? box(kept) : null}
      {/* Opened while the list shows, its rows fade in; open when the list mounts, they just show. */}
      <LayoutAnimationConfig skipEntering>
        {collapsed ? null : (
          <Animated.View entering={reduced ? undefined : FadeIn.duration(160)}>{box(children)}</Animated.View>
        )}
      </LayoutAnimationConfig>
    </View>
  );
});

/**
 * The hairline where one half of a list ends (the pinned, the groups, the agents and people), 8 above and 8 below:
 * drawn, never said (ui-polish rule 77).
 */
export function HalfLine() {
  const c = useColors();
  return (
    <View
      accessible={false}
      importantForAccessibility="no-hide-descendants"
      accessibilityElementsHidden
      style={[styles.half, { backgroundColor: c.line }]}
    />
  );
}

/** "Ver todos os agentes" under a section's first rows, aligned with the text column (`.more`). */
export function SeeAllRow({
  label,
  onPress,
  inset = LIST_INSET,
}: {
  label: string;
  onPress: () => void;
  /** Where the words of the rows over it start (`CONVO_INSET` under conversations). */
  inset?: number;
}) {
  const c = useColors();
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      style={({ pressed }) => [styles.more, { paddingLeft: inset }, pressed && { backgroundColor: c.sunken }]}
    >
      <Text variant="small" tone="muted" style={styles.medium}>
        {label}
      </Text>
      <Icon name="right" size={15} color={c.muted} />
    </Pressable>
  );
}

const styles = StyleSheet.create({
  // The kit's `SectionHeader` box: the screen's sides (SCREEN_X), 24 above and 8 below (the rhythm in eights).
  head: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingTop: 24,
    paddingHorizontal: SCREEN_X,
    paddingBottom: 8,
  },
  // The redesign's label (`.sec`): 22 from the side like every label, 14 above and 4 below.
  panelHead: { paddingTop: 14, paddingHorizontal: 22, paddingBottom: 4 },
  // 44 with its 20-point line: a finger's target, and a list of closed parts still reads as one.
  partHead: { paddingTop: 14, paddingBottom: 10 },
  partContent: {
    flex: 1,
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  partTitle: { flexDirection: "row", alignItems: "center", gap: 8, maxWidth: "100%" },
  pressed: { opacity: 0.6 },
  panel: { overflow: "hidden" },
  panelTitle: { fontFamily: DB_FONTES.texto500, fontWeight: "500", fontSize: 10.5, letterSpacing: 1.5 },
  countPill: { minWidth: 22, height: 20, paddingHorizontal: 7, alignItems: "center", justifyContent: "center" },
  title: { fontWeight: "600", flexShrink: 1 },
  // The toolbar's 32 over the title's 20-point line: the header keeps its height.
  menu: { marginVertical: -6 },
  grow: { flex: 1 },
  more: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingVertical: 12,
    paddingRight: 16,
  },
  medium: { fontWeight: "500" },
  half: { height: Math.min(1, StyleSheet.hairlineWidth * 2), marginVertical: 8, marginHorizontal: SCREEN_X },
});
