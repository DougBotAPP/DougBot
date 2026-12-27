/**
 * The system's notification, and the one question a click on the app's Dock icon asks after one of the server here's
 * (`takeNoticeClick`): within thirty seconds of it, the popover opens, where its banner says what happened.
 */

import { api } from "./api";

/** When the server here last told something with the system's notification. */
let noticeAt: number | null = null;

/** A click on that notification brings the app forward within this long. */
const NOTICE_OPENS_FOR_MS = 30_000;

/**
 * Notifications on screen, held until they go: one the garbage collector takes loses its click (Windows keeps the
 * toast in the Action Center, where a click then does nothing). Bounded with FIFO eviction and an unref'd TTL because
 * macOS/Linux Notification Center often never emits `close` for expired banners.
 */
export const MAX_SHOWING = 20;
const SHOWING_TTL_MS = 5 * 60_000;
const showing = new Map<import("electron").Notification, ReturnType<typeof setTimeout>>();

function dropShowing(notification: import("electron").Notification): void {
  const timer = showing.get(notification);
  if (timer !== undefined) clearTimeout(timer);
  showing.delete(notification);
}

/** Number of notifications currently retained (for tests). */
export const showingCount = (): number => showing.size;

/** Clears retained notification references and timers (for tests). */
export function resetNotify(): void {
  for (const timer of showing.values()) clearTimeout(timer);
  showing.clear();
  noticeAt = null;
}

/** Shows a system notification; nothing where the system has none or it is refused. */
export async function systemNotify(title: string, body: string, onClick?: () => void): Promise<void> {
  try {
    const { Notification } = api();
    if (!Notification?.isSupported?.()) return;
    const notification = new Notification({ title, body });
    while (showing.size >= MAX_SHOWING) {
      const oldest = showing.keys().next().value;
      if (!oldest) break;
      dropShowing(oldest);
    }
    const ttl = setTimeout(() => dropShowing(notification), SHOWING_TTL_MS);
    ttl.unref?.();
    showing.set(notification, ttl);
    const done = () => dropShowing(notification);
    notification.on("click", () => {
      done();
      onClick?.();
    });
    notification.on("close", done);
    notification.on("failed", done);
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
