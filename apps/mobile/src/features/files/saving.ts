import * as Sharing from "expo-sharing";
import { useTranslation } from "react-i18next";
import { Platform } from "react-native";
import { useToast } from "@/ui";
import { successHaptic } from "../shared/parts";
import { canSaveToDevice, saveToDevice } from "./device-files";
import { downloadProblem, keepOnPhone, problemDetail } from "./keep";

/** A file's copy in the cache, ready to leave the app. */
export interface LocalCopy {
  uri: string;
  name: string;
  mime: string;
}

/** The system's share sheet. On iOS the name carries the extension: a MIME type there would add a second one. */
export async function openShareSheet({ uri, name, mime }: LocalCopy): Promise<void> {
  if (!(await Sharing.isAvailableAsync())) throw new Error("sharing unavailable");
  await Sharing.shareAsync(uri, Platform.OS === "android" && mime ? { mimeType: mime, dialogTitle: name } : {});
}

/** What Baixar says when it could not bring or keep a file: what happened, and why. */
export function useDownloadFailed() {
  const { t } = useTranslation();
  const toast = useToast();
  return (error: unknown) => {
    toast({
      title: t("mobile.files.downloadFailed"),
      subtitle: t(`mobile.files.downloadProblem.${downloadProblem(error)}`, { detail: problemDetail(error) }),
      icon: "x",
    });
  };
}

/**
 * Baixar's last step, everywhere: the copy kept on the phone with its notice, else the share sheet. `onSheet` runs as
 * the sheet opens: Android may never tell that it closed, so nobody waits on it with a button turned off.
 */
export function useKeepOnPhone() {
  const { t } = useTranslation();
  const toast = useToast();
  return async (copy: LocalCopy, onSheet: () => void = () => undefined): Promise<void> => {
    const kept = await keepOnPhone({
      canSave: canSaveToDevice,
      save: () => saveToDevice(copy.uri, copy.name, copy.mime || "application/octet-stream"),
      share: () => openShareSheet(copy),
      asksWhere: Platform.OS === "ios",
      onSheet: (refused) => {
        onSheet();
        if (refused) toast({ title: t("mobile.files.notKept"), subtitle: t("mobile.files.notKeptSub"), icon: "share" });
      },
    });
    if (kept !== "saved") return;
    successHaptic();
    toast({
      title: t(Platform.OS === "android" ? "mobile.files.downloadedAndroid" : "mobile.files.downloaded"),
      subtitle: copy.name,
      icon: "download",
    });
  };
}
