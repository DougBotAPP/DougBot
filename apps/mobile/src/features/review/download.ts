import { Directory, File, FileMode, Paths } from "expo-file-system";
import * as MediaLibrary from "expo-media-library";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Linking } from "react-native";
import { appHeaders, readCookie } from "@/lib/auth";
import { useToast } from "@/ui";
import { safeFileName } from "../files/logic";
import { type LocalCopy, openShareSheet, useDownloadFailed, useKeepOnPhone } from "../files/saving";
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
async function downloadToCache(target: ReviewDownloadTarget): Promise<LocalCopy> {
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
  const keep = useKeepOnPhone();
  const failed = useDownloadFailed();
  const [busy, setBusy] = useState<ReviewDownloadBusy>(null);

  const download = async (target: ReviewDownloadTarget, busyKey: "download" | "zip" = "download") => {
    if (busy !== null) return;
    setBusy(busyKey);
    try {
      await keep(await downloadToCache(target), () => setBusy(null));
    } catch (error) {
      failed(error);
    } finally {
      setBusy(null);
    }
  };

  const saveToPhotos = async (target: ReviewDownloadTarget) => {
    if (busy !== null) return;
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
    if (busy !== null) return;
    setBusy("share");
    try {
      const copy = await downloadToCache(target);
      setBusy(null);
      await openShareSheet(copy);
    } catch {
      toast({ title: t("mobile.files.shareFailed"), icon: "x" });
    } finally {
      setBusy(null);
    }
  };

  return { busy, download, saveToPhotos, share };
}
