import { Directory, File, FileMode, Paths } from "expo-file-system";
import * as MediaLibrary from "expo-media-library";
import * as Sharing from "expo-sharing";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Linking, Platform } from "react-native";
import { appHeaders, readCookie } from "@/lib/auth";
import { useToast } from "@/ui";
import { canSaveToDevice, saveToDevice } from "../files/device-files";
import { safeFileName } from "../files/logic";
import { successHaptic } from "../shared/parts";
import { replaceFileExtension, sniffImageFormat } from "./design-logic";

/** Target file to fetch from an authenticated review endpoint into the phone cache. */
export interface ReviewDownloadTarget {
  url: string;
  cacheKey: string;
  fileName: string;
  mime: string;
  mediaKind?: "photo" | "video";
  sniffImage?: boolean;
}

export type ReviewDownloadBusy = "download" | "zip" | "photos" | "share" | null;

/**
 * Fetches an authenticated review asset into an isolated cache directory and, when requested, sniffs
 * the real image bytes so `.png`/`.jpg`/`.webp` extensions and MIME types always match the server response.
 */
async function downloadToCache(target: ReviewDownloadTarget): Promise<{ uri: string; name: string; mime: string }> {
  if (!target.url) throw new Error("missing download url");
  const dir = new Directory(Paths.cache, "reviews", safeFileName(target.cacheKey, "review"));
  dir.create({ intermediates: true, idempotent: true });
  const initialName = safeFileName(target.fileName);
  const dest = new File(dir, initialName);
  if (dest.exists) dest.delete();
  const done = await File.downloadFileAsync(target.url, dest, {
    headers: appHeaders(await readCookie()),
    idempotent: true,
  });
  if (!target.sniffImage) {
    return { uri: done.uri, name: initialName, mime: target.mime };
  }
  const handle = done.open(FileMode.ReadOnly);
  let head: Uint8Array;
  try {
    head = await handle.readBytes(12);
  } finally {
    handle.close();
  }
  const fmt = sniffImageFormat(head);
  const trueName = replaceFileExtension(initialName, fmt.ext);
  if (trueName !== done.name) {
    const renamed = new File(dir, trueName);
    if (renamed.exists) renamed.delete();
    await done.move(renamed);
    return { uri: renamed.uri, name: trueName, mime: fmt.mime };
  }
  return { uri: done.uri, name: trueName, mime: fmt.mime };
}

/**
 * Download, Save to Photos, and system Share actions directly inside Revisão (design pieces and videos),
 * matching the behavior and feedback of `useFileActions` without needing an intermediate Drive lookup.
 */
export function useReviewDownload() {
  const { t } = useTranslation();
  const toast = useToast();
  const [busy, setBusy] = useState<ReviewDownloadBusy>(null);

  const download = async (target: ReviewDownloadTarget, busyKey: "download" | "zip" = "download") => {
    if (busy !== null || !target.url) return;
    setBusy(busyKey);
    try {
      const { uri, name, mime } = await downloadToCache(target);
      if (canSaveToDevice()) {
        const saved = await saveToDevice(uri, name, mime);
        if (saved) {
          successHaptic();
          toast({
            title: t(Platform.OS === "android" ? "mobile.files.downloadedAndroid" : "mobile.files.downloaded"),
            icon: "download",
          });
        }
      } else {
        if (!(await Sharing.isAvailableAsync())) throw new Error("sharing unavailable");
        await Sharing.shareAsync(uri, Platform.OS === "android" && mime ? { mimeType: mime, dialogTitle: name } : {});
      }
    } catch {
      toast({ title: t("mobile.files.downloadFailed"), icon: "x" });
    } finally {
      setBusy(null);
    }
  };

  const saveToPhotos = async (target: ReviewDownloadTarget) => {
    if (busy !== null || !target.url) return;
    setBusy("photos");
    try {
      const perm = await MediaLibrary.requestPermissionsAsync(true, [target.mediaKind === "video" ? "video" : "photo"]);
      if (!perm.granted) {
        toast({
          title: t("mobile.files.photosDenied"),
          subtitle: t("mobile.files.photosDeniedSub"),
          icon: "x",
          action: { label: t("mobile.common.openSettings"), onPress: () => void Linking.openSettings() },
        });
        return;
      }
      const { uri } = await downloadToCache(target);
      await MediaLibrary.Asset.create(uri);
      successHaptic();
      toast({ title: t("mobile.files.saved"), icon: "photos" });
    } catch {
      toast({ title: t("mobile.files.saveFailed"), icon: "x" });
    } finally {
      setBusy(null);
    }
  };

  const share = async (target: ReviewDownloadTarget) => {
    if (busy !== null || !target.url) return;
    setBusy("share");
    try {
      if (!(await Sharing.isAvailableAsync())) throw new Error("sharing unavailable");
      const { uri, name, mime } = await downloadToCache(target);
      await Sharing.shareAsync(uri, Platform.OS === "android" && mime ? { mimeType: mime, dialogTitle: name } : {});
    } catch {
      toast({ title: t("mobile.files.shareFailed"), icon: "x" });
    } finally {
      setBusy(null);
    }
  };

  return { busy, download, saveToPhotos, share };
}
