/**
 * Cross-platform screen hit-testing and cropped region screenshot capture for the floating screen pointer.
 *
 * - macOS: reads the Accessibility tree at `(x, y)` directly via `mac-native.ts` (`AXUIElementCopyElementAtPosition`).
 * - Windows: keeps a single persistent PowerShell UIAutomation worker process (stdin `x y ownPid` → stdout JSON line)
 *   so hit-testing runs in ~10-20ms without PowerShell cold-start overhead, with DIP ↔ physical pixel scaling.
 * - Linux: queries AT-SPI2 through one Python process while the pointer is open (falls back to null when unavailable).
 * - Region capture: grabs the display thumbnail via Electron's `desktopCapturer` and crops to the exact box.
 */
import { type ChildProcess, execFile, spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { screenTextFields } from "@dougbot/ui/screen-ref";
import type { Display } from "electron";
import type { HoldControl } from "../shared/pointer-shortcut";
import type { ScreenHitRect, ScreenHitTarget } from "../shared/pointer-types";
import { api } from "./api";
import { isLinux, isMac, isWindows } from "./paths";

export type { ScreenHitRect, ScreenHitTarget } from "../shared/pointer-types";

/** Pure crop math: maps a screen-space DIP rect onto a display's captured pixel image, clamped to image bounds. */
export function cropBoxFor(
  rect: ScreenHitRect,
  displayBounds: ScreenHitRect,
  imageSize: { width: number; height: number },
): ScreenHitRect | null {
  const { width, height } = imageSize;
  const { x, y, width: w, height: h } = displayBounds;
  if (
    ![rect.x, rect.y, rect.width, rect.height, x, y, w, h].every(Number.isFinite) ||
    !Number.isSafeInteger(width) ||
    !Number.isSafeInteger(height) ||
    w <= 0 ||
    h <= 0 ||
    width <= 0 ||
    height <= 0
  )
    return null;
  // Clip the two edges independently. Moving the origin and keeping the width can expose adjacent content.
  const left = Math.max(0, Math.ceil(((rect.x - x) * width) / w));
  const top = Math.max(0, Math.ceil(((rect.y - y) * height) / h));
  const right = Math.min(width, Math.floor(((rect.x - x + rect.width) * width) / w));
  const bottom = Math.min(height, Math.floor(((rect.y - y + rect.height) * height) / h));
  return right > left && bottom > top ? { x: left, y: top, width: right - left, height: bottom - top } : null;
}

/** Some platforms omit display_id. Only a single screen and a single unnamed source are unambiguous. */
export function sourceForDisplay<T extends { display_id: string }>(sources: T[], id: number, displays: number) {
  if (displays === 1 && sources.length === 1 && sources[0]?.display_id === "") return sources[0];
  const matches = sources.filter((s) => s.display_id === String(id));
  return matches.length === 1 ? matches[0] : undefined;
}

/** Converts a Windows physical-pixel rect back to Electron DIP coordinates using `scaleFactor`. */
export function physicalRectToDip(rect: ScreenHitRect, scaleFactor: number): ScreenHitRect {
  const s = Number.isFinite(scaleFactor) && scaleFactor > 0 ? scaleFactor : 1;
  return {
    x: Math.round(rect.x / s),
    y: Math.round(rect.y / s),
    width: Math.max(1, Math.round(rect.width / s)),
    height: Math.max(1, Math.round(rect.height / s)),
  };
}

/** Normalizes a hit-test result into the server's `ScreenRefInput` payload shape. */
export function screenRefFromHit(hit: ScreenHitTarget): ScreenHitTarget {
  const item = screenTextFields(hit);
  return { ...item, app: item.app || "Screen", rect: hit.rect };
}

export const LINUX_HIT_SCRIPT = `
import json, sys
try:
    import gi
    gi.require_version("Atspi", "2.0")
    from gi.repository import Atspi, GLib
except Exception:
    sys.exit(0)

context = GLib.MainContext.default()

def hit(x, y, own_pid):
    # Process changes queued since the last point before traversing the current tree.
    while context.pending():
        context.iteration(False)
    desktop = Atspi.get_desktop(0)
    best = None
    best_area = 10**12

    def walk(node, app_name, win_title, depth):
        nonlocal best, best_area
        if depth > 14 or node is None:
            return
        try:
            comp = node.get_component_iface()
            if comp:
                ext = comp.get_extents(Atspi.CoordType.SCREEN)
                if ext.width > 0 and ext.height > 0:
                    if x < ext.x or x >= ext.x + ext.width or y < ext.y or y >= ext.y + ext.height:
                        return
                    area = ext.width * ext.height
                    if area < best_area:
                        text = ""
                        try:
                            ti = node.get_text_iface()
                            if ti:
                                n = min(ti.get_character_count(), 4000)
                                if n > 0:
                                    text = ti.get_text(0, n) or ""
                        except Exception:
                            pass
                        name = (node.get_name() or "").strip()
                        role = (node.get_role_name() or "").strip()
                        if text.strip() or name:
                            best_area = area
                            best = {
                                "app": app_name,
                                "windowTitle": win_title or None,
                                "role": role or None,
                                "label": name or None,
                                "text": (text.strip() or name) or None,
                                "rect": {"x": ext.x, "y": ext.y, "width": ext.width, "height": ext.height},
                            }
            count = node.get_child_count()
            limit = 80
            if comp and count > 1:
                try:
                    target = comp.get_accessible_at_point(x, y, Atspi.CoordType.SCREEN)
                except Exception:
                    target = None
                if target and target != node:
                    previous = best_area
                    walk(target, app_name, win_title, depth + 1)
                    if best_area < previous:
                        return
            for index in range(min(count, limit)):
                walk(node.get_child_at_index(index), app_name, win_title, depth + 1)
        except Exception:
            return

    for i in range(desktop.get_child_count()):
        app = desktop.get_child_at_index(i)
        if not app:
            continue
        try:
            if app.get_process_id() == own_pid:
                continue
            app_name = (app.get_name() or "").strip()
            if not app_name or "dougbot" in app_name.lower():
                continue
            for j in range(min(app.get_child_count(), 20)):
                win = app.get_child_at_index(j)
                if not win:
                    continue
                walk(win, app_name, (win.get_name() or "").strip(), 0)
        except Exception:
            continue

    return best

for line in sys.stdin:
    try:
        print(json.dumps(hit(*map(int, line.split()))), flush=True)
    except Exception:
        print("null", flush=True)
`;

/**
 * Persistent PowerShell UIAutomation worker script: loads UIAutomationClient once at startup, then reads
 * `"<physX> <physY> <ownPid>"` lines on stdin and writes one compact JSON line (or `"null"`) per request.
 */
export const WINDOWS_WORKER_SCRIPT = `
$ErrorActionPreference = 'SilentlyContinue'
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class DougWinHit {
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
  [StructLayout(LayoutKind.Sequential)]
  public struct RECT { public int Left, Top, Right, Bottom; }
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  public static IntPtr TopWindowBehind(int x, int y, int ownPid) {
    IntPtr found = IntPtr.Zero;
    EnumWindows((hwnd, _) => {
      if (!IsWindowVisible(hwnd) || IsIconic(hwnd)) return true;
      uint pid = 0;
      GetWindowThreadProcessId(hwnd, out pid);
      if (pid == 0 || (int)pid == ownPid) return true;
      RECT r;
      if (!GetWindowRect(hwnd, out r)) return true;
      if (r.Right - r.Left <= 1 || r.Bottom - r.Top <= 1) return true;
      if (x >= r.Left && x <= r.Right && y >= r.Top && y <= r.Bottom) {
        found = hwnd;
        return false;
      }
      return true;
    }, IntPtr.Zero);
    return found;
  }
}
"@
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker

function Read-ElText($node) {
  if ($null -eq $node) { return $null }
  $vp = $null
  if ($node.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$vp)) {
    if ($vp.Current.Value) { return $vp.Current.Value }
  }
  $tp = $null
  if ($node.TryGetCurrentPattern([System.Windows.Automation.TextPattern]::Pattern, [ref]$tp)) {
    $t = $tp.DocumentRange.GetText(4000)
    if ($t) { return $t }
  }
  if ($node.Current.Name) { return $node.Current.Name }
  return $null
}

while ($null -ne ($line = [Console]::In.ReadLine())) {
  $trimmed = $line.Trim()
  $parts = $trimmed.Split(' ')
  if ($parts.Length -lt 3) { [Console]::Out.WriteLine('null'); continue }
  $px = [int]$parts[0]; $py = [int]$parts[1]; $ownPid = [int]$parts[2]
  try {
    $el = [System.Windows.Automation.AutomationElement]::FromPoint((New-Object System.Windows.Point($px, $py)))
    if ($null -eq $el -or $el.Current.ProcessId -eq $ownPid -or $el.Current.ProcessId -le 0) {
      $hwnd = [DougWinHit]::TopWindowBehind($px, $py, $ownPid)
      if ($hwnd -eq [IntPtr]::Zero) { [Console]::Out.WriteLine('null'); continue }
      $el = [System.Windows.Automation.AutomationElement]::FromHandle($hwnd)
      if ($null -eq $el) { [Console]::Out.WriteLine('null'); continue }
      $child = $walker.GetFirstChild($el)
      for ($visited = 0; $null -ne $child -and $visited -lt 128; $visited++) {
        $bounds = $child.Current.BoundingRectangle
        if (!$bounds.IsEmpty -and $bounds.Contains([double]$px, [double]$py)) {
          $el = $child
          $child = $walker.GetFirstChild($el)
        } else {
          $child = $walker.GetNextSibling($child)
        }
      }
    }
    $text = Read-ElText $el
    for ($d = 0; $d -lt 3 -and -not $text; $d++) {
      $p = $walker.GetParent($el)
      if ($null -eq $p) { break }
      $pr = $p.Current.BoundingRectangle
      if ($pr.IsEmpty -or $pr.Width -gt 1400 -or $pr.Height -gt 700) { break }
      $el = $p
      $text = Read-ElText $el
    }
    $cur = $el.Current
    if ($cur.ProcessId -eq $ownPid -or $cur.ProcessId -le 0) { [Console]::Out.WriteLine('null'); continue }
    $rect = $cur.BoundingRectangle
    if ($rect.IsEmpty -or [double]::IsInfinity($rect.Width) -or $rect.Width -le 0 -or $rect.Height -le 0) {
      [Console]::Out.WriteLine('null'); continue
    }
    $proc = Get-Process -Id $cur.ProcessId -ErrorAction SilentlyContinue
    $appName = if ($proc -and $proc.ProcessName) { $proc.ProcessName } else { 'Windows' }
    $parentEl = $walker.GetParent($el)
    $surrounding = if ($parentEl) { Read-ElText $parentEl } else { $null }
    if ($surrounding -eq $text) { $surrounding = $null }
    $obj = @{
      app = $appName
      windowTitle = if ($proc) { $proc.MainWindowTitle } else { $null }
      role = $cur.ControlType.ProgrammaticName
      label = $cur.Name
      text = if ($text) { $text } else { $cur.Name }
      surroundingText = $surrounding
      rect = @{ x = [int]$rect.X; y = [int]$rect.Y; width = [int]$rect.Width; height = [int]$rect.Height }
    }
    [Console]::Out.WriteLine(($obj | ConvertTo-Json -Compress))
  } catch {
    [Console]::Out.WriteLine('null')
  }
}
`;

let worker: ChildProcess | null = null;
let pendingHit: ((line: string | null) => void) | null = null;

function ensureWorker(windows: boolean): ChildProcess | null {
  if (worker && !worker.killed && worker.exitCode === null) return worker;
  if (worker) disposeScreenHitWorkers();
  try {
    const args = windows
      ? [
          "-NoProfile",
          "-NonInteractive",
          "-EncodedCommand",
          Buffer.from(WINDOWS_WORKER_SCRIPT, "utf16le").toString("base64"),
        ]
      : ["-I", "-c", LINUX_HIT_SCRIPT];
    const child = spawn(windows ? "powershell.exe" : "python3", args, {
      stdio: ["pipe", "pipe", "ignore"],
      windowsHide: true,
    });
    const stop = () => {
      if (worker === child) disposeScreenHitWorkers();
    };
    let buffer = "";
    let bytes = 0;
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      if (worker !== child) return;
      // Even part of an unsolicited line must not reach the next point.
      if (!pendingHit) return stop();
      bytes += Buffer.byteLength(chunk);
      if (bytes > 512 * 1024) return stop();
      buffer += chunk;
      const nl = buffer.indexOf("\n");
      if (nl < 0) return;
      if (nl !== buffer.length - 1) return stop();
      const resolve = pendingHit;
      pendingHit = null;
      const line = buffer.trim();
      buffer = "";
      bytes = 0;
      resolve(line);
    });
    child.once("exit", stop);
    child.once("error", stop);
    child.stdin.on("error", stop);
    child.stdout.on("error", stop);
    worker = child;
    return child;
  } catch {
    return null;
  }
}

