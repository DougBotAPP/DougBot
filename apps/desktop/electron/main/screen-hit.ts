/**
 * Cross-platform screen hit-testing and cropped region screenshot capture for the floating screen pointer.
 *
 * - macOS: reads the Accessibility tree at `(x, y)` directly via `mac-native.ts` (`AXUIElementCopyElementAtPosition`).
 * - Windows: keeps a single persistent PowerShell UIAutomation worker process (stdin `x y ownPid` → stdout JSON line)
 *   so hit-testing runs in ~10-20ms without PowerShell cold-start overhead, with DIP ↔ physical pixel scaling.
 * - Linux: queries AT-SPI2 via a reusable Python3 helper (falls back to null when unavailable).
 * - Region capture: grabs the display thumbnail via Electron's `desktopCapturer` and crops to the exact box.
 */
import { createRequire } from "node:module";
import { api } from "./api";
import { createLinuxHitWorker } from "./linux-hit";
import { isLinux, isMac, isWindows } from "./paths";
import { createWindowsHitWorker } from "./windows-hit";

export { LINUX_HIT_SCRIPT } from "./linux-hit";
export { WINDOWS_WORKER_SCRIPT } from "./windows-hit";

export interface ScreenHitRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ScreenHitTarget {
  app: string;
  controlApp?: string;
  bundleId?: string;
  windowTitle?: string;
  role?: string;
  label?: string;
  text?: string;
  selection?: string;
  surroundingText?: string;
  rect: ScreenHitRect;
}

/** Pure crop math: maps a screen-space DIP rect onto a display's captured pixel image, clamped to image bounds. */
export function cropBoxFor(
  rect: ScreenHitRect,
  displayBounds: ScreenHitRect,
  imageSize: { width: number; height: number },
): ScreenHitRect | null {
  if (
    ![
      rect.x,
      rect.y,
      rect.width,
      rect.height,
      displayBounds.x,
      displayBounds.y,
      displayBounds.width,
      displayBounds.height,
      imageSize.width,
      imageSize.height,
    ].every(Number.isFinite) ||
    rect.width <= 0 ||
    rect.height <= 0 ||
    displayBounds.width <= 0 ||
    displayBounds.height <= 0 ||
    imageSize.width <= 0 ||
    imageSize.height <= 0
  ) {
    return null;
  }
  const scaleX = imageSize.width / displayBounds.width;
  const scaleY = imageSize.height / displayBounds.height;
  const relX = (rect.x - displayBounds.x) * scaleX;
  const relY = (rect.y - displayBounds.y) * scaleY;
  const relW = rect.width * scaleX;
  const relH = rect.height * scaleY;
  const x = Math.max(0, Math.ceil(relX));
  const y = Math.max(0, Math.ceil(relY));
  const width = Math.min(imageSize.width, Math.floor(relX + relW)) - x;
  const height = Math.min(imageSize.height, Math.floor(relY + relH)) - y;
  if (width <= 0 || height <= 0) return null;
  return { x, y, width, height };
}

/** Normalizes a hit-test result into the server's `ScreenRefInput` payload shape. */
export function screenRefFromHit(hit: ScreenHitTarget): {
  app: string;
  bundleId?: string;
  windowTitle?: string;
  role?: string;
  label?: string;
  text?: string;
  selection?: string;
  surroundingText?: string;
  rect: ScreenHitRect;
} {
  return {
    app: hit.app.trim().slice(0, 120) || "Screen",
    ...(hit.bundleId ? { bundleId: hit.bundleId.slice(0, 200) } : {}),
    ...(hit.windowTitle ? { windowTitle: hit.windowTitle.slice(0, 300) } : {}),
    ...(hit.role ? { role: hit.role.slice(0, 80) } : {}),
    ...(hit.label ? { label: hit.label.slice(0, 300) } : {}),
    ...(hit.text ? { text: hit.text.slice(0, 8000) } : {}),
    ...(hit.selection ? { selection: hit.selection.slice(0, 4000) } : {}),
    ...(hit.surroundingText ? { surroundingText: hit.surroundingText.slice(0, 8000) } : {}),
    rect: hit.rect,
  };
}

const linuxWorker = createLinuxHitWorker();
const hitTestLinux = linuxWorker.hit;

const windowsWorker = createWindowsHitWorker();

export function prepareScreenHitWorker(): void {
  if (isLinux()) linuxWorker.prepare();
  if (isWindows()) windowsWorker.prepare();
}

export function disposeScreenHitWorkers(): void {
  linuxWorker.dispose();
  windowsWorker.dispose();
}

