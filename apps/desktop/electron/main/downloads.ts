/**
 * A finished download, said where the person looks. The window that downloaded shows the site's own toast ("Saved in
 * Downloads", the file's name, "Show in folder"); the system's notification says it while the window is behind, or when
 * the page there is too old to show it. Windows hides the system's notification on its own (Do not disturb, a window
 * in full screen), so the toast is the one that always shows.
 *
 * The page never names a path: it gets a token for the file, and "Show in folder" names the token back.
 */
import { randomUUID } from "node:crypto";

/** How many finished downloads "Show in folder" still finds. */
export const DOWNLOADS_KEPT = 20;

/** A download's token, as `randomUUID` makes it. */
export const DOWNLOAD_TOKEN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const kept = new Map<string, string>();

/** Keeps a finished download's path under a new token (the oldest goes past `DOWNLOADS_KEPT`). */
export function keepDownload(path: string, token: string = randomUUID()): string {
  kept.set(token, path);
  while (kept.size > DOWNLOADS_KEPT) {
    const oldest = kept.keys().next().value;
    if (oldest === undefined) break;
    kept.delete(oldest);
  }
  return token;
}

/** The path a token was given for; null for a token the app never gave or no longer keeps. */
export const downloadPath = (token: string): string | null => kept.get(token) ?? null;

/** The page's toast for a finished download (a fixed name, JSON-quoted words): true only where the page showed it. */
export const downloadToastScript = (token: string, name: string, folder: string): string =>
  `window.__agentesDownloaded?.(${[token, name, folder].map((a) => JSON.stringify(a)).join(",")}) === true`;

/** The file in its folder (Explorer, Finder, the file manager), selected. */
export async function revealDownload(token: string): Promise<void> {
  const path = downloadPath(token);
  if (!path) throw "unknown download";
  const { shell } = await import("electron");
  shell.showItemInFolder(path);
}
