import { Directory, File, FileMode, Paths } from "expo-file-system";
import { appHeaders, readCookie } from "@/lib/auth";
import { safeFileName } from "../files/logic";
import { type LocalCopy, useCopyActions } from "../files/saving";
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
  return useCopyActions(downloadToCache, (target) => target.mediaKind ?? "photo");
}
