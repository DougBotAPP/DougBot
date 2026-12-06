import { labShape } from "@dougbot/client/lib/simple-mode";
import { Icon } from "@dougbot/ui/boot";
import { Link, useRouterState } from "@tanstack/react-router";
import { lazy, Suspense, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { onBootCoverRemoved } from "@/lib/boot-cover";
import { useOrg } from "./org-context";
import { phoneNotices } from "./phone-places";

const LazyPhoneNoticesBadge = lazy(() => import("./PhoneNoticesBadge").then((m) => ({ default: m.PhoneNoticesBadge })));

/**
 * The bell in the phone browser's top bar (`ShellBar`), before the person's face: a round button that opens what waits
 * on them, its count on its corner in the tab bar's red.
 */
export function PhoneNotices() {
  const { t } = useTranslation();
  const { org } = useOrg();
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const inTest = Boolean((globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT);
  const [badgesReady, setBadgesReady] = useState(inTest);
  const [count, setCount] = useState(0);

  useEffect(() => {
    if (inTest || badgesReady) return;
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
  }, [inTest, badgesReady]);

  const bell = phoneNotices(t, org.id, pathname, count, labShape(org));
  return (
    <>
      {badgesReady && (
        <Suspense fallback={null}>
          <LazyPhoneNoticesBadge orgId={org.id} onCount={setCount} />
        </Suspense>
      )}
      <Link
        to={bell.href as never}
        className="shell__bar-round shell__bar-bell"
        aria-label={bell.label}
        aria-current={bell.active ? "page" : undefined}
      >
        <Icon name={bell.icon} size={18} />
        {bell.badge ? (
          <span className="shell__bar-count" aria-hidden="true">
            {bell.badge}
          </span>
        ) : null}
      </Link>
    </>
  );
}
