import { labShape } from "@dougbot/client/lib/simple-mode";
import { MobileTabBar } from "@dougbot/ui";
import { Link, useRouterState } from "@tanstack/react-router";
import { lazy, Suspense, useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { onBootCoverRemoved } from "@/lib/boot-cover";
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
    const onResize = () => {
      // Orientation change or browser bar growth raises the baseline; soft keyboard shrinks only `vv.height`.
      if (window.innerHeight > baseline) baseline = window.innerHeight;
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
 * The phone browser's floating iOS Liquid Glass tab bar: exact same four places, order, names, glyphs, and
 * deferred `@dougbot/client` badge counts as the iPhone app. Only shown in phone browsers (`compact && !inDesktopApp()`);
 * desktop keeps its sidebar unchanged and never loads badge queries.
 */
export function PlacesTabBar() {
  const { t } = useTranslation();
  const { org } = useOrg();
  const drawer = useNavDrawer();
  const shown = Boolean(drawer?.compact && !inDesktopApp());
  const inTest = Boolean((globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT);
  const [badgesReady, setBadgesReady] = useState(inTest);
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

  useEffect(() => {
    if (!shown || badgesReady) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let idleId: number | null = null;
    const kick = () => {
      if (typeof window.requestIdleCallback === "function") {
        idleId = window.requestIdleCallback(() => setBadgesReady(true), { timeout: 2000 });
      } else {
        setBadgesReady(true);
      }
    };
    const off = onBootCoverRemoved(() => {
      timer = setTimeout(kick, 5200);
    });
    return () => {
      off();
      if (timer !== null) clearTimeout(timer);
      if (idleId !== null && typeof window.cancelIdleCallback === "function") window.cancelIdleCallback(idleId);
    };
  }, [shown, badgesReady]);

  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const lab = labShape(org);
  const keyboardOpen = useKeyboardOpen(shown);

  if (!shown) return null;

  const items = mobileTabItems(t, org.id, pathname, counts, { portalOn, lab });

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
