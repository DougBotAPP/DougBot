import { NativeTabs } from "expo-router/native-tabs";
import { useTranslation } from "react-i18next";
import { Platform, useWindowDimensions } from "react-native";
import {
  HIDDEN_TAB_ROUTES,
  iosCompactTabLabel,
  iosTabLabelSize,
  nativeTabBarChrome,
  PLACES,
  SEARCH_TAB_ROUTE,
  searchTabShown,
  TAB_INDICATOR,
  TAB_LIME,
  tabLabelSize,
  tabTriggerAccessibilityLabel,
} from "@/features/shell/places";
import { useTabPlaces } from "@/features/shell/useTabPlaces";
import { recordAction } from "@/lib/breadcrumbs";
import { TAB_BADGE } from "@/lib/nav";
import { haptics, useTheme } from "@/ui";
import { liquidHere } from "@/ui/Glass";
import { stageLook } from "@/ui/glass-look";
import type { SFSymbolName } from "@/ui/headerActions";
import { useForm } from "@/ui/pane";
import { useSimpleMode } from "@/ui/simple-mode";
import { tabGlyphKey } from "@/ui/tabGlyphs";

type TabGlyphFamily = typeof import("@/ui/tabIcons").tabGlyphFamily;

let cachedTabGlyphFamily: TabGlyphFamily | null = null;

/** Loads the Skia-backed tab glyph rasterizer lazily so iOS (which uses SF Symbols) avoids eager Skia boot imports. */
function getTabGlyphFamily(): TabGlyphFamily {
  if (!cachedTabGlyphFamily) {
    cachedTabGlyphFamily = (require("@/ui/tabIcons") as typeof import("@/ui/tabIcons")).tabGlyphFamily;
  }
  return cachedTabGlyphFamily;
}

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
  // A place the workspace turned off (Gestão) leaves the bar and stays reachable by address, as the old tabs do.
  const hiddenRoutes = [
    ...HIDDEN_TAB_ROUTES,
    ...PLACES.map((p) => p.route).filter((route) => !tabs.some((tab) => tab.route === route)),
  ];
  const withSearch = searchTabShown(liquidHere, tabs.length);
  const moreLabel = t("shell.more");
  const barLabels = tabs.map((tab) => (withSearch ? iosCompactTabLabel(tab.place, tab.label, moreLabel) : tab.label));
  // Android's words grow with the phone's text size only as far as each fits its place (`tabLabelSize`).
  // On iOS 26 beside Search, compacting overlong labels and sizing with `iosTabLabelSize` keeps the Liquid Glass
  // selection capsule inside each tab slot instead of overlapping adjacent red badges.
  const { width, fontScale } = useWindowDimensions();
  const androidSize = Platform.OS === "android" ? tabLabelSize(barLabels, width, fontScale) : undefined;
  const iosSize = liquidHere ? iosTabLabelSize(barLabels, width, withSearch) : undefined;
  const sized =
    androidSize !== undefined
      ? { fontSize: androidSize }
      : iosSize !== undefined
        ? { fontSize: iosSize, fontWeight: "500" as const }
        : null;
  const simple = useSimpleMode();
  const form = useForm();
  const lime = colors.accent ?? (simple ? colors.ink : TAB_LIME[scheme]);
  const stage = simple ? colors.bg : stageLook(scheme).base;
  const { backgroundColor, indicatorColor } = nativeTabBarChrome(
    Platform.OS,
    liquidHere,
    stage,
    colors.accent ? colors.chosen : TAB_INDICATOR[scheme],
  );
  const vectorFamily = Platform.OS === "ios" ? null : getTabGlyphFamily();
  return (
    <NativeTabs
      // A big screen has the places in its rail, or at the foot of its left page (features/wide).
      hidden={form !== "phone"}
      tintColor={lime}
      iconColor={{ default: colors.faint, selected: lime }}
      labelStyle={{ default: { color: colors.faint, ...sized }, selected: { color: colors.ink, ...sized } }}
      // iOS 26 draws its own glass; Android and older iOS take the stage's color.
      backgroundColor={simple ? stage : backgroundColor}
      blurEffect={simple ? "none" : undefined}
      disableTransparentOnScrollEdge={simple || undefined}
      // iOS draws badge text in white whatever we ask: a red dark enough for it, in both themes.
      badgeBackgroundColor={TAB_BADGE.background}
      badgeTextColor={TAB_BADGE.text}
      indicatorColor={simple ? colors.chosen : indicatorColor}
      labelVisibilityMode="labeled"
      // iOS 26: reading down a list, the bar folds to the current tab and comes back on the way up (the system's own).
      minimizeBehavior={simple ? "never" : "onScrollDown"}
      // The system's tab bars give no haptic on a tab change; the app's did, and keeps it.
      screenListeners={{
        tabPress: () => {
          haptics.selection();
          recordAction("Tabs", "select");
        },
      }}
    >
      {tabs.map((tab, i) => {
        const barLabel = barLabels[i] ?? tab.label;
        const a11y = tabTriggerAccessibilityLabel(tab.label, barLabel, tab.a11y);
        return (
          <NativeTabs.Trigger
            key={tab.route}
            name={tab.route}
            // The tab roots lay out their own top and end (`TabScreen`); iOS gives them the bar's room as a safe area.
            disableAutomaticContentInsets
            contentStyle={{ backgroundColor: stage }}
            {...(a11y ? { accessibilityLabel: a11y } : {})}
          >
            <NativeTabs.Trigger.Icon
              sf={{ default: tab.sf, selected: `${tab.sf}.fill` as SFSymbolName }}
              {...(vectorFamily
                ? {
                    src: {
                      default: (
                        <NativeTabs.Trigger.VectorIcon family={vectorFamily} name={tabGlyphKey(tab.glyph, false)} />
                      ),
                      selected: (
                        <NativeTabs.Trigger.VectorIcon family={vectorFamily} name={tabGlyphKey(tab.glyph, true)} />
                      ),
                    },
                  }
                : {})}
              renderingMode="template"
            />
            <NativeTabs.Trigger.Label>{barLabel}</NativeTabs.Trigger.Label>
            {tab.badge ? <NativeTabs.Trigger.Badge>{tab.badge}</NativeTabs.Trigger.Badge> : null}
          </NativeTabs.Trigger>
        );
      })}
      {/* Buscar: on iOS 26 the system's search tab, the round button apart (`SEARCH_TAB_ROUTE`), when the bar has
          room for it (`searchTabShown`); its screen keeps the bar's room as a safe area, so its list scrolls under the
          search field. */}
      {withSearch ? (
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
      {hiddenRoutes.map((route) => (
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
