import { useVideoReviews } from "@dougbot/client";
import { type BottomTabBarProps, Tabs } from "expo-router/js-tabs";
import { useCallback } from "react";
import { useTranslation } from "react-i18next";
import { useCreatePanel } from "@/features/new/useCreateTiles";
import { usePortalOn, useToSchedule } from "@/features/portal/hooks";
import { pendingBadge } from "@/features/portal/schedule";
import { useUnreadConversations, useUnreadThreads, useWaitingCount } from "@/features/shared/queries";
import { PLACES, placeItems } from "@/features/shell/places";
import { useOrg } from "@/providers/org";
import { TabFoot, useTheme } from "@/ui";
import { FloatingTabBar } from "@/ui/FloatingTabBar";
import { stageLook } from "@/ui/glass-look";

/**
 * The five places of the redesign (docs/adr/doug-0057-redesign-vidro-celular.md, rule 3), exactly: Conversas, Portal, Decisões,
 * Revisão and Ferramentas, on our own floating glass bar (`FloatingTabBar`) instead of the system's, then its "+" that
 * opens the Create panel (`useCreatePanel`). A dot shows where
 * something waits: unread conversations, what the portal's clients sent back or what is ready to schedule, what waits
 * on your decision, videos to review. Settings left the bar for the person's face at the top (a sheet); its old tab
 * (`you`) stays reachable by address for links, out of the bar. Portal is in every workspace: where the approval portal
 * isn't this one's it opens "Em breve" (`PortalSoon`), with no dot. Everything else is under Ferramentas.
 */
export default function TabsLayout() {
  const { t } = useTranslation();
  const { scheme } = useTheme();
  const unread = useUnreadConversations() + useUnreadThreads();
  const waiting = useWaitingCount();
  const toSchedule = useToSchedule().items.length;
  const toReview = (useVideoReviews(useOrg().orgId).data ?? []).filter((r) => r.status === "in_review").length;
  const portalOn = usePortalOn();
  const counts = {
    chats: unread,
    portal: toSchedule,
    decisions: pendingBadge(waiting, toSchedule),
    review: toReview,
    tools: 0,
  };
  const items = placeItems(t, counts, portalOn);
  const create = useCreatePanel();
  // Nothing over the floating bar (the redesign): who works and what waits on you show in the places' own rows (the
  // home's green lines, Decisões' count), not in a strip across every tab.
  const foot = null;
  const tabBar = useCallback(
    ({ state, emitter, navigateToTab }: BottomTabBarProps) => {
      const current = state.routes[state.index]?.name ?? "";
      // As the system's bar: a press is a `tabPress` (a tab root scrolls back to its top on its own), then the move.
      const press = (name: string) => {
        const route = state.routes.find((r) => r.name === name);
        if (!route) return;
        const event = emitter.emit({ type: "tabPress", target: route.key, canPreventDefault: true });
        if (name !== current && !event.defaultPrevented) navigateToTab(route.key);
      };
      return <FloatingTabBar items={items} current={current} onSelect={press} onReselect={press} create={create} />;
    },
    [items, create],
  );
  return (
    <TabFoot.Provider value={foot}>
      <Tabs
        tabBar={tabBar}
        screenOptions={{
          headerShown: false,
          sceneStyle: { backgroundColor: stageLook(scheme).base },
          // Each tab keeps its place when you come back to it; nothing animates between them (instant, as the system's).
          lazy: true,
          freezeOnBlur: true,
        }}
      >
        {PLACES.map((p) => (
          <Tabs.Screen key={p.route} name={p.route} options={{ title: p.route }} />
        ))}
        <Tabs.Screen name="you" options={{ href: null }} />
      </Tabs>
    </TabFoot.Provider>
  );
}
