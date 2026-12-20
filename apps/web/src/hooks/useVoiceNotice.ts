import type { VoiceNotice } from "@dougbot/ui";
import { useTranslation } from "react-i18next";
import { desktopPlatform, thisMac } from "@/lib/desktop";
import { useToast } from "@/lib/toast";
import { useAskApp } from "./useAskApp";

/** Why a recording didn't go, in the app's words; a blocked microphone with its way out where the app has one. */
export function useVoiceNotice() {
  const { t } = useTranslation();
  const toast = useToast();
  const askApp = useAskApp();
  return (notice: VoiceNotice) => {
    if (notice === "blocked") {
      // In the Mac app the way out opens right there: System Settings on the microphone's list.
      if (desktopPlatform() === "mac")
        toast.show(t("voice.blockedMac"), "error", {
          label: t("voice.openMacSettings"),
          run: () => askApp(() => thisMac.openMicrophoneSettings()),
        });
      else toast.show(t("voice.blockedWeb"), "error");
    } else {
      toast.show(t(`voice.${notice}`), notice === "deleted" ? undefined : "error");
    }
  };
}
