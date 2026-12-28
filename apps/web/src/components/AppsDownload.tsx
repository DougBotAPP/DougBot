import { Button, Icon } from "@dougbot/ui";
import { Link } from "@tanstack/react-router";
import { lazy, Suspense, useState } from "react";
import { useTranslation } from "react-i18next";
import { useDesktopHere } from "@/hooks/useDesktopHere";
import { inDesktopApp } from "@/lib/desktop";

const LazyAppsDownloadSection = lazy(() =>
  import("./AppsDownloadSection").then((m) => ({ default: m.AppsDownloadSectionBody })),
);

/** Configurações › Apps do DougBot, split from `AppsNudge` so HomePage doesn't pull pairing/download UI. */
export function AppsDownloadSection() {
  return (
    <Suspense fallback={null}>
      <LazyAppsDownloadSection />
    </Suspense>
  );
}

/** Per person on this browser: the Home's card about the apps, once closed or followed, never comes back. */
const nudgeKey = (userId: string) => `dougbot.appsNudge.${userId}`;

function nudgeSeen(userId: string): boolean {
  try {
    return window.localStorage.getItem(nudgeKey(userId)) === "1";
  } catch {
    return false;
  }
}

/**
 * Início's one line about the apps (docs/adr/doug-0055-plug-and-play-install.md): DougBot on the Mac, Windows and the
 * iPhone, to Configurações › Apps do DougBot. Closed or followed, it is gone on this browser for good.
 */
export function AppsNudge({ orgId, userId }: { orgId: string; userId: string }) {
  const { t } = useTranslation();
  const here = useDesktopHere();
  const [seen, setSeen] = useState(() => nudgeSeen(userId));
  if (seen) return null;
  const done = () => {
    try {
      window.localStorage.setItem(nudgeKey(userId), "1");
    } catch {
      // Private mode: it shows again next time, nothing else breaks.
    }
    setSeen(true);
  };
  const icon = inDesktopApp() ? "phone" : here?.target === "windows" ? "computerWindows" : "computerMac";
  return (
    <section className="home-continue ac-mediarow ac-mediarow--row home-apps" aria-labelledby="home-apps">
      <span className="ac-mediarow__face">
        <Icon name={icon} size={20} />
      </span>
      <span id="home-apps" className="ac-mediarow__head">
        {t("home.apps.title")}
      </span>
      <span className="ac-mediarow__end ac-acts">
        <Link
          className="ac-link"
          to="/org/$orgId/settings/$section"
          params={{ orgId, section: "download" }}
          onClick={done}
        >
          {t("home.apps.action")}
        </Link>
        <Button variant="ghost" size="sm" iconOnly icon="close" aria-label={t("common.close")} onClick={done} />
      </span>
    </section>
  );
}
