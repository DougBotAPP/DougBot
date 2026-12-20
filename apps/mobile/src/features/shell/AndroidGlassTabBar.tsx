import type { BottomTabBarProps } from "expo-router/tabs";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { type LayoutChangeEvent, Pressable, Text as RNText, StyleSheet, useWindowDimensions, View } from "react-native";
import Animated, { ReduceMotion, useAnimatedStyle, useSharedValue, withSpring } from "react-native-reanimated";
import { DB_FONTES } from "@/brand/tokens";
import { recordAction } from "@/lib/breadcrumbs";
import { TAB_BADGE } from "@/lib/nav";
import { haptics, Icon, useTheme } from "@/ui";
import { Glass } from "@/ui/Glass";
import { useLightMotion } from "@/ui/motion/light";
import { SIMPLE_LAYOUT, useSimpleMode } from "@/ui/simple-mode";
import { TabGlyphSvg } from "@/ui/TabGlyphSvg";
import { CHROME_MAX_SCALE } from "@/ui/type-scale";
import { CookingGlyph } from "../issues/CookingGlyph";
import {
  ANDROID_TAB_PILL_GAP,
  ANDROID_TAB_PILL_PAD_X,
  ANDROID_TAB_PILL_RADIUS,
  androidActivePillFrame,
  androidShowSearchOrb,
} from "./android-tab-bar-logic";
import {
  ANDROID_SEARCH_ORB_GAP,
  ANDROID_SEARCH_ORB_SIZE,
  ANDROID_TAB_BAR_HEIGHT,
  ANDROID_TAB_BAR_SIDE_INSET,
  androidTabBarBottom,
  floatingTabWords,
  type ResolvedPlace,
  SEARCH_TAB_ROUTE,
  TAB_INDICATOR,
  TAB_LIME,
  withCooking,
} from "./places";
import { useCookingVisibility } from "./useCookingVisibility";

export interface AndroidGlassTabBarProps extends BottomTabBarProps {
  tabs: readonly ResolvedPlace[];
}

/** The active capsule's glide: firm and quick, and the same on every phone (Reduce Motion is read by `useLightMotion`). */
const LENS_SPRING = { damping: 20, stiffness: 280, mass: 1, reduceMotion: ReduceMotion.Never } as const;

/**
 * Android's floating glass tab bar: the four places in one pill that floats over the list above the system's
 * navigation (gesture handle or three buttons), its active place a lime capsule that glides between them on the UI
 * thread, and Buscar a round glass button apart beside it, as iOS 26 draws its own. No shadow: the glass edge is a
 * light bevel, brighter on top. The places, words, badges and colors are the ones every bar shares (`useTabPlaces`).
 */
