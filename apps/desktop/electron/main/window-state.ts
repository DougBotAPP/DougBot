/**
 * The main window as the person left it: size, place, maximized and zoom, kept between launches in `window.json` (the
 * app's config folder, the file the app has always used). Saved as it moves and resizes (at most every half second),
 * when it is closed and when the app quits. The frame lives in memory the moment it changes; the disk gets only the
 * latest of a burst, written off the main flow (`WRITE_GEN`: a write that finds a newer one behind it does nothing).
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { appConfigDir } from "./paths";

export interface Saved {
  /** Logical points of the window's frame (its content's size, its outer position). */
  x: number | null;
  y: number | null;
  width: number | null;
  height: number | null;
  maximized: boolean;
  /** Index into the zoom steps (menus.ts). */
  zoom: number | null;
}

export interface Area {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** The part of a window this reads. */
export interface FrameSource {
  isFullScreen(): boolean;
  isMinimized(): boolean;
  isMaximized(): boolean;
  getPosition(): number[];
  getContentSize(): number[];
}

/** At most one frame kept every this long while a window moves. */
export const EVERY_MS = 500;
/** Writes wait this long for a newer frame to replace them. */
export const COALESCE_MS = 80;

const empty = (): Saved => ({ x: null, y: null, width: null, height: null, maximized: false, zoom: null });

const number = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null);

/** `window.json`'s text; whatever it lacks or gets wrong is left out (a file from an older version, a damaged one). */
export function parse(text: string): Saved {
  try {
    const value: unknown = JSON.parse(text);
    if (!value || typeof value !== "object" || Array.isArray(value)) return empty();
    const v = value as Record<string, unknown>;
    const zoom = number(v.zoom);
    return {
      x: number(v.x),
      y: number(v.y),
      width: number(v.width),
      height: number(v.height),
      maximized: v.maximized === true,
      zoom: zoom !== null && Number.isInteger(zoom) && zoom >= 0 ? zoom : null,
    };
  } catch {
    return empty();
  }
}

const file = (): string => join(appConfigDir(), "window.json");

let cached: Saved | null = null;
let WRITE_GEN = 0;
let pendingWrite: { path: string; saved: Saved } | null = null;
let lastRemembered = 0;

/** What was kept, read from the disk once. */
export function load(): Saved {
  if (cached) return { ...cached };
  let loaded = empty();
  try {
    // The one blocking read of the app's start: the window can't be made without knowing where it was.
    loaded = parse(readFileSync(file(), "utf8"));
  } catch {
    // None kept yet.
  }
  cached = loaded;
  return { ...loaded };
}

/** Loads it without blocking (the entry reads it while the rest of the app starts). */
export async function preload(): Promise<void> {
  if (cached) return;
  try {
    cached = parse(await readFile(file(), "utf8"));
  } catch {
    cached ??= empty();
  }
}

/** Changes what is kept in memory at once and writes it to the disk soon, once for a burst. */
export function update(change: (saved: Saved) => void): void {
  const before = cached ?? load();
  const next: Saved = { ...before };
  change(next);
  if (JSON.stringify(next) === JSON.stringify(before)) return;
  cached = next;
  const path = file();
  pendingWrite = { path, saved: next };
  const gen = ++WRITE_GEN;
  setTimeout(() => {
    // A newer frame replaced this one meanwhile: its own write goes.
    if (WRITE_GEN !== gen || !pendingWrite) return;
    const { path: to, saved } = pendingWrite;
    pendingWrite = null;
    void mkdir(join(to, ".."), { recursive: true })
      .then(() => writeFile(to, JSON.stringify(saved)))
      .catch(() => {});
  }, COALESCE_MS).unref?.();
}

/** Whatever is waiting to be written goes to the disk now (the app is leaving). */
export function flushNow(): void {
  if (!pendingWrite) return;
  const { path, saved } = pendingWrite;
  pendingWrite = null;
  WRITE_GEN += 1;
  try {
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, JSON.stringify(saved));
  } catch {
    // The folder is gone or read-only: nothing to keep.
  }
}

/**
 * The frame as it is now. Full screen or minimized frames aren't kept (the window comes back as it was before); a
 * maximized one keeps its last normal frame. `throttle`: at most every half second.
 */
export function remember(window: FrameSource, throttle: boolean, now: number = Date.now()): void {
  if (throttle) {
    if (now - lastRemembered < EVERY_MS) return;
    lastRemembered = now;
  }
  if (window.isFullScreen() || window.isMinimized()) return;
  const maximized = window.isMaximized();
  const [x, y] = window.getPosition();
  const [width, height] = window.getContentSize();
  update((saved) => {
    saved.maximized = maximized;
    if (!maximized && x !== undefined && y !== undefined && width !== undefined && height !== undefined) {
      saved.x = x;
      saved.y = y;
      saved.width = width;
      saved.height = height;
    }
  });
}

/** How much of the window's top-left corner has to be on a screen for the person to be able to grab it. */
const GRAB = { width: 120, height: 40 };

/**
 * Where the window opens: its kept place when a screen still shows enough of its title bar (a screen taken away, a
 * resolution changed), else null (centered). The size always fits the biggest screen (the kept size of a larger one).
 */
export function placeOn(
  saved: Saved,
  areas: readonly Area[],
  fallback: { width: number; height: number },
): { x?: number; y?: number; width: number; height: number } {
  const biggest = areas.reduce<Area | null>((a, b) => (!a || b.width * b.height > a.width * a.height ? b : a), null);
  let width = saved.width ?? fallback.width;
  let height = saved.height ?? fallback.height;
  if (biggest) {
    width = Math.min(width, biggest.width);
    height = Math.min(height, biggest.height);
  }
  const { x, y } = saved;
  if (x === null || y === null) return { width, height };
  const seen = areas.some((a) => {
    const w = Math.min(x + GRAB.width, a.x + a.width) - Math.max(x, a.x);
    const h = Math.min(y + GRAB.height, a.y + a.height) - Math.max(y, a.y);
    return w >= GRAB.width / 2 && h >= GRAB.height / 2;
  });
  return seen ? { x: Math.round(x), y: Math.round(y), width, height } : { width, height };
}

/** For tests. */
export function resetWindowState(): void {
  cached = null;
  pendingWrite = null;
  WRITE_GEN += 1;
  lastRemembered = 0;
}

/** For tests: how many writes were asked for. */
export const writeGeneration = (): number => WRITE_GEN;
