import { Platform, StyleSheet, View } from "react-native";
import { useReducedMotion } from "@/ui";
import { SIMPLE_LAYOUT } from "@/ui/simple-mode";
import { ANDROID_TAB_PILL_GAP, ANDROID_TAB_PILL_PAD_X } from "./android-tab-bar-logic";
import { WEB_TAB_BAR_HEIGHT, WEB_TAB_BAR_SIDE_INSET, webTabBarBottom } from "./places";
import { type FloatingTabProps, useFloatingTabs } from "./useFloatingTabs";

export type WebTabBarProps = FloatingTabProps;

/**
 * Floating translucent bottom tab bar for the phone app's web build (react-native-web / screen harness).
 * Imitates iOS 26's floating glass tab pill with a spring-gliding Vidro Lima refractive active lens at the
 * bottom of the screen, respecting the bottom safe area while reusing shared routes, icons, labels and badges.
 */
export function WebTabBar(props: WebTabBarProps) {
  const { insets } = props;
  const { items, onPillLayout, simple, colors, dark } = useFloatingTabs(props, !useReducedMotion(), "web");
  const bottom = webTabBarBottom(insets.bottom);
  return (
    <View pointerEvents="box-none" style={[styles.wrap, { paddingBottom: bottom }]}>
      <View
        onLayout={onPillLayout}
        accessibilityRole="tablist"
        style={[
          styles.pill,
          simple
            ? {
                backgroundColor: colors.glassSolid,
                borderColor: colors.glassEdge,
                borderRadius: SIMPLE_LAYOUT.fieldRadius,
              }
            : dark
              ? styles.pillDark
              : styles.pillLight,
          !simple && WEB_GLASS_STYLE,
        ]}
      >
        {items}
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
    paddingHorizontal: ANDROID_TAB_PILL_PAD_X,
    paddingVertical: 4,
    gap: ANDROID_TAB_PILL_GAP,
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
});
