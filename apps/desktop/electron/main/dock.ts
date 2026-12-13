/**
 * The Dock: the app is always in it, like any other app (the bundle is a regular app, never a menu bar only one, so
 * the icon needs no switch at runtime and can be kept in the Dock). Its badge shows what waits on the person (the
 * number, or a dot when there is only unread), and it bounces once when something new waits while the app isn't in
 * front. Windows shows the same on the taskbar button (an overlay dot) and Linux on the launcher, where the desktop
 * supports it.
 */
import { api } from "./api";
import { isLinux, isMac, isWindows } from "./paths";
import { emitTo } from "./windows";

export const BADGE_EVENT = "badge://counts";

/** What the badge says: the count (99+ past 99), a dot for unread only, nothing otherwise. */
export function label(waiting: number, unread: number): string | null {
  if (waiting === 0 && unread === 0) return null;
  if (waiting === 0) return "•";
  return waiting > 99 ? "99+" : String(waiting);
}

/** The taskbar's overlay on Windows: a dot (16 × 16), drawn here. */
export const DOT_SIZE = 16;
export const DOT_RGBA: readonly [number, number, number, number] = [214, 52, 52, 255];

/** The dot's pixels, `rgba` or the `bgra` Electron's bitmaps are made from. */
export function dotPixels(order: "rgba" | "bgra" = "rgba"): Buffer {
  const pixels = Buffer.alloc(DOT_SIZE * DOT_SIZE * 4);
  const [r, g, b, a] = DOT_RGBA;
  for (let y = 0; y < DOT_SIZE; y += 1) {
    for (let x = 0; x < DOT_SIZE; x += 1) {
      const dx = x - 7.5;
      const dy = y - 7.5;
      if (dx * dx + dy * dy > 49) continue;
      const at = (y * DOT_SIZE + x) * 4;
      pixels.set(order === "rgba" ? [r, g, b, a] : [b, g, r, a], at);
    }
  }
  return pixels;
}

/** What the badge showed last: `waiting` going up bounces the icon. */
let lastWaiting = 0;
let lastBadgeKey: string | null = null;
let cachedDotImage: { impl: unknown; image: import("electron").NativeImage } | null = null;
let lastWinOverlay: { window: BadgeWindow | null; text: string } | null = null;

/** Whether `waiting` is more than before, remembering it. */
export function more(waiting: number): boolean {
  const grew = waiting > lastWaiting;
  lastWaiting = waiting;
  return grew;
}

/** The count a page sent, as the badge takes it: a whole number. */
const count = (value: unknown): number => {
  const n = typeof value === "number" && Number.isFinite(value) ? Math.floor(value) : 0;
  return Math.max(0, Math.min(n, 4_294_967_295));
};
export const counted = count;

/** The part of a window the badge touches. */
export interface BadgeWindow {
  setOverlayIcon(overlay: import("electron").NativeImage | null, description: string): void;
  flashFrame(flag: boolean): void;
}

/**
 * Each server window's own counts, by its web contents id (docs/adr/doug-0156-desktop-multi-server-windows.md): the
 * badge says them all together, so one window's page going (closed, loading again) never wipes another's.
 */
const counts = new Map<number, { waiting: number; unread: number }>();

/** One window's counts (`this_mac` `badge` from its page); the totals of every window open. */
export function countsFor(source: number, waitingIn: number, unreadIn: number): { waiting: number; unread: number } {
  const waiting = count(waitingIn);
  const unread = count(unreadIn);
  if (waiting === 0 && unread === 0) counts.delete(source);
  else counts.set(source, { waiting, unread });
  return totals();
}

/** What every window's counts add up to. */
export function totals(): { waiting: number; unread: number } {
  let waiting = 0;
  let unread = 0;
  for (const c of counts.values()) {
    waiting += c.waiting;
    unread += c.unread;
  }
  return { waiting: count(waiting), unread: count(unread) };
}

/** A window closed for good: its counts leave the totals. Whether there was anything to take away. */
export function forgetWindow(source: number): boolean {
  return counts.delete(source);
}

/**
 * One window's page said its counts (`this_mac` `badge`): the badge shows every window's together.
 * `source`: the page's window (its web contents id); `front`, `window` as `setBadge`'s.
 */
export function setWindowBadge(
  source: number,
  waiting: number,
  unread: number,
  front: boolean,
  window: BadgeWindow | null,
): void {
  const all = countsFor(source, waiting, unread);
  setBadge(all.waiting, all.unread, front, window);
}

/**
 * The site's counts, every window's together: the badge, a bounce when more waits than before, and the popover's "3
 * waiting for you". `front`: a server window is the one in front. `window`: the server window in front, or the popover
 * when there is none (the taskbar button on Windows, the launcher on Linux).
 */
export function setBadge(waitingIn: number, unreadIn: number, front: boolean, window: BadgeWindow | null): void {
  const waiting = count(waitingIn);
  const unread = count(unreadIn);
  const { app, nativeImage } = api();
  const text = label(waiting, unread);
  const badgeKey = `${waiting}:${unread}:${text ?? ""}`;
  if (lastBadgeKey !== badgeKey) {
    lastBadgeKey = badgeKey;
    emitTo("popover", BADGE_EVENT, { waiting, unread });
    if (isMac()) app.dock?.setBadge(text ?? "");
    else if (isLinux()) app.setBadgeCount(waiting > 0 ? waiting : 0);
  }
  if (isWindows()) {
    const winText = text ?? "";
    if (!lastWinOverlay || lastWinOverlay.window !== window || lastWinOverlay.text !== winText) {
      lastWinOverlay = { window, text: winText };
      if (text) {
        if (!cachedDotImage || cachedDotImage.impl !== nativeImage) {
          cachedDotImage = {
            impl: nativeImage,
            image: nativeImage.createFromBitmap(dotPixels("bgra"), { width: DOT_SIZE, height: DOT_SIZE }),
          };
        }
        window?.setOverlayIcon(cachedDotImage.image, text);
      } else {
        window?.setOverlayIcon(null, "");
      }
    }
  }
  if (more(waiting) && !front) {
    if (isMac()) app.dock?.bounce("informational");
    else window?.flashFrame(true);
  }
}

/** For tests. */
export function resetDock(): void {
  lastWaiting = 0;
  lastBadgeKey = null;
  cachedDotImage = null;
  lastWinOverlay = null;
  counts.clear();
}