export async function hitTestWindows(
  x: number,
  y: number,
  ownPid: number,
  query = windowsWorker.hit,
): Promise<ScreenHitTarget | null> {
  try {
    const { screen } = api();
    const point = screen.dipToScreenPoint({ x, y });
    const hit = await query(point.x, point.y, ownPid);
    if (!hit) return null;
    const { rect } = hit;
    if (
      ![rect.x, rect.y, rect.width, rect.height].every(Number.isSafeInteger) ||
      point.x < rect.x ||
      point.x >= rect.x + rect.width ||
      point.y < rect.y ||
      point.y >= rect.y + rect.height
    )
      return null;
    const bounds = screen.screenToDipRect(null, rect);
    return bounds.width > 0 && bounds.height > 0 ? { ...hit, rect: bounds } : null;
  } catch {
    return null;
  }
}

const requireModule = createRequire(import.meta.url);
type KeyState = (virtualKey: number) => number;
let getKeyState: KeyState | null | undefined;

export function rightAltDown(readKey: KeyState): boolean {
  return (readKey(0xa5) & 0x8000) !== 0;
}

export function windowsRightAltPressed(): boolean {
  if (!isWindows()) return false;
  if (getKeyState === undefined) {
    try {
      const koffi = requireModule("koffi") as typeof import("koffi");
      getKeyState = koffi.load("user32.dll").func("short GetAsyncKeyState(int vKey)") as KeyState;
    } catch {
      getKeyState = null;
    }
  }
  return getKeyState !== null && rightAltDown(getKeyState);
}

/**
 * Cross-platform hold-to-point modifier check:
 * - macOS: Right Option (`kVK_RightOption = 61`) via `CGEventSourceKeyState`.
 * - Windows: Right Alt (`VK_RMENU = 0xA5`) via `GetAsyncKeyState`.
 */
export async function isHoldTriggerPressed(either = false): Promise<boolean> {
  if (isMac()) {
    const mac = await import("./mac-native");
    return mac.rightOptionPressed(either);
  }
  if (isWindows()) return windowsRightAltPressed();
  return false;
}

/**
 * Hit-tests the UI element under screen DIP coordinates `(x, y)` on the current OS, ignoring DougBot's own process.
 * Returns null if no element is readable (the overlay then allows dragging a custom region).
 */
export async function hitTestScreen(
  x: number,
  y: number,
  ownPid: number = process.pid,
): Promise<ScreenHitTarget | null> {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  if (isMac()) {
    const mac = await import("./mac-native");
    return mac.elementAtPoint(x, y, ownPid);
  }
  if (isWindows()) return hitTestWindows(x, y, ownPid);
  if (isLinux()) return hitTestLinux(x, y, ownPid);
  return null;
}

export async function captureRegions(displayId: number, bounds: ScreenHitRect, regions: ScreenHitRect[]) {
  const { desktopCapturer, screen } = api();
  const displays = screen.getAllDisplays();
  const display = displays.find((candidate) => candidate.id === displayId);
  if (
    !display ||
    display.bounds.x !== bounds.x ||
    display.bounds.y !== bounds.y ||
    display.bounds.width !== bounds.width ||
    display.bounds.height !== bounds.height
  )
    throw "display_changed";
  const scale = Math.min(2, Math.max(1, display.scaleFactor || 1), 3840 / Math.max(bounds.width, bounds.height));
  const sources = await desktopCapturer.getSources({
    types: ["screen"],
    thumbnailSize: { width: Math.round(bounds.width * scale), height: Math.round(bounds.height * scale) },
  });
  const source =
    sources.find((candidate) => candidate.display_id === String(display.id)) ??
    (displays.length === 1 && sources.length === 1 && !sources[0]?.display_id ? sources[0] : undefined);
  if (!source || source.thumbnail.isEmpty()) throw "capture_unavailable";
  const size = source.thumbnail.getSize();
  if (Math.abs(size.width * bounds.height - size.height * bounds.width) > Math.max(bounds.width, bounds.height) * 2)
    throw "display_changed";
  let total = 0;
  return regions.map((region) => {
    const crop = cropBoxFor({ ...region, x: bounds.x + region.x, y: bounds.y + region.y }, bounds, size);
    if (!crop || crop.width < 2 || crop.height < 2) throw "bad_crop";
    const image = source.thumbnail.crop(crop);
    const png = image.toPNG();
    total += png.length;
    if (!png.length || total > 12 * 1024 * 1024) throw "capture_size";
    const ratio = Math.min(1, 600 / crop.width, 320 / crop.height);
    const preview =
      ratio < 1
        ? image.resize({
            width: Math.max(1, Math.round(crop.width * ratio)),
            height: Math.max(1, Math.round(crop.height * ratio)),
          })
        : image;
    return { png, thumbnail: preview.toDataURL(), sample: image.resize({ width: 96, height: 96 }).toBitmap() };
  });
}
