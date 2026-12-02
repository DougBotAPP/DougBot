/**
 * The few macOS calls Electron has no API for, through `koffi` (loaded on first use, and never off a Mac): the
 * notch's size and the island's window (AppKit), a light tap of the trackpad, the permissions the agents need
 * (CoreGraphics' Screen Recording, Accessibility), the system's version, and the short Bonjour browse that raises the
 * Local Network prompt. Anywhere else every function answers what a system with nothing to ask answers (yes, nothing,
 * null). A call that fails is logged to stderr and answers the same, so a missing symbol never takes the app down.
 *
 * ARM64 and x64 differ for one thing here: an Objective-C method that returns a struct larger than 16 bytes
 * (`NSEdgeInsets`, `CGRect`: four doubles each) is `objc_msgSend` on arm64, where it comes back in registers, and
 * `objc_msgSend_stret` on x64, where it comes back through a pointer. koffi follows each platform's own ABI for the
 * prototype it is given, so the one thing chosen by hand is which symbol.
 */
import { createRequire } from "node:module";
import { isMac } from "./paths";
import { sleep } from "./process";

type Koffi = typeof import("koffi");

const requireModule = createRequire(import.meta.url);

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** The first screen with a camera housing, and the notch in it, in points. */
export interface Notch {
  /** The whole screen, in AppKit's coordinates (origin at the bottom left of the main screen). */
  screen: Rect;
  width: number;
  height: number;
}

const log = (what: string, error: unknown) => {
  process.stderr.write(`DougBot: ${what}: ${error instanceof Error ? error.message : String(error)}\n`);
};

interface Runtime {
  koffi: Koffi;
  sel(name: string): unknown;
  cls(name: string): unknown;
  /** `(receiver, selector) → pointer` */
  ptr(receiver: unknown, selector: unknown): unknown;
  ptrOfIndex(receiver: unknown, selector: unknown, index: number): unknown;
  count(receiver: unknown, selector: unknown): number;
  bool(receiver: unknown, selector: unknown): boolean;
  respondsTo(receiver: unknown, selector: unknown): boolean;
  longLong(receiver: unknown, selector: unknown): number;
  edgeInsets(receiver: unknown, selector: unknown): { top: number; left: number; bottom: number; right: number };
  rect(receiver: unknown, selector: unknown): Rect;
  setLevel(window: unknown, level: number): void;
  setBehavior(window: unknown, behavior: number): void;
  setBool(window: unknown, selector: unknown, value: boolean): void;
  setFrame(window: unknown, frame: Rect, display: boolean): void;
  voidSend(receiver: unknown, selector: unknown): void;
  haptic(performer: unknown, selector: unknown): void;
  pointerOf(handle: Buffer): unknown;
}

let runtime: Runtime | null = null;

