import { labShape } from "@dougbot/client/lib/simple-mode";
import { MobileTabBar } from "@dougbot/ui";
import { Link, useRouterState } from "@tanstack/react-router";
import { lazy, Suspense, useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useAfterBoot } from "@/lib/after-boot";
import { inDesktopApp } from "@/lib/desktop-env";
import { CookingMark } from "./cooking/CookingEntry";
import { useCookingEntry } from "./cooking/useCookingEntry";
import { type MobileTabId, mobileTabItems } from "./mobile-tab-items";
import { useNavDrawer } from "./NavDrawer";
import { useOrg } from "./org-context";

const LazyPlacesTabBarBadges = lazy(() =>
  import("./PlacesTabBarBadges").then((m) => ({ default: m.PlacesTabBarBadges })),
);

/** Minimum viewport shrink (px) treated as an open on-screen keyboard on mobile browsers. */
const KEYBOARD_SHRINK_PX = 140;

/**
 * Tracks whether the phone browser's soft keyboard is open using `visualViewport` resize only.
 * Zero `scroll` listeners.
 */
function useKeyboardOpen(enabled: boolean): boolean {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!enabled || typeof window === "undefined") {
      setOpen(false);
      return;
    }
    const vv = window.visualViewport;
    if (!vv) return;
    let baseline = window.innerHeight;
    let width = window.innerWidth;
    const onResize = () => {
      // Rotation and window resizing can reduce both dimensions without showing a keyboard.
      if (window.innerWidth !== width || window.innerHeight > baseline) {
        width = window.innerWidth;
        baseline = window.innerHeight;
      }
      setOpen(baseline - vv.height > KEYBOARD_SHRINK_PX);
    };
    onResize();
    vv.addEventListener("resize", onResize);
    return () => vv.removeEventListener("resize", onResize);
  }, [enabled]);
  return open;
}

const ZERO_COUNTS: Record<MobileTabId, number> = { conversations: 0, portal: 0, review: 0, tools: 0 };

/**
 * The phone browser's floating iOS Liquid Glass tab bar: the same core places, order, names, glyphs, and
 * deferred `@dougbot/client` badge counts as the iPhone app. Only shown in phone browsers (`compact && !inDesktopApp()`);
 * desktop keeps its sidebar unchanged and never loads badge queries.
 */
export function PlacesTabBar() {
  const { t, i18n } = useTranslation();
  const cooking = useCookingEntry();
  const { org } = useOrg();
  const drawer = useNavDrawer();
  const shown = Boolean(drawer?.compact && !inDesktopApp());
  const badgesReady = useAfterBoot();
  const [counts, setCounts] = useState<Record<MobileTabId, number>>(ZERO_COUNTS);
  const [portalOn, setPortalOn] = useState(true);
  const handleCounts = useCallback((next: Record<MobileTabId, number>) => {
    setCounts((prev) =>
      prev.conversations === next.conversations &&
      prev.portal === next.portal &&
      prev.review === next.review &&
      prev.tools === next.tools
        ? prev
        : next,
    );
  }, []);

  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const lab = labShape(org);
  const keyboardOpen = useKeyboardOpen(shown);

  if (!shown) return null;

  const items = mobileTabItems(t, org.id, pathname, counts, { portalOn, lab });

  if (cooking.visible) {
    for (const item of items) {
      if (item.id === "conversations") item.label = "Chats";
      if (item.id === "tools") item.label = i18n.language.startsWith("pt") ? "Mais" : "More";
    }
    items.splice(1, 0, {
      id: "cooking",
      label: t("missions.cooking.title"),
      href: `/org/${org.id}/cooking`,
      active: pathname === `/org/${org.id}/cooking`,
      glyph: "tools", // The custom link below supplies the Cooking mark.
    });
  }
  return (
    <>
      {badgesReady && (
        <Suspense fallback={null}>
          <LazyPlacesTabBarBadges orgId={org.id} onCounts={handleCounts} onPortalOn={setPortalOn} />
        </Suspense>
      )}
      <MobileTabBar
        items={items}
        label={t("places.nav")}
        hidden={keyboardOpen}
        renderLink={(item, props) => {
          const label =
            item.id === "conversations"
              ? t("places.conversations")
              : item.id === "tools"
                ? t("places.tools")
                : item.label;
          return (
            <Link
              key={item.id}
              to={item.href as never}
              {...props}
              aria-label={item.badgeLabel ? `${label}, ${item.badgeLabel}` : label}
            >
              {item.id === "cooking" ? (
                <>
                  <span className="ac-tabbar__icon" aria-hidden="true">
                    <CookingMark size={20} />
                  </span>
                  <span className="ac-tabbar__label places__label">Cooking</span>
                </>
              ) : (
                props.children
              )}
            </Link>
          );
        }}
      />
    </>
  );
}
