/**
 * The system's notification, and the one question a click on the app's Dock icon asks after one of the server here's
 * (`takeNoticeClick`): within thirty seconds of it, the popover opens, where its banner says what happened.
 */

/** When the server here last told something with the system's notification. */
let noticeAt: number | null = null;

/** A click on that notification brings the app forward within this long. */
const NOTICE_OPENS_FOR_MS = 30_000;

/** Shows a system notification; nothing where the system has none or it is refused. */
export async function systemNotify(title: string, body: string, onClick?: () => void): Promise<void> {
  try {
    const { Notification } = await import("electron");
    if (!Notification.isSupported()) return;
    const notification = new Notification({ title, body });
    if (onClick) notification.on("click", onClick);
    notification.show();
  } catch {
    // Outside Electron (a test), or the system refused: nothing is shown.
  }
}

/** The server here told something with the system's notification. */
export function markNotice(now: number = Date.now()): void {
  noticeAt = now;
}

/** The app came forward: true once, within thirty seconds of a notification of the server here. */
export function takeNoticeClick(now: number = Date.now()): boolean {
  const at = noticeAt;
  noticeAt = null;
  return at !== null && now - at <= NOTICE_OPENS_FOR_MS;
}
