import { useTranslation } from "react-i18next";
import { Pressable, StyleSheet, View } from "react-native";
import { recordAction } from "@/lib/breadcrumbs";
import { haptics, Icon } from "@/ui";
import { Glass } from "@/ui/Glass";
import { useLightMotion } from "@/ui/motion/light";
import { SIMPLE_LAYOUT } from "@/ui/simple-mode";
import {
  ANDROID_TAB_PILL_GAP,
  ANDROID_TAB_PILL_PAD_X,
  ANDROID_TAB_PILL_RADIUS,
  androidShowSearchOrb,
} from "./android-tab-bar-logic";
import {
  ANDROID_SEARCH_ORB_GAP,
  ANDROID_SEARCH_ORB_SIZE,
  ANDROID_TAB_BAR_HEIGHT,
  ANDROID_TAB_BAR_SIDE_INSET,
  androidTabBarBottom,
  SEARCH_TAB_ROUTE,
} from "./places";
import { type FloatingTabProps, useFloatingTabs } from "./useFloatingTabs";

export type AndroidGlassTabBarProps = FloatingTabProps;

/**
 * Android's floating glass tab bar: the four places in one pill that floats over the list above the system's
 * navigation (gesture handle or three buttons), its active place a lime capsule that glides between them on the UI
 * thread, and Buscar a round glass button apart beside it, as iOS 26 draws its own. No shadow: the glass edge is a
 * light bevel, brighter on top. The places, words, badges and colors are the ones every bar shares (`useTabPlaces`).
 */
export function AndroidGlassTabBar(props: AndroidGlassTabBarProps) {
  const { t } = useTranslation();
  const { state, insets, tabs } = props;
  const { items, onPillLayout, dark, simple, lime, colors, activeRouteName, press, indicator } = useFloatingTabs(
    props,
    useLightMotion(),
    "android",
    () => {
      haptics.selection();
      recordAction("Tabs", "select");
    },
  );
  const bevel = simple ? styles.simpleEdge : dark ? BEVEL.dark : BEVEL.light;
  const tint = dark ? "rgba(22,24,23,0.95)" : "rgba(246,248,245,0.96)";
  const withOrb = androidShowSearchOrb(tabs.length) && state.routes.some((r) => r.name === SEARCH_TAB_ROUTE);
  const searchFocused = activeRouteName === SEARCH_TAB_ROUTE;

  return (
    <View pointerEvents="box-none" style={[styles.wrap, { paddingBottom: androidTabBarBottom(insets.bottom) }]}>
      <View pointerEvents="box-none" style={styles.row}>
        <Glass liquid intensity={55} tint={tint} style={[styles.pill, bevel]}>
          <View onLayout={onPillLayout} accessibilityRole="tablist" style={styles.track}>
            {items}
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
            <Glass liquid intensity={55} tint={tint} style={[styles.orb, bevel]}>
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
  simpleEdge: { borderRadius: SIMPLE_LAYOUT.fieldRadius, borderWidth: 1 },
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
});
