/**
 * Closes every sheet and pushed screen and waits until the native close is over, before the caller changes what the
 * whole app shows (another workspace, another server).
 *
 * Switching workspaces closed the app on Android: the switcher is a native form sheet, and the workspace changed while
 * it was still closing. Every screen under it drew the other workspace, the sheet's own rows changed size under its
 * `fitToContents` detent, and on a new server the whole tree mounted again, all during the sheet's close animation. The
 * native sheet doesn't survive that on every phone. So the close comes first, and the change only once it is over.
 */
export interface Closer {
  canDismiss(): boolean;
  dismissTo(href: "/"): void;
}

/** How long the native close of a sheet or a pushed screen runs after the navigation dropped it. */
export const CLOSE_SETTLE_MS = 500;
/** The longest the navigation may take to drop the screens before the change goes ahead anyway. */
export const CLOSE_MAX_MS = 2000;
const POLL_MS = 50;

const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

function stillOpen(nav: Closer): boolean {
  try {
    return nav.canDismiss();
  } catch {
    return false;
  }
}

/** True when something was open and closed (and its close is over), false when nothing was open. */
export async function closeScreens(nav: Closer, wait = sleep, now = Date.now): Promise<boolean> {
  if (!stillOpen(nav)) return false;
  try {
    nav.dismissTo("/");
  } catch {
    // The navigation isn't ready: nothing to wait for.
    return false;
  }
  const start = now();
  while (stillOpen(nav) && now() - start < CLOSE_MAX_MS) await wait(POLL_MS);
  await wait(CLOSE_SETTLE_MS);
  return true;
}

let switching = false;

/**
 * Runs `change` after the screens closed, one switch at a time: a second tap while the sheet is still closing is
 * ignored instead of starting another switch over the first.
 */
export async function afterScreensClose(nav: Closer, change: () => void | Promise<void>, wait = sleep) {
  if (switching) return;
  switching = true;
  try {
    await closeScreens(nav, wait);
    await change();
  } finally {
    switching = false;
  }
}