export function AndroidGlassTabBar({ state, emitter, navigateToTab, insets, tabs: places }: AndroidGlassTabBarProps) {
  const { t } = useTranslation();
  const { scheme, colors } = useTheme();
  const motion = useLightMotion();
  const { fontScale, width } = useWindowDimensions();
  const tabs = withCooking(
    places,
    useCookingVisibility().visible && (width >= 300 || state.routes[state.index]?.name === "cook"),
  );
  const simple = useSimpleMode();
  const moves = motion && !simple;
  const lime = colors.accent ?? (simple ? colors.ink : TAB_LIME[scheme]);
  const indicator = simple || colors.accent ? colors.chosen : TAB_INDICATOR[scheme];
  const dark = scheme === "dark";
  const bevel = simple ? styles.simpleEdge : dark ? BEVEL.dark : BEVEL.light;
  const badgeRing = dark ? "rgba(24, 26, 25, 0.92)" : "rgba(250, 251, 249, 0.95)";

  const [pillWidth, setPillWidth] = useState(0);
  const activeRouteName = state.routes[state.index]?.name;
  const activeSlot = tabs.findIndex((tab) => tab.route === activeRouteName);
  const { slotWidth, targetX } = androidActivePillFrame(Math.max(0, activeSlot), tabs.length, pillWidth);
  const tint = dark ? "rgba(22,24,23,0.95)" : "rgba(246,248,245,0.96)";
  const { labels, fontSize: labelSize } = floatingTabWords(
    tabs,
    slotWidth,
    Math.min(fontScale, CHROME_MAX_SCALE),
    t("shell.more"),
    t("mobile.compactChats"),
  );
  const lensX = useSharedValue(targetX);
  useEffect(() => {
    if (pillWidth <= 0) return;
    lensX.value = moves ? withSpring(targetX, LENS_SPRING) : targetX;
  }, [targetX, pillWidth, moves, lensX]);

  const lensStyle = useAnimatedStyle(() => ({
    opacity: activeSlot >= 0 && slotWidth > 0 ? 1 : 0,
    width: slotWidth,
    transform: [{ translateX: Number.isFinite(lensX.value) ? lensX.value : 0 }],
  }));

  const onPillLayout = (e: LayoutChangeEvent) => {
    const w = e.nativeEvent.layout.width;
    if (Number.isFinite(w) && w > 0 && Math.abs(w - pillWidth) > 0.5) setPillWidth(w);
  };

  const press = (routeName: string) => {
    const route = state.routes.find((r) => r.name === routeName);
    if (!route) return;
    const focused = state.routes[state.index]?.key === route.key;
    haptics.selection();
    recordAction("Tabs", "select");
    const event = emitter.emit({ type: "tabPress", target: route.key, canPreventDefault: true });
    if (!focused && !event.defaultPrevented) navigateToTab(route.key);
  };

  const withOrb = androidShowSearchOrb(tabs.length) && state.routes.some((r) => r.name === SEARCH_TAB_ROUTE);
  const searchFocused = activeRouteName === SEARCH_TAB_ROUTE;

  return (
    <View
      pointerEvents="box-none"
      style={[
        styles.wrap,
        simple && {
          paddingHorizontal: 4,
          backgroundColor: colors.bg,
          borderTopWidth: StyleSheet.hairlineWidth,
          borderTopColor: colors.line,
        },
        { paddingBottom: androidTabBarBottom(insets.bottom) },
      ]}
    >
      <View pointerEvents="box-none" style={[styles.row, simple && { gap: 0 }]}>
        <Glass solid={simple} liquid intensity={55} tint={tint} style={[styles.pill, bevel]}>
          <View onLayout={onPillLayout} accessibilityRole="tablist" style={styles.track}>
            {slotWidth > 0 ? (
              <Animated.View
                pointerEvents="none"
                style={[
                  styles.lens,
                  {
                    backgroundColor: indicator,
                    borderColor: dark ? "rgba(156, 250, 5, 0.16)" : "rgba(63, 133, 0, 0.14)",
                    borderTopColor: dark ? "rgba(206, 255, 99, 0.38)" : "rgba(93, 190, 0, 0.30)",
                  },
                  simple && styles.simpleLens,
                  colors.accent && { borderColor: colors.accent, borderTopColor: colors.accent },
                  lensStyle,
                ]}
              />
            ) : null}
            {tabs.map((tab, index) => {
              const focused = tab.route === activeRouteName;
              return (
                <Pressable
                  key={tab.route}
                  onPress={() => press(tab.route)}
                  accessibilityRole="tab"
                  accessibilityState={{ selected: focused }}
                  aria-selected={focused}
                  accessibilityLabel={
                    tab.place === "cooking"
                      ? t("missions.cooking.title")
                      : tab.a11y
                        ? `${tab.label}, ${tab.a11y}`
                        : tab.label
                  }
                  style={({ pressed }) => [
                    styles.item,
                    simple && styles.simpleLens,
                    focused && slotWidth <= 0 ? { backgroundColor: indicator } : null,
                    pressed ? styles.pressed : null,
                  ]}
                >
                  <View style={styles.iconBox}>
                    {tab.place === "cooking" ? (
                      <CookingGlyph color={simple ? colors.ink : focused ? lime : colors.ink2} size={22} />
                    ) : (
                      <TabGlyphSvg
                        glyph={tab.glyph}
                        selected={focused}
                        color={simple ? colors.ink : focused ? lime : colors.ink2}
                        size={22}
                      />
                    )}
                    {tab.badge ? (
                      <View style={[styles.badge, { backgroundColor: TAB_BADGE.background, borderColor: badgeRing }]}>
                        <RNText
                          numberOfLines={1}
                          maxFontSizeMultiplier={CHROME_MAX_SCALE}
                          style={[styles.badgeText, { color: TAB_BADGE.text }]}
                        >
                          {tab.badge}
                        </RNText>
                      </View>
                    ) : null}
                  </View>
                  <RNText
                    numberOfLines={1}
                    maxFontSizeMultiplier={CHROME_MAX_SCALE}
                    style={[
                      styles.label,
                      focused ? styles.labelSelected : null,
                      { fontSize: labelSize, lineHeight: Math.ceil(labelSize * 1.2) },
                      { color: focused ? colors.ink : colors.ink2 },
                    ]}
                  >
                    {labels[index]}
                  </RNText>
                </Pressable>
              );
            })}
          </View>
        </Glass>
        {withOrb ? (
          <Pressable
            onPress={() => press(SEARCH_TAB_ROUTE)}
            accessibilityRole="button"
            accessibilityState={{ selected: searchFocused }}
            accessibilityLabel={t("mobile.find.title")}
            style={({ pressed }) => [styles.orbPress, pressed ? styles.pressed : null]}
          >
            <Glass
              solid={simple}
              liquid
              intensity={55}
              tint={tint}
              style={[styles.orb, bevel, simple && styles.simpleLens]}
            >
              {searchFocused ? <View style={[StyleSheet.absoluteFill, { backgroundColor: indicator }]} /> : null}
              <Icon name="search" size={22} color={searchFocused ? lime : colors.ink2} />
            </Glass>
          </Pressable>
        ) : null}
      </View>
    </View>
  );
}

