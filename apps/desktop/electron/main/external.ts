/** What the app asks the system to open: a link in the person's browser, a folder in Finder, a program. Never from a path a page chose unchecked. */

/** Opens `url` in the person's browser (or the system's handler for it). */
export async function openUrl(url: string): Promise<void> {
  const { shell } = await import("electron");
  await shell.openExternal(url);
}

/** Opens a file or folder (a folder in Finder) or an app with the system's own handler. Rejects with the system's words when it can't. */
export async function openPath(path: string): Promise<void> {
  const { shell } = await import("electron");
  const failed = await shell.openPath(path);
  if (failed) throw failed;
}
