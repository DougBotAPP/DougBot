import * as MediaLibrary from "expo-media-library";
import * as Sharing from "expo-sharing";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Linking, Platform } from "react-native";
import { useToast } from "@/ui";
import { successHaptic } from "../shared/parts";
import { canSaveToDevice, saveToDevice } from "./device-files";
import { downloadProblem, fileActions, keepOnPhone, problemDetail } from "./keep";

/** A file's copy in the cache, ready to leave the app. */
export interface LocalCopy {
  uri: string;
  name: string;
  mime: string;
}

/** The system's share sheet. On iOS the name carries the extension: a MIME type there would add a second one. */
async function openShareSheet({ uri, name, mime }: LocalCopy): Promise<void> {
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

type CopyAction = "share" | "download" | "zip" | "photos";

/** Drive and reviews have different sources but the same share sheet, gallery and download feedback. */
export function useCopyActions<T>(
  load: (target: T, action: CopyAction) => Promise<LocalCopy>,
  media: (target: T) => "photo" | "video",
) {
  const { t } = useTranslation();
  const toast = useToast();
  const keep = useKeepOnPhone();
  const failed = useDownloadFailed();
  const [busy, setBusy] = useState<CopyAction | null>(null);
  const [run] = useState(() => fileActions<CopyAction>(setBusy));
  const download = (target: T, action: "download" | "zip" = "download") =>
    run(action, async (release) => {
      try {
        await keep(await load(target, action), release);
      } catch (error) {
        failed(error);
      }
    });
  const share = (target: T) =>
    run("share", async (release) => {
      try {
        const copy = await load(target, "share");
        release();
        await openShareSheet(copy);
      } catch {
        toast({ title: t("mobile.files.shareFailed"), icon: "x" });
      }
    });
  const saveToPhotos = (target: T) =>
    run("photos", async () => {
      try {
        const perm = await MediaLibrary.requestPermissionsAsync(true, [media(target)]);
        if (!perm.granted) {
          toast({
            title: t("mobile.files.photosDenied"),
            subtitle: t("mobile.files.photosDeniedSub"),
            icon: "x",
            action: { label: t("mobile.common.openSettings"), onPress: () => void Linking.openSettings() },
          });
          return;
        }
        const { uri } = await load(target, "photos");
        await MediaLibrary.Asset.create(uri);
        successHaptic();
        toast({ title: t("mobile.files.saved"), icon: "photos" });
      } catch {
        toast({ title: t("mobile.files.saveFailed"), icon: "x" });
      }
    });
  return { busy, download, saveToPhotos, share };
}