/** The glass edge: a brighter top rim than the sides and bottom, light catching the bevel instead of a shadow. */
const BEVEL = {
  dark: {
    borderTopColor: "rgba(255, 255, 255, 0.24)",
    borderLeftColor: "rgba(255, 255, 255, 0.10)",
    borderRightColor: "rgba(255, 255, 255, 0.10)",
    borderBottomColor: "rgba(255, 255, 255, 0.05)",
  },
  light: {
    borderTopColor: "rgba(255, 255, 255, 0.95)",
    borderLeftColor: "rgba(13, 14, 12, 0.08)",
    borderRightColor: "rgba(13, 14, 12, 0.08)",
    borderBottomColor: "rgba(13, 14, 12, 0.12)",
  },
} as const;

const styles = StyleSheet.create({
  wrap: {
    position: "absolute",
    left: 0,
    right: 0,
    bottom: 0,
    paddingHorizontal: ANDROID_TAB_BAR_SIDE_INSET,
  },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: ANDROID_SEARCH_ORB_GAP,
  },
  simpleEdge: { borderRadius: 0, borderWidth: 0 },
  simpleLens: { borderRadius: SIMPLE_LAYOUT.buttonRadius, borderColor: "transparent", borderTopColor: "transparent" },
  pill: {
    flex: 1,
    minWidth: 0,
    height: ANDROID_TAB_BAR_HEIGHT,
    borderRadius: ANDROID_TAB_PILL_RADIUS,
    borderWidth: 1,
    overflow: "hidden",
  },
  track: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: ANDROID_TAB_PILL_PAD_X,
    paddingVertical: 4,
    gap: ANDROID_TAB_PILL_GAP,
  },
  item: {
    flex: 1,
    minWidth: 0,
    height: "100%",
    borderRadius: ANDROID_TAB_PILL_RADIUS - 4,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 2,
    gap: 2,
  },
  lens: {
    position: "absolute",
    left: ANDROID_TAB_PILL_PAD_X,
    top: 4,
    bottom: 4,
    borderRadius: ANDROID_TAB_PILL_RADIUS - 4,
    borderWidth: 1,
  },
  orbPress: {
    width: ANDROID_SEARCH_ORB_SIZE,
    height: ANDROID_SEARCH_ORB_SIZE,
    borderRadius: ANDROID_SEARCH_ORB_SIZE / 2,
  },
  orb: {
    width: ANDROID_SEARCH_ORB_SIZE,
    height: ANDROID_SEARCH_ORB_SIZE,
    borderRadius: ANDROID_SEARCH_ORB_SIZE / 2,
    borderWidth: 1,
    overflow: "hidden",
    alignItems: "center",
    justifyContent: "center",
  },
  pressed: {
    opacity: 0.78,
  },
  iconBox: {
    width: 24,
    height: 24,
    alignItems: "center",
    justifyContent: "center",
  },
  badge: {
    position: "absolute",
    top: -5,
    right: -10,
    minWidth: 17,
    height: 17,
    borderRadius: 9,
    borderWidth: 1.5,
    paddingHorizontal: 3,
    alignItems: "center",
    justifyContent: "center",
  },
  badgeText: {
    fontFamily: DB_FONTES.titulo700,
    fontSize: 10,
    lineHeight: 12,
    textAlign: "center",
  },
  label: {
    fontFamily: DB_FONTES.texto500,
    letterSpacing: -0.15,
    textAlign: "center",
  },
  labelSelected: {
    fontFamily: DB_FONTES.titulo700,
  },
});