export function prepareScreenHitWorker(): void {
  if (isWindows()) ensureWorker(true);
}

/** Stop the platform helper and settle any outstanding request before starting another. */
export function disposeScreenHitWorkers(): void {
  if (worker) {
    try {
      // The helper has no state to save. A suspended process cannot service a graceful shutdown.
      worker.kill("SIGKILL");
    } catch {
      // Ignore cleanup errors.
    }
    worker = null;
  }
  const pending = pendingHit;
  pendingHit = null;
  pending?.(null);
}

async function hitFromWorker(x: number, y: number, ownPid: number, scale?: number): Promise<ScreenHitTarget | null> {
  const windows = scale !== undefined;
  const child = ensureWorker(windows);
  if (!child?.stdin || pendingHit) return null;
  const input = child.stdin;
  const s = scale && scale > 0 && Number.isFinite(scale) ? scale : 1;
  const line = await new Promise<string | null>((resolve) => {
    // A cold PowerShell can still be loading after the first hover has timed out.
    const timer = setTimeout(() => {
      if (!windows) disposeScreenHitWorkers();
      resolve(null);
    }, 350);
    const stalled = windows ? setTimeout(disposeScreenHitWorkers, 5000) : undefined;
    pendingHit = (value) => {
      clearTimeout(timer);
      clearTimeout(stalled);
      resolve(value);
    };
    input.write(`${Math.round(x * s)} ${Math.round(y * s)} ${ownPid}\n`);
  });
  if (!line || line === "null") return null;
  try {
    const hit = JSON.parse(line) as ScreenHitTarget;
    if (!hit.app || !hit.rect) return null;
    return windows ? { ...hit, rect: physicalRectToDip(hit.rect, s) } : hit;
  } catch {
    return null;
  }
}