function objc(): Runtime {
  if (runtime) return runtime;
  const koffi = requireModule("koffi") as Koffi;
  const lib = koffi.load("/usr/lib/libobjc.A.dylib");
  const CGPoint = koffi.struct("CGPoint", { x: "double", y: "double" });
  const CGSize = koffi.struct("CGSize", { width: "double", height: "double" });
  const CGRect = koffi.struct("CGRect", { origin: CGPoint, size: CGSize });
  const NSEdgeInsets = koffi.struct("NSEdgeInsets", {
    top: "double",
    left: "double",
    bottom: "double",
    right: "double",
  });
  // Structs of four doubles come back through a pointer on x64 (`_stret`), in registers on arm64.
  const structSend = process.arch === "x64" ? "objc_msgSend_stret" : "objc_msgSend";
  const send = (ret: string, args: string[]) => lib.func("objc_msgSend", ret, args);
  const sendP = send("void *", ["void *", "void *"]);
  const sendPIndex = send("void *", ["void *", "void *", "unsigned long"]);
  const sendCount = send("unsigned long", ["void *", "void *"]);
  const sendBool = send("bool", ["void *", "void *"]);
  const sendResponds = send("bool", ["void *", "void *", "void *"]);
  const sendLong = send("long", ["void *", "void *"]);
  const sendInsets = lib.func(structSend, NSEdgeInsets, ["void *", "void *"]);
  const sendRect = lib.func(structSend, CGRect, ["void *", "void *"]);
  const sendSetLong = send("void", ["void *", "void *", "long"]);
  const sendSetULong = send("void", ["void *", "void *", "unsigned long"]);
  const sendSetBool = send("void", ["void *", "void *", "bool"]);
  const sendSetFrame = send("void", ["void *", "void *", CGRect as unknown as string, "bool"]);
  const sendVoid = send("void", ["void *", "void *"]);
  const sendHaptic = send("void", ["void *", "void *", "long", "unsigned long"]);
  const selRegister = lib.func("void *sel_registerName(const char *name)");
  const getClass = lib.func("void *objc_getClass(const char *name)");
  const selectors = new Map<string, unknown>();
  const selector = (name: string) => {
    let known = selectors.get(name);
    if (!known) {
      known = selRegister(name);
      selectors.set(name, known);
    }
    return known;
  };
  const rectOf = (r: { origin: { x: number; y: number }; size: { width: number; height: number } }): Rect => ({
    x: r.origin.x,
    y: r.origin.y,
    width: r.size.width,
    height: r.size.height,
  });
  runtime = {
    koffi,
    sel: selector,
    cls: (name) => getClass(name),
    ptr: (receiver, sel) => sendP(receiver, sel),
    ptrOfIndex: (receiver, sel, index) => sendPIndex(receiver, sel, index),
    count: (receiver, sel) => Number(sendCount(receiver, sel)),
    bool: (receiver, sel) => Boolean(sendBool(receiver, sel)),
    respondsTo: (receiver, sel) => Boolean(sendResponds(receiver, selector("respondsToSelector:"), sel)),
    longLong: (receiver, sel) => Number(sendLong(receiver, sel)),
    edgeInsets: (receiver, sel) =>
      sendInsets(receiver, sel) as { top: number; left: number; bottom: number; right: number },
    rect: (receiver, sel) => rectOf(sendRect(receiver, sel) as Parameters<typeof rectOf>[0]),
    setLevel: (window, level) => sendSetLong(window, selector("setLevel:"), level),
    setBehavior: (window, behavior) => sendSetULong(window, selector("setCollectionBehavior:"), behavior),
    setBool: (window, sel, value) => sendSetBool(window, sel, value),
    setFrame: (window, frame, display) =>
      sendSetFrame(
        window,
        selector("setFrame:display:"),
        { origin: { x: frame.x, y: frame.y }, size: { width: frame.width, height: frame.height } },
        display,
      ),
    voidSend: (receiver, sel) => sendVoid(receiver, sel),
    haptic: (performer, sel) => sendHaptic(performer, sel, 0, 1),
    pointerOf: (handle) => koffi.decode(handle, "void *"),
  };
  return runtime;
}

/** The NSWindow behind an Electron window's native handle (`getNativeWindowHandle()` is its NSView). */
function nsWindowOf(handle: Buffer): unknown {
  const o = objc();
  return o.ptr(o.pointerOf(handle), o.sel("window"));
}

/**
 * The first screen with a camera housing: a top safe-area inset (macOS 12+). The notch's width is what's left between
 * the two menu bar areas beside it. Null on a Mac without one, or anywhere else.
 */
export function findNotch(): Notch | null {
  if (!isMac()) return null;
  try {
    const o = objc();
    const screens = o.ptr(o.cls("NSScreen"), o.sel("screens"));
    if (!screens) return null;
    const count = o.count(screens, o.sel("count"));
    for (let i = 0; i < count; i += 1) {
      const screen = o.ptrOfIndex(screens, o.sel("objectAtIndex:"), i);
      if (!screen || !o.respondsTo(screen, o.sel("safeAreaInsets"))) continue;
      const insets = o.edgeInsets(screen, o.sel("safeAreaInsets"));
      if (insets.top <= 0) continue;
      const frame = o.rect(screen, o.sel("frame"));
      const left = o.rect(screen, o.sel("auxiliaryTopLeftArea"));
      const right = o.rect(screen, o.sel("auxiliaryTopRightArea"));
      const width = frame.width - left.width - right.width;
      return { screen: frame, width: width > 60 && width < frame.width / 2 ? width : 200, height: insets.top };
    }
  } catch (error) {
    log("reading the notch", error);
  }
  return null;
}

/** Out of the Dock's list of windows and the Window menu (the popover's and the island's own panels). */
export function excludeFromWindowsMenu(handle: Buffer): void {
  if (!isMac()) return;
  try {
    const o = objc();
    const window = nsWindowOf(handle);
    if (window) o.setBool(window, o.sel("setExcludedFromWindowsMenu:"), true);
  } catch (error) {
    log("keeping a panel out of the window list", error);
  }
}

/**
 * The island's window: above the menu bar (NSMainMenuWindowLevel is 24) so the wings sit on it; on every Space and over
 * full-screen apps; out of ⌘` and Mission Control; no shadow; out of the window list.
 */
export function configureNotchWindow(handle: Buffer): void {
  if (!isMac()) return;
  try {
    const o = objc();
    const window = nsWindowOf(handle);
    if (!window) return;
    o.setLevel(window, 25);
    // canJoinAllSpaces | stationary | ignoresCycle | fullScreenAuxiliary
    o.setBehavior(window, (1 << 0) | (1 << 4) | (1 << 6) | (1 << 8));
    o.setBool(window, o.sel("setHasShadow:"), false);
    o.setBool(window, o.sel("setExcludedFromWindowsMenu:"), true);
  } catch (error) {
    log("configuring the island's window", error);
  }
}

