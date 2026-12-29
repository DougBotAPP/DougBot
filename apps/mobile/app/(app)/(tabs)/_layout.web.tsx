import { type BottomTabBarProps, Tabs } from "expo-router/tabs";
import { useCallback } from "react";
import { HIDDEN_TAB_ROUTES, PLACES, SEARCH_TAB_ROUTE } from "@/features/shell/places";
import { useTabPlaces } from "@/features/shell/useTabPlaces";
import { WebTabBar } from "@/features/shell/WebTabBar";
import { recordAction } from "@/lib/breadcrumbs";
import { haptics, useTheme } from "@/ui";
import { stageLook } from "@/ui/glass-look";
import { useForm } from "@/ui/pane";
import { useSimpleMode } from "@/ui/simple-mode";

/**
 * Web-only tab layout (`_layout.web.tsx`, resolved by expo-router on web while iOS and Android keep `_layout.tsx`'s
 * `NativeTabs` untouched). On web, `NativeTabs` falls back to a top tab strip that collides with the status bar;
 * this layout renders a floating translucent bottom bar (`WebTabBar`) reusing the exact same shared places, icons,
 * labels, badges and active state (`useTabPlaces`) as the native bar.
 */
export default function WebTabsLayout() {
  const { scheme, colors } = useTheme();
  const simple = useSimpleMode();
  const tabs = useTabPlaces();
  const stage = simple ? colors.bg : stageLook(scheme).base;
  const phone = useForm() === "phone";
  const renderTabBar = useCallback(
    (props: BottomTabBarProps) => (phone ? <WebTabBar {...props} tabs={tabs} /> : null),
    [tabs, phone],
  );
  return (
    <Tabs
      screenOptions={{
        headerShown: false,
        lazy: true,
        freezeOnBlur: true,
        sceneStyle: { backgroundColor: stage },
      }}
      screenListeners={{
        tabPress: () => {
          haptics.selection();
          recordAction("Tabs", "select");
        },
      }}
      tabBar={renderTabBar}
    >
      {PLACES.map((p) => (
        <Tabs.Screen key={p.route} name={p.route} />
      ))}
      <Tabs.Screen name={SEARCH_TAB_ROUTE} options={{ href: null }} />
      {HIDDEN_TAB_ROUTES.map((route) => (
        <Tabs.Screen key={route} name={route} options={{ href: null }} />
      ))}
    </Tabs>
  );
}