const requireModule = createRequire(import.meta.url);

const virtualKeys: Record<HoldControl["key"], number> = {
  RightAlt: 0xa5,
  Mouse4: 5,
  Mouse5: 6,
  F6: 117,
  F7: 118,
  F8: 119,
  F9: 120,
  F10: 121,
  F11: 122,
  F12: 123,
};
export function windowsHoldDown(read: KeyState, key: HoldControl["key"]) {
  // AltGr also presses Control. A modified function key belongs to the foreground app.
  if (key === "RightAlt" ? !rightAltDown(read) : (read(virtualKeys[key]) & 0x8000) === 0) return false;
  const modifiers = key === "RightAlt" ? [0x11] : [0x10, 0x11, 0x12, 0x5b, 0x5c];
  return !modifiers.some((vk) => (read(vk) & 0x8000) !== 0);
}
type KeyState = (virtualKey: number) => number;
let getKeyState: KeyState | null | undefined;

export function rightAltDown(readKey: KeyState): boolean {
  return (readKey(0xa5) & 0x8000) !== 0;
}

export function windowsTriggerPressed(key: HoldControl["key"]): boolean {
  if (!isWindows()) return false;
  if (getKeyState === undefined) {
    try {
      const koffi = requireModule("koffi") as typeof import("koffi");
      getKeyState = koffi.load("user32.dll").func("short GetAsyncKeyState(int vKey)") as KeyState;
    } catch {
      getKeyState = null;
    }
  }
  return getKeyState !== null && windowsHoldDown(getKeyState, key);
}

