import { useCallback } from "react";
import { useTranslation } from "react-i18next";
import { thisMac } from "@/lib/desktop-env";
import { useToast } from "@/lib/toast";

/**
 * A button that opens something of the desktop app's (its Preferences, the system's settings, a folder): when the app
 * refuses, the person hears it, never a press that does nothing. The app and the site ship apart, so an app from before
 * what the button asks for (it answers "unknown tab", "unknown request") offers its update, which every app opens.
 */
export function useAskApp(): (ask: () => Promise<unknown>) => void {
  const { t } = useTranslation();
  const toast = useToast();
  return useCallback(
    (ask) => {
      const failed = () => toast.show(t("browser.card.openFailed"), "error");
      ask().catch((err: unknown) => {
        if (!/^unknown /.test(err instanceof Error ? err.message : String(err))) return failed();
        toast.show(t("machines.thisMac.outdated"), "error", {
          label: t("machines.thisMac.update"),
          run: () => void thisMac.openPrefs("updates").catch(failed),
        });
      });
    },
    [t, toast],
  );
}
