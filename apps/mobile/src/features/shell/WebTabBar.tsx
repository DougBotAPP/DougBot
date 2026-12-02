import type { BottomTabBarProps } from "expo-router/tabs";
import { Platform, Pressable, Text as RNText, StyleSheet, View } from "react-native";
import { DB_FONTES } from "@/brand/tokens";
import { TAB_BADGE } from "@/lib/nav";
import { useTheme } from "@/ui";
import { TabGlyphSvg } from "@/ui/TabGlyphSvg";
import { CHROME_MAX_SCALE } from "@/ui/type-scale";
import {
  type ResolvedPlace,
  TAB_INDICATOR,
  TAB_LIME,
  WEB_TAB_BAR_HEIGHT,
  WEB_TAB_BAR_SIDE_INSET,
  webTabBarBottom,
} from "./places";

export interface WebTabBarProps extends BottomTabBarProps {
  tabs: readonly ResolvedPlace[];
}

/**
 * Floating translucent bottom tab bar for the phone app's web build (react-native-web / screen harness).
 * Imitates iOS 26's floating glass tab pill at the bottom of the screen, respecting the bottom safe area,
 * while reusing the exact same resolved places, order, icons, labels, badges and active styling as `NativeTabs`.
 */
export function WebTabBar({ state, emitter, navigateToTab, insets, tabs }: WebTabBarProps) {
  const { scheme, colors } = useTheme();
  const lime = TAB_LIME[scheme];
  const indicator = TAB_INDICATOR[scheme];
  const dark = scheme === "dark";
  const bottom = webTabBarBottom(insets.bottom);
  const badgeRing = dark ? "rgba(24, 26, 25, 0.92)" : "rgba(250, 251, 249, 0.95)";

  return (
    <View pointerEvents="box-none" style={[styles.wrap, { paddingBottom: bottom }]}>
      <View
        accessibilityRole="tablist"
        style={[styles.pill, dark ? styles.pillDark : styles.pillLight, WEB_GLASS_STYLE]}
      >
        {tabs.map((tab) => {
          const routeIndex = state.routes.findIndex((r) => r.name === tab.route);
          const route = routeIndex >= 0 ? state.routes[routeIndex] : undefined;
          const focused = routeIndex === state.index;
          const onPress = () => {
            if (!route) return;
            const event = emitter.emit({
              type: "tabPress",
              target: route.key,
              canPreventDefault: true,
            });
            if (!focused && !event.defaultPrevented) {
              navigateToTab(route.key);
            }
          };
          return (
            <Pressable
              key={tab.route}
              onPress={onPress}
              accessibilityRole="tab"
              accessibilityState={{ selected: focused }}
              aria-selected={focused}
              accessibilityLabel={tab.a11y ? `${tab.label}, ${tab.a11y}` : tab.label}
              style={({ pressed }) => [
                styles.item,
                focused ? { backgroundColor: indicator } : null,
                pressed ? styles.pressed : null,
              ]}
            >
              <View style={styles.iconBox}>
                <TabGlyphSvg glyph={tab.glyph} selected={focused} color={focused ? lime : colors.faint} size={22} />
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
                  { color: focused ? colors.ink : colors.faint },
                ]}
              >
                {tab.label}
              </RNText>
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}

const WEB_GLASS_STYLE =
  Platform.OS === "web"
    ? ({
        backdropFilter: "blur(24px) saturate(180%)",
        WebkitBackdropFilter: "blur(24px) saturate(180%)",
      } as object)
    : null;

const styles = StyleSheet.create({
  wrap: {
    position: "absolute",
    left: 0,
    right: 0,
    bottom: 0,
    paddingHorizontal: WEB_TAB_BAR_SIDE_INSET,
    alignItems: "center",
  },
  pill: {
    width: "100%",
    maxWidth: 440,
    height: WEB_TAB_BAR_HEIGHT,
    borderRadius: WEB_TAB_BAR_HEIGHT / 2,
    borderWidth: 1,
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: 5,
    paddingVertical: 4,
    gap: 2,
  },
  pillDark: {
    backgroundColor: "rgba(24, 26, 25, 0.76)",
    borderColor: "rgba(255, 255, 255, 0.14)",
    ...(Platform.OS === "web"
      ? ({ boxShadow: "0 10px 30px rgba(0, 0, 0, 0.48), inset 0 1px 0 rgba(255, 255, 255, 0.10)" } as object)
      : null),
  },
  pillLight: {
    backgroundColor: "rgba(250, 251, 249, 0.82)",
    borderColor: "rgba(13, 14, 12, 0.10)",
    ...(Platform.OS === "web"
      ? ({ boxShadow: "0 8px 24px rgba(13, 14, 12, 0.14), inset 0 1px 0 rgba(255, 255, 255, 0.90)" } as object)
      : null),
  },
  item: {
    flex: 1,
    minWidth: 0,
    height: "100%",
    borderRadius: (WEB_TAB_BAR_HEIGHT - 8) / 2,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 2,
    gap: 2,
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
    top: -4,
    right: -10,
    minWidth: 17,
    height: 17,
    borderRadius: 9,
    borderWidth: 1.5,
    paddingHorizontal: 4,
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
    fontSize: 10,
    lineHeight: 12,
    letterSpacing: -0.15,
    textAlign: "center",
  },
  labelSelected: {
    fontFamily: DB_FONTES.titulo700,
  },
});