/** Upper bound on either thumbnail axis for `desktopCapturer` fallback so 5K/6K multi-monitor setups avoid 100 MB+ RGBA spikes. */
export const MAX_CAPTURE_THUMB_DIM = 2560;

/** Computes bounded display thumbnail dimensions for `desktopCapturer`, preserving aspect ratio. */
export function captureThumbnailSize(
  displayBounds: Pick<ScreenHitRect, "width" | "height">,
  scaleFactor: number,
): { width: number; height: number } {
  const scale = Math.min(2, Math.max(1, Number.isFinite(scaleFactor) && scaleFactor > 0 ? scaleFactor : 1));
  const rawW = Math.max(1, Math.round(displayBounds.width * scale));
  const rawH = Math.max(1, Math.round(displayBounds.height * scale));
  const longest = Math.max(rawW, rawH);
  if (longest <= MAX_CAPTURE_THUMB_DIM) return { width: rawW, height: rawH };
  const ratio = MAX_CAPTURE_THUMB_DIM / longest;
  return {
    width: Math.max(1, Math.round(rawW * ratio)),
    height: Math.max(1, Math.round(rawH * ratio)),
  };
}

let macNativePromise: Promise<typeof import("./mac-native")> | null = null;
function loadMacNative(): Promise<typeof import("./mac-native")> {
  if (!macNativePromise) macNativePromise = import("./mac-native");
  return macNativePromise;
}

/**
 * Cross-platform hold-to-point modifier check:
 * - macOS: Right Option (`kVK_RightOption = 61`) via `CGEventSourceKeyState`.
 * - Windows: the selected trigger via `GetAsyncKeyState`.
 */
