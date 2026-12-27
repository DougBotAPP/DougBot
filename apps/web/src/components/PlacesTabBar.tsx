import { projectManagementOff } from "@dougbot/client/lib/sidebar-items";
import { labShape } from "@dougbot/client/lib/simple-mode";
import { MobileTabBar } from "@dougbot/ui";
import { Link, useRouterState } from "@tanstack/react-router";
import { lazy, Suspense, useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useAfterBoot } from "@/lib/after-boot";
import { inDesktopApp } from "@/lib/desktop-env";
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
function useKeyboardOpen(): boolean {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (typeof window === "undefined") {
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
  }, []);
  return open;
}

const ZERO_COUNTS: Record<MobileTabId, number> = { conversations: 0, portal: 0, review: 0, tools: 0 };

/**
 * The phone browser's floating iOS Liquid Glass tab bar: exact same four places, order, names, glyphs, and
 * deferred `@dougbot/client` badge counts as the iPhone app. Only shown in phone browsers (`compact && !inDesktopApp()`);
 * desktop returns null before subscribing to router state, boot, org, translation, or viewport listeners.
 */
export function PlacesTabBar() {
  const drawer = useNavDrawer();
  if (!drawer?.compact || inDesktopApp()) return null;
  return <PlacesTabBarView />;
}

function PlacesTabBarView() {
  const { t } = useTranslation();
  const { org } = useOrg();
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
  const keyboardOpen = useKeyboardOpen();

  const items = mobileTabItems(t, org.id, pathname, counts, {
    portalOn,
    lab,
    portalOff: projectManagementOff(org),
  });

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
        renderLink={(item, props) => (
          <Link key={item.id} to={item.href as never} {...props}>
            {props.children}
          </Link>
        )}
      />
    </>
  );
}
