import { installLiquidGlass, sight } from "@dougbot/ui/boot";
import { installHoverPill } from "@dougbot/ui/motion/hover-pill";
import type { AnyRouter } from "@tanstack/react-router";
import type { i18n as I18n } from "i18next";
import { startAppIcon } from "@/lib/app-icon";
import { listenForAppUpdates } from "@/lib/app-update";
import {
  checkAppVersion,
  createVersionWatch,
  fetchIndexHtml,
  loadedEntry,
  startVersionWatch,
  VERSION_CHECK_MS,
} from "@/lib/app-version";
import { downloadToasts } from "@/lib/desktop-downloads";
import { fetchUpdate, loadedCommit, updateCard } from "@/lib/release-notes";
import { installSounds } from "@/lib/sounds";
import type { ToastStore } from "@/lib/toast";

/** Progressive UI polish and background update watchers started after initial paint. */
export function startPostBoot({ i18n, toasts, router }: { i18n: I18n; toasts: ToastStore; router: AnyRouter }) {
  installLiquidGlass();
  installHoverPill();
  installSounds();
  startAppIcon();
  downloadToasts(i18n.t, toasts.show);
  listenForAppUpdates();

  const versionWatch = startVersionWatch(
    createVersionWatch({
      loaded: loadedEntry(),
      fetchHtml: fetchIndexHtml,
      onStale: () =>
        void fetchUpdate(loadedCommit()).then((update) => {
          if (update) updateCard.show(update);
          else
            toasts.show(i18n.t("common.newVersion"), "info", {
              label: i18n.t("common.reload"),
              run: () => window.location.reload(),
            });
        }),
    }),
  );
  router.subscribe("onBeforeNavigate", ({ toLocation, fromLocation }) => {
    if (versionWatch.stale && fromLocation && toLocation.href !== fromLocation.href) {
      window.location.assign(toLocation.href);
    }
  });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") void checkAppVersion();
  });
  window.addEventListener("online", () => void checkAppVersion());
  setInterval(() => {
    if (sight() === "present") void checkAppVersion();
  }, VERSION_CHECK_MS);
}
