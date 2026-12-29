import type { BottomTabBarProps } from "expo-router/tabs";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { type LayoutChangeEvent, Pressable, Text as RNText, StyleSheet, useWindowDimensions, View } from "react-native";
import Animated, { ReduceMotion, useAnimatedStyle, useSharedValue, withSpring } from "react-native-reanimated";
import { DB_FONTES } from "@/brand/tokens";
import { TAB_BADGE } from "@/lib/nav";
import { useTheme } from "@/ui";
import { SIMPLE_LAYOUT, useSimpleMode } from "@/ui/simple-mode";
import { TabGlyphSvg } from "@/ui/TabGlyphSvg";
import { CHROME_MAX_SCALE } from "@/ui/type-scale";
import { ANDROID_TAB_PILL_PAD_X, ANDROID_TAB_PILL_RADIUS, androidActivePillFrame } from "./android-tab-bar-logic";
import { floatingTabWords, type ResolvedPlace, TAB_INDICATOR, TAB_LIME, WEB_TAB_BAR_HEIGHT } from "./places";

export interface FloatingTabProps extends BottomTabBarProps {
  tabs: readonly ResolvedPlace[];
}

const androidSpring = { damping: 20, stiffness: 280, mass: 1, reduceMotion: ReduceMotion.Never } as const;
const webSpring = { damping: 20, stiffness: 240, mass: 1 } as const;

/** The platforms share slot geometry and navigation. Only Android reports a physical selection. */
export function useFloatingTabs(
  { state, emitter, navigateToTab, tabs }: FloatingTabProps,
  motion: boolean,
  platform: "web" | "android",
  onSelection?: () => void,
) {
  const web = platform === "web";
  const spring = web ? webSpring : androidSpring;
  const radius = web ? WEB_TAB_BAR_HEIGHT / 2 - 4 : ANDROID_TAB_PILL_RADIUS - 4;
  const { t } = useTranslation();
  const { scheme, colors } = useTheme();
  const { fontScale } = useWindowDimensions();
  const simple = useSimpleMode();
  const moves = motion && !simple;
  const lime = colors.accent ?? (simple ? colors.ink : TAB_LIME[scheme]);
  const indicator = simple || colors.accent ? colors.chosen : TAB_INDICATOR[scheme];
  const dark = scheme === "dark";
  const badgeRing = dark ? "rgba(24, 26, 25, 0.92)" : "rgba(250, 251, 249, 0.95)";

  const [pillWidth, setPillWidth] = useState(0);
  const activeRouteName = state.routes[state.index]?.name;
  const activeSlot = tabs.findIndex((tab) => tab.route === activeRouteName);
  const { slotWidth, targetX } = androidActivePillFrame(Math.max(0, activeSlot), tabs.length, pillWidth);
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
    lensX.value = moves ? withSpring(targetX, spring) : targetX;
  }, [targetX, pillWidth, moves, lensX, spring]);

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
    onSelection?.();
    const event = emitter.emit({ type: "tabPress", target: route.key, canPreventDefault: true });
    if (!focused && !event.defaultPrevented) navigateToTab(route.key);
  };

  const borderRadius = simple ? SIMPLE_LAYOUT.buttonRadius : radius;
  const items = (
    <>
      {slotWidth > 0 ? (
        <Animated.View
          pointerEvents="none"
          style={[
            styles.lens,
            {
              borderRadius,
              backgroundColor: indicator,
              borderColor: dark ? "rgba(156, 250, 5, 0.16)" : "rgba(63, 133, 0, 0.14)",
              borderTopColor: web
                ? dark
                  ? "rgba(206, 255, 99, 0.34)"
                  : "rgba(93, 190, 0, 0.28)"
                : dark
                  ? "rgba(206, 255, 99, 0.38)"
                  : "rgba(93, 190, 0, 0.30)",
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
            aria-selected={web ? focused : undefined}
            accessibilityLabel={tab.a11y ? `${tab.label}, ${tab.a11y}` : tab.label}
            style={({ pressed }) => [
              styles.item,
              { borderRadius },
              focused && slotWidth <= 0 ? { backgroundColor: indicator } : null,
              pressed ? styles.pressed : null,
            ]}
          >
            <View style={styles.iconBox}>
              <TabGlyphSvg glyph={tab.glyph} selected={focused} color={focused ? lime : colors.ink2} size={22} />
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
    </>
  );
  return { items, onPillLayout, dark, simple, lime, colors, activeRouteName, press, indicator };
}

const styles = StyleSheet.create({
  simpleLens: { borderRadius: SIMPLE_LAYOUT.buttonRadius, borderColor: "transparent", borderTopColor: "transparent" },
  item: {
    flex: 1,
    minWidth: 0,
    height: "100%",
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
    borderWidth: 1,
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