export async function isHoldTriggerPressed(key: HoldControl["key"] = "RightAlt"): Promise<boolean> {
  if (isMac()) {
    const mac = await loadMacNative();
    return mac.rightOptionPressed();
  }
  if (isWindows()) return windowsTriggerPressed(key);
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
  scaleFactor = 1,
): Promise<ScreenHitTarget | null> {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  if (isMac()) {
    const mac = await loadMacNative();
    return mac.elementAtPoint(x, y, ownPid);
  }
  if (isWindows()) return hitFromWorker(x, y, ownPid, scaleFactor);
  if (isLinux()) return hitFromWorker(x, y, ownPid);
  return null;
}

function displayMatches(current: Display | undefined, expected: Display): boolean {
  return Boolean(
    current &&
      current.scaleFactor === expected.scaleFactor &&
      current.rotation === expected.rotation &&
      current.bounds.x === expected.bounds.x &&
      current.bounds.y === expected.bounds.y &&
      current.bounds.width === expected.bounds.width &&
      current.bounds.height === expected.bounds.height,
  );
}

/** macOS single-rect capture via `/usr/sbin/screencapture -x -o -R`, avoiding full multi-monitor RGBA captures. */
async function captureMacRectNative(rect: ScreenHitRect): Promise<Buffer | null> {
  const dir = await mkdtemp(join(tmpdir(), "dougbot-cap-"));
  const file = join(dir, "crop.png");
  try {
    const region = `${Math.round(rect.x)},${Math.round(rect.y)},${Math.round(rect.width)},${Math.round(rect.height)}`;
    const ok = await new Promise<boolean>((resolve) => {
      execFile("/usr/sbin/screencapture", ["-x", "-o", "-t", "png", "-R", region, file], { timeout: 3000 }, (err) =>
        resolve(!err),
      );
    });
    if (!ok) return null;
    const png = await readFile(file);
    return png.length > 0 ? png : null;
  } catch {
    return null;
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Captures the part of `rect` on the display where the pointer opened.
 * Pre-validates display geometry and crop bounds before capturing, uses native single-rect capture on macOS,
 * and caps `desktopCapturer` thumbnail dimensions to avoid multi-monitor 5K/6K RGBA memory spikes.
 * Returns null if Screen Recording is unavailable or capture fails.
 */
export async function captureRegionPng(rect: ScreenHitRect, display: Display): Promise<Buffer | null> {
  if (rect.width < 2 || rect.height < 2) return null;
  try {
    const { desktopCapturer, screen } = api();
    const thumb = captureThumbnailSize(display.bounds, display.scaleFactor || 1);
    if (!cropBoxFor(rect, display.bounds, thumb)) return null;
    // Verify the display hasn't moved or disappeared BEFORE requesting an expensive screen capture.
    const beforeDisplays = screen.getAllDisplays();
    if (
      !displayMatches(
        beforeDisplays.find((d) => d.id === display.id),
        display,
      )
    )
      return null;

    if (
      isMac() &&
      process.platform === "darwin" &&
      typeof (process.versions as Record<string, string | undefined> | undefined)?.electron === "string"
    ) {
      const clipped = cropBoxFor(rect, display.bounds, {
        width: Math.max(1, Math.round(display.bounds.width)),
        height: Math.max(1, Math.round(display.bounds.height)),
      });
      if (clipped) {
        const nativePng = await captureMacRectNative({
          x: display.bounds.x + clipped.x,
          y: display.bounds.y + clipped.y,
          width: clipped.width,
          height: clipped.height,
        });
        if (nativePng) {
          const afterDisplays = screen.getAllDisplays();
          if (
            displayMatches(
              afterDisplays.find((d) => d.id === display.id),
              display,
            )
          )
            return nativePng;
          return null;
        }
      }
    }

    const sources = await desktopCapturer.getSources({
      types: ["screen"],
      thumbnailSize: thumb,
    });
    const displays = screen.getAllDisplays();
    if (
      !displayMatches(
        displays.find((d) => d.id === display.id),
        display,
      )
    )
      return null;
    const source = sourceForDisplay(sources, display.id, displays.length);
    if (!source) return null;
    const size = source.thumbnail.getSize();
    const crop = cropBoxFor(rect, display.bounds, size);
    if (!crop) return null;
    const png = source.thumbnail.crop(crop).toPNG();
    return png.length > 0 ? png : null;
  } catch {
    return null;
  }
}