/** Top-centered on the notch, shown without taking focus from the app in front. */
export function placeNotchWindow(handle: Buffer, notch: Notch, width: number, height: number): void {
  if (!isMac()) return;
  try {
    const o = objc();
    const window = nsWindowOf(handle);
    if (!window) return;
    o.setFrame(
      window,
      {
        x: Math.round(notch.screen.x + (notch.screen.width - width) / 2),
        y: notch.screen.y + notch.screen.height - height,
        width,
        height,
      },
      true,
    );
    o.voidSend(window, o.sel("orderFrontRegardless"));
  } catch (error) {
    log("placing the island's window", error);
  }
}

/** A light tap of the trackpad (NSHapticFeedbackPatternGeneric, now); nothing where there's no Force Touch trackpad. */
export function haptic(): void {
  if (!isMac()) return;
  try {
    const o = objc();
    const performer = o.ptr(o.cls("NSHapticFeedbackManager"), o.sel("defaultPerformer"));
    if (performer) o.haptic(performer, o.sel("performFeedbackPattern:performanceTime:"));
  } catch (error) {
    log("the haptic tap", error);
  }
}

// ───────────────────────────── permissions ─────────────────────────────

/**
 * Whether the app may record the screen (`ask`: the system's prompt the first time, which lists the app under Screen
 * Recording; either way it changes only once the app opens again). True anywhere else.
 */
export function screenCaptureAllowed(ask: boolean): boolean {
  if (!isMac()) return true;
  try {
    const koffi = requireModule("koffi") as Koffi;
    const lib = koffi.load("/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics");
    const call = lib.func(ask ? "bool CGRequestScreenCaptureAccess()" : "bool CGPreflightScreenCaptureAccess()");
    return Boolean(call());
  } catch (error) {
    log("the Screen Recording permission", error);
    return false;
  }
}

/** Whether macOS Accessibility is granted to this app (`AXIsProcessTrusted`: native desktop input and UI tree inspection). True anywhere else. */
export function accessibilityTrusted(): boolean {
  if (!isMac()) return true;
  try {
    const koffi = requireModule("koffi") as Koffi;
    const lib = koffi.load("/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices");
    return Boolean(lib.func("bool AXIsProcessTrusted()")());
  } catch (error) {
    log("the Accessibility permission", error);
    return false;
  }
}

/** macOS's version (`15.1`), which says whether Local Network is a permission there (15 and later). Null elsewhere. */
export function systemVersion(): string | null {
  if (!isMac()) return null;
  try {
    const koffi = requireModule("koffi") as Koffi;
    const lib = koffi.load("/usr/lib/libSystem.B.dylib");
    const sysctl = lib.func(
      "int sysctlbyname(const char *name, _Out_ uint8_t *oldp, _Inout_ size_t *oldlenp, void *newp, size_t newlen)",
    );
    const buffer = Buffer.alloc(32);
    const length = [buffer.length];
    if (sysctl("kern.osproductversion", buffer, length, null, 0) !== 0) return null;
    const text = buffer
      .subarray(0, Number(length[0] ?? 0))
      .toString("utf8")
      .replace(/\0+$/, "");
    return text || null;
  } catch (error) {
    log("reading the system's version", error);
    return null;
  }
}

/**
 * Local Network (macOS 15 and later) has no call that reads it either. A Bonjour browse from the app raises its prompt
 * the first time, and the grant covers adb, the app's grandchild, pairing Android phones over Wi-Fi. The browse stays
 * open two seconds and is let go; nothing processes its results.
 */
export async function browseLocalNetwork(): Promise<void> {
  if (!isMac()) return;
  const koffi = requireModule("koffi") as Koffi;
  const lib = koffi.load("/usr/lib/libSystem.B.dylib");
  const reply = koffi.proto(
    "void DougBotBrowseReply(void *sd, uint32_t flags, uint32_t interfaceIndex, int32_t error, const char *name, const char *type, const char *domain, void *context)",
  );
  const browse = lib.func(
    "int DNSServiceBrowse(_Out_ void **sd, uint32_t flags, uint32_t interfaceIndex, const char *type, const char *domain, DougBotBrowseReply *reply, void *context)",
  );
  const deallocate = lib.func("void DNSServiceRefDeallocate(void *sd)");
  const ignore = koffi.register(() => {}, koffi.pointer(reply));
  const sd: unknown[] = [null];
  try {
    const error = browse(sd, 0, 0, "_adb-tls-connect._tcp", null, ignore, null) as number;
    if (error !== 0) throw new Error(`browse failed (${error})`);
    await sleep(2000);
    deallocate(sd[0]);
  } finally {
    koffi.unregister(ignore);
  }
}
