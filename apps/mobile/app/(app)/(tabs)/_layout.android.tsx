import { type BottomTabBarProps, Tabs } from "expo-router/tabs";
import { useMemo } from "react";
import { AndroidGlassTabBar } from "@/features/shell/AndroidGlassTabBar";
import { HIDDEN_TAB_ROUTES, PLACES, SEARCH_TAB_ROUTE } from "@/features/shell/places";
import { useTabPlaces } from "@/features/shell/useTabPlaces";
import { useTheme } from "@/ui";
import { ActiveTabBlurHost } from "@/ui/android/BlurContext";
import { stageLook } from "@/ui/glass-look";
import { useSimpleMode } from "@/ui/simple-mode";

const HIDDEN_OPTIONS = { href: null } as const;

/** Isolates unread/badge subscriptions inside the bar so badge ticks never re-render the `<Tabs>` navigator. */
function AndroidTabBarSlot(props: BottomTabBarProps) {
  const tabs = useTabPlaces();
  return (
    <ActiveTabBlurHost>
      <AndroidGlassTabBar {...props} tabs={tabs} />
    </ActiveTabBlurHost>
  );
}

const renderTabBar = (props: BottomTabBarProps) => <AndroidTabBarSlot {...props} />;

/**
 * Android's tab layout (`_layout.android.tsx`, resolved by expo-router on Android while iOS keeps `_layout.tsx`'s
 * `NativeTabs`): Material's docked bottom navigation gives way to our floating glass bar (`AndroidGlassTabBar`), the
 * four places in one pill over the list and Buscar a round button apart beside it, reusing the same places, words,
 * badges and active state (`useTabPlaces`) as every other bar. Buscar's route is registered but kept out of the pill.
 */
export default function AndroidTabsLayout() {
  const { scheme, colors } = useTheme();
  const simple = useSimpleMode();
  const stage = simple ? colors.bg : stageLook(scheme).base;
  const screenOptions = useMemo(
    () => ({
      headerShown: false,
      lazy: true,
      freezeOnBlur: true,
      sceneStyle: { backgroundColor: stage },
    }),
    [stage],
  );
  return (
    <Tabs screenOptions={screenOptions} tabBar={renderTabBar}>
      {PLACES.map((p) => (
        <Tabs.Screen key={p.route} name={p.route} />
      ))}
      <Tabs.Screen name={SEARCH_TAB_ROUTE} options={{ href: null }} />
      {HIDDEN_TAB_ROUTES.map((route) => (
        <Tabs.Screen key={route} name={route} options={HIDDEN_OPTIONS} />
      ))}
    </Tabs>
  );
}
