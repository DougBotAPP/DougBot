/**
 * The Dock: the app is always in it, like any other app (the bundle is a regular app, never a menu bar only one, so
 * the icon needs no switch at runtime and can be kept in the Dock). Its badge is a number: what waits on the person,
 * or, with nothing waiting, what is unread. It bounces once when something new waits while the app isn't in front.
 * Windows shows the number on the taskbar button (a small overlay, "9+" past 9) and Linux on the launcher, where the
 * desktop supports it.
 */
import { api } from "./api";
import { isLinux, isMac, isWindows } from "./paths";
import { emitTo } from "./windows";

export const BADGE_EVENT = "badge://counts";

/** What the badge says: what waits, else what is unread (99+ past 99), nothing otherwise. */
export function label(waiting: number, unread: number): string | null {
  const n = waiting > 0 ? waiting : unread;
  if (n === 0) return null;
  return n > 99 ? "99+" : String(n);
}

/** The taskbar's overlay on Windows: a disc with the number, drawn here at twice its 16 × 16. */
export const DISC_SIZE = 32;
export const DISC_SCALE = 2;
export const DISC_RGBA: readonly [number, number, number, number] = [214, 52, 52, 255];
const INK_RGBA: readonly [number, number, number, number] = [255, 255, 255, 255];

/** The digits and the plus, 3 wide and 5 tall, a row per number (its three low bits, left to right). */
const GLYPHS: Record<string, readonly number[]> = {
  "0": [7, 5, 5, 5, 7],
  "1": [2, 6, 2, 2, 7],
  "2": [7, 1, 7, 4, 7],
  "3": [7, 1, 7, 1, 7],
  "4": [5, 5, 7, 1, 1],
  "5": [7, 4, 7, 1, 7],
  "6": [7, 4, 7, 5, 7],
  "7": [7, 1, 1, 2, 2],
  "8": [7, 5, 7, 5, 7],
  "9": [7, 5, 7, 1, 7],
  "+": [0, 2, 7, 2, 0],
};

/** The words on the disc: one digit, or "9+", which is what fits. */
export const discText = (text: string) => (text.length > 1 ? "9+" : text);

const DISC_MIDDLE = (DISC_SIZE - 1) / 2;
const DISC_RADIUS_SQ = (DISC_SIZE / 2) ** 2;

/** The disc's pixels with its number, `rgba` or the `bgra` Electron's bitmaps are made from. */
export function discPixels(text: string, order: "rgba" | "bgra" = "rgba"): Buffer {
  const pixels = Buffer.alloc(DISC_SIZE * DISC_SIZE * 4);
  const isRgba = order === "rgba";
  const d0 = isRgba ? DISC_RGBA[0] : DISC_RGBA[2];
  const d1 = DISC_RGBA[1];
  const d2 = isRgba ? DISC_RGBA[2] : DISC_RGBA[0];
  const d3 = DISC_RGBA[3];
  for (let y = 0; y < DISC_SIZE; y += 1) {
    const dy2 = (y - DISC_MIDDLE) ** 2;
    const rowOff = y * DISC_SIZE;
    for (let x = 0; x < DISC_SIZE; x += 1) {
      if ((x - DISC_MIDDLE) ** 2 + dy2 <= DISC_RADIUS_SQ) {
        const o = (rowOff + x) * 4;
        pixels[o] = d0;
        pixels[o + 1] = d1;
        pixels[o + 2] = d2;
        pixels[o + 3] = d3;
      }
    }
  }
  const chars = [...discText(text)];
  const unit = chars.length > 1 ? 3 : 4;
  const left = Math.floor((DISC_SIZE - (chars.length * 4 - 1) * unit) / 2);
  const top = Math.floor((DISC_SIZE - 5 * unit) / 2);
  const i0 = isRgba ? INK_RGBA[0] : INK_RGBA[2];
  const i1 = INK_RGBA[1];
  const i2 = isRgba ? INK_RGBA[2] : INK_RGBA[0];
  const i3 = INK_RGBA[3];
  for (let i = 0; i < chars.length; i += 1) {
    const char = chars[i];
    const glyph = char !== undefined ? GLYPHS[char] : undefined;
    if (!glyph) continue;
    for (let gy = 0; gy < glyph.length; gy += 1) {
      const row = glyph[gy] ?? 0;
      for (let gx = 0; gx < 3; gx += 1) {
        if (!(row & (4 >> gx))) continue;
        const bx = left + (i * 4 + gx) * unit;
        const by = top + gy * unit;
        for (let y = 0; y < unit; y += 1) {
          const rowOff = (by + y) * DISC_SIZE + bx;
          for (let x = 0; x < unit; x += 1) {
            const o = (rowOff + x) * 4;
            pixels[o] = i0;
            pixels[o + 1] = i1;
            pixels[o + 2] = i2;
            pixels[o + 3] = i3;
          }
        }
      }
    }
  }
  return pixels;
}

/** What the badge showed last: `waiting` going up bounces the icon. */
let lastWaiting = 0;
let lastBadgeKey: string | null = null;
let cachedDisc: { impl: unknown; text: string; image: import("electron").NativeImage } | null = null;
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
    else if (isLinux()) app.setBadgeCount(waiting > 0 ? waiting : unread);
  }
  if (isWindows()) {
    const winText = text ?? "";
    if (!lastWinOverlay || lastWinOverlay.window !== window || lastWinOverlay.text !== winText) {
      lastWinOverlay = { window, text: winText };
      if (text) {
        const said = discText(text);
        if (!cachedDisc || cachedDisc.impl !== nativeImage || cachedDisc.text !== said) {
          cachedDisc = {
            impl: nativeImage,
            text: said,
            image: nativeImage.createFromBitmap(discPixels(said, "bgra"), {
              width: DISC_SIZE,
              height: DISC_SIZE,
              scaleFactor: DISC_SCALE,
            }),
          };
        }
        window?.setOverlayIcon(cachedDisc.image, text);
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
  cachedDisc = null;
  lastWinOverlay = null;
  counts.clear();
}
