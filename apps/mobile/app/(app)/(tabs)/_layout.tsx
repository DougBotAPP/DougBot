import { useVideoReviews } from "@dougbot/client";
import { labShape } from "@dougbot/client/lib/simple-mode";
import { NativeTabs } from "expo-router/native-tabs";
import { useTranslation } from "react-i18next";
import { usePortalOn, useToSchedule } from "@/features/portal/hooks";
import { pendingBadge } from "@/features/portal/schedule";
import { useUnreadConversations, useUnreadThreads, useWaitingCount } from "@/features/shared/queries";
import { PLACES, placeItems, placeLook } from "@/features/shell/places";
import { recordAction } from "@/lib/breadcrumbs";
import { TAB_BADGE } from "@/lib/nav";
import { useOrg } from "@/providers/org";
import { haptics, useTheme } from "@/ui";
import { stageLook } from "@/ui/glass-look";
import type { SFSymbolName } from "@/ui/headerActions";
import { tabGlyphKey } from "@/ui/tabGlyphs";
import { tabGlyphFamily } from "@/ui/tabIcons";

/** The selected tab in the brand's lime, readable on each theme's bar. */
const LIME = { dark: "#C5FF52", light: "#3F8500" } as const;

/**
 * The five places of the redesign (docs/adr/doug-0057-redesign-vidro-celular.md, rule 3), exactly: Conversas, Portal,
 * Decisões, Revisão and Ferramentas, in the system's own tab bar (docs/adr/doug-0070-native-chrome.md):
 * UITabBarController on iOS, with Liquid Glass and minimize on scroll from iOS 26, Material bottom navigation on
 * Android. iOS draws SF Symbols; Android our own glyphs (`tabGlyphFamily`, drawn once with Skia), so nothing new is
 * linked. A badge counts what waits: unread conversations, what the portal's clients sent back or what is ready to
 * schedule, what waits on your decision, videos to review. Settings left the bar for the person's face at the top (a
 * sheet); its old tab (`you`) stays reachable by address for links, hidden from the bar. Portal is in every workspace:
 * where the approval portal isn't this one's it opens "Em breve" (`PortalSoon`), with no badge.
 */
export default function TabsLayout() {
  const { t } = useTranslation();
  const { scheme, colors } = useTheme();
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
  // The lab's shape: Decisões' place is Notificações (`placeLook`).
  const lab = labShape(useOrg().org);
  const items = placeItems(t, counts, portalOn, lab);
  const lime = LIME[scheme];
  const stage = stageLook(scheme).base;
  return (
    <NativeTabs
      tintColor={lime}
      iconColor={{ default: colors.faint, selected: lime }}
      labelStyle={{ default: { color: colors.faint }, selected: { color: colors.ink } }}
      // iOS 26 draws its own glass and ignores these; Android and older iOS take the stage's color.
      backgroundColor={stage}
      // iOS draws badge text in white whatever we ask: a red dark enough for it, in both themes.
      badgeBackgroundColor={TAB_BADGE.background}
      badgeTextColor={TAB_BADGE.text}
      indicatorColor={scheme === "dark" ? "rgba(197, 255, 82, 0.16)" : "rgba(63, 133, 0, 0.12)"}
      labelVisibilityMode="labeled"
      // iOS 26: reading down a list, the bar folds to the current tab and comes back on the way up (the system's own).
      minimizeBehavior="onScrollDown"
      // The system's tab bars give no haptic on a tab change; the app's did, and keeps it.
      screenListeners={{
        tabPress: () => {
          haptics.selection();
          recordAction("Tabs", "select");
        },
      }}
    >
      {PLACES.map((p, i) => {
        const item = items[i];
        if (!item) return null;
        const look = placeLook(p, lab);
        return (
          <NativeTabs.Trigger
            key={p.route}
            name={p.route}
            // The tab roots lay out their own top and end (`TabScreen`); iOS gives them the bar's room as a safe area.
            disableAutomaticContentInsets
            contentStyle={{ backgroundColor: stage }}
            {...(item.a11y ? { accessibilityLabel: `${item.label}, ${item.a11y}` } : {})}
          >
            <NativeTabs.Trigger.Icon
              sf={{ default: look.sf, selected: `${look.sf}.fill` as SFSymbolName }}
              src={{
                default: (
                  <NativeTabs.Trigger.VectorIcon family={tabGlyphFamily} name={tabGlyphKey(look.glyph, false)} />
                ),
                selected: (
                  <NativeTabs.Trigger.VectorIcon family={tabGlyphFamily} name={tabGlyphKey(look.glyph, true)} />
                ),
              }}
              renderingMode="template"
            />
            <NativeTabs.Trigger.Label>{item.label}</NativeTabs.Trigger.Label>
            {item.badge ? <NativeTabs.Trigger.Badge>{item.badge}</NativeTabs.Trigger.Badge> : null}
          </NativeTabs.Trigger>
        );
      })}
      <NativeTabs.Trigger name="you" hidden disableAutomaticContentInsets contentStyle={{ backgroundColor: stage }} />
    </NativeTabs>
  );
}
