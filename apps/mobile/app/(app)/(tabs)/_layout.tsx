import { NativeTabs } from "expo-router/native-tabs";
import { useTranslation } from "react-i18next";
import { Platform, useWindowDimensions } from "react-native";
import {
  HIDDEN_TAB_ROUTES,
  SEARCH_TAB_ROUTE,
  searchTabShown,
  TAB_INDICATOR,
  TAB_LIME,
  tabLabelSize,
} from "@/features/shell/places";
import { useTabPlaces } from "@/features/shell/useTabPlaces";
import { recordAction } from "@/lib/breadcrumbs";
import { TAB_BADGE } from "@/lib/nav";
import { haptics, useTheme } from "@/ui";
import { liquidHere } from "@/ui/Glass";
import { stageLook } from "@/ui/glass-look";
import type { SFSymbolName } from "@/ui/headerActions";
import { tabGlyphKey } from "@/ui/tabGlyphs";
import { tabGlyphFamily } from "@/ui/tabIcons";

/**
 * The places of the redesign (docs/adr/doug-0057-redesign-vidro-celular.md, rule 3): Conversas, Gestão, Revisão and
 * Ferramentas, in the system's own tab bar (docs/adr/doug-0070-native-chrome.md): UITabBarController on iOS, with
 * Liquid Glass and minimize on scroll from iOS 26, Material bottom navigation on Android. What waits on the person
 * (Notificações, Decisões with Modo Dev) left the bar for the top bar's bell on 4 December 2026 (the owner;
 * docs/adr/doug-0045-simple-mode.md), so on iOS 26 the system's round search fits beside four. iOS draws SF Symbols;
 * Android our own glyphs (`tabGlyphFamily`, drawn once with Skia), so nothing new is linked. A badge counts what waits:
 * unread conversations, what the portal's clients sent back or what is ready to schedule, videos to review. Settings
 * left the bar for the person's face at the top (a sheet); its old tab (`you`) stays reachable by address for links,
 * hidden from the bar. Gestão is in every workspace: where the approval portal isn't this one's it opens "Em breve"
 * (`PortalSoon`), with no badge.
 * Web uses `_layout.web.tsx` (sharing `useTabPlaces`) so the native iOS/Android bar stays completely unchanged.
 */
export default function TabsLayout() {
  const { t } = useTranslation();
  const { scheme, colors } = useTheme();
  const tabs = useTabPlaces();
  // Android's words grow with the phone's text size only as far as each fits its place (`tabLabelSize`).
  const { width, fontScale } = useWindowDimensions();
  const size =
    Platform.OS === "android"
      ? tabLabelSize(
          tabs.map((tab) => tab.label),
          width,
          fontScale,
        )
      : undefined;
  const sized = size ? { fontSize: size } : null;
  const lime = TAB_LIME[scheme];
  const stage = stageLook(scheme).base;
  return (
    <NativeTabs
      tintColor={lime}
      iconColor={{ default: colors.faint, selected: lime }}
      labelStyle={{ default: { color: colors.faint, ...sized }, selected: { color: colors.ink, ...sized } }}
      // iOS 26 draws its own glass and ignores these; Android and older iOS take the stage's color.
      backgroundColor={stage}
      // iOS draws badge text in white whatever we ask: a red dark enough for it, in both themes.
      badgeBackgroundColor={TAB_BADGE.background}
      badgeTextColor={TAB_BADGE.text}
      indicatorColor={TAB_INDICATOR[scheme]}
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
      {tabs.map((tab) => (
        <NativeTabs.Trigger
          key={tab.route}
          name={tab.route}
          // The tab roots lay out their own top and end (`TabScreen`); iOS gives them the bar's room as a safe area.
          disableAutomaticContentInsets
          contentStyle={{ backgroundColor: stage }}
          {...(tab.a11y ? { accessibilityLabel: `${tab.label}, ${tab.a11y}` } : {})}
        >
          <NativeTabs.Trigger.Icon
            sf={{ default: tab.sf, selected: `${tab.sf}.fill` as SFSymbolName }}
            src={{
              default: <NativeTabs.Trigger.VectorIcon family={tabGlyphFamily} name={tabGlyphKey(tab.glyph, false)} />,
              selected: <NativeTabs.Trigger.VectorIcon family={tabGlyphFamily} name={tabGlyphKey(tab.glyph, true)} />,
            }}
            renderingMode="template"
          />
          <NativeTabs.Trigger.Label>{tab.label}</NativeTabs.Trigger.Label>
          {tab.badge ? <NativeTabs.Trigger.Badge>{tab.badge}</NativeTabs.Trigger.Badge> : null}
        </NativeTabs.Trigger>
      ))}
      {/* Buscar: on iOS 26 the system's search tab, the round button apart (`SEARCH_TAB_ROUTE`), when the bar has
          room for it (`searchTabShown`); its screen keeps the bar's room as a safe area, so its list scrolls under the
          search field. */}
      {searchTabShown(liquidHere, tabs.length) ? (
        // Its word for a screen reader and the large text viewer, never the route's name ("find").
        <NativeTabs.Trigger
          name={SEARCH_TAB_ROUTE}
          role="search"
          accessibilityLabel={t("mobile.find.title")}
          contentStyle={{ backgroundColor: stage }}
        >
          <NativeTabs.Trigger.Label>{t("mobile.find.title")}</NativeTabs.Trigger.Label>
        </NativeTabs.Trigger>
      ) : (
        <NativeTabs.Trigger
          name={SEARCH_TAB_ROUTE}
          hidden
          disableAutomaticContentInsets
          contentStyle={{ backgroundColor: stage }}
        />
      )}
      {HIDDEN_TAB_ROUTES.map((route) => (
        <NativeTabs.Trigger
          key={route}
          name={route}
          hidden
          disableAutomaticContentInsets
          contentStyle={{ backgroundColor: stage }}
        />
      ))}
    </NativeTabs>
  );
}
