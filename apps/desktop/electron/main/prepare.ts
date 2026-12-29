/**
 * "Prepare this Mac": the macOS permissions agents need here, asked by the app right after pairing so nothing stops
 * them later, and the setup that comes back when macOS quits the app for Screen Recording or Full Disk Access ("Quit &
 * Reopen"). The runners are the app's children, so what the app is granted covers them: the system names the app when
 * a runner's `screencapture` asks. On Windows and Linux there is nothing to ask and every answer is yes.
 */
import { execFile } from "node:child_process";
import { closeSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { openUrl } from "./external";
import { hooks } from "./hooks";
import { APP_ID, appDataDir, homeDir, isMac } from "./paths";
import * as servers from "./servers";

const execFileAsync = promisify(execFile);

let macNativePromise: Promise<typeof import("./mac-native")> | null = null;
let macNativeLoaded: typeof import("./mac-native") | null = null;

function loadMacNative(): Promise<typeof import("./mac-native")> {
  macNativePromise ??= import("./mac-native").then((mod) => {
    macNativeLoaded = mod;
    return mod;
  });
  return macNativePromise;
}

/** The setup kept in the app's data folder while it is on screen: what the page sent, the time and the main window's page. */
const FILE = "setup.json";
/** "Quit & Reopen" opens the app again within seconds; a setup older than this was left, not interrupted. */
export const RESUME_WITHIN_SECS = 30 * 60;
/** A page's setup is a few short fields. */
const MAX_BYTES = 4096;

type Setup = Record<string, unknown>;

/** The app opened again on the setup that was on screen (`setupStateGet` says so once, until the next write). */
let resumed = false;

export interface Resume {
  /** `welcome` (the pairing's Prepare step) or `prefs`. */
  window: "welcome" | "prefs";
  /** The main window's page when the setup was kept. */
  page: string | null;
}

const file = (): string => join(appDataDir(), FILE);

/** Tracks whether `setup.json` exists for the active `appDataDir()` so window closes skip sync FS when absent. */
let setupFilePath: string | null = null;
let hasSetupFile: boolean | null = null;

function setupPath(): string {
  const next = file();
  if (next !== setupFilePath) {
    setupFilePath = next;
    hasSetupFile = null;
  }
  return next;
}

function read(): Setup | null {
  const path = setupPath();
  if (hasSetupFile === false) return null;
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    hasSetupFile = true;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Setup) : null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") hasSetupFile = false;
    return null;
  }
}

function forget(): void {
  const path = setupPath();
  if (hasSetupFile === false) return;
  rmSync(path, { force: true });
  hasSetupFile = false;
}

const nowSecs = (): number => Math.floor(Date.now() / 1000);

/** What to open again for a kept setup, if it is recent enough to be one macOS interrupted. */
export function resumeOf(state: Setup, now: number): Resume | null {
  const at = state.at;
  if (typeof at !== "number" || !Number.isInteger(at) || at < 0 || at > now || now - at > RESUME_WITHIN_SECS)
    return null;
  const window =
    state.step === "prepare" || state.step === "permission" ? "welcome" : state.step === "prefs" ? "prefs" : null;
  if (!window) return null;
  let page: string | null = null;
  if (typeof state.page === "string") {
    try {
      page = new URL(state.page).toString();
    } catch {
      page = null;
    }
  }
  return { window, page };
}

/** At launch: the setup to open again, unless the app started at login (it stays in the background then) or it was left long ago, which is forgotten. */
export function resume(atLogin: boolean): Resume | null {
  const state = read();
  if (!state) return null;
  const found = atLogin ? null : resumeOf(state, nowSecs());
  if (found) resumed = true;
  else forget();
  return found;
}

/** Its window closed by hand: the setup ends with it (quitting never closes windows, so a kept setup survives that). */
export function closed(label: string): void {
  const state = read();
  if (!state) return;
  const kept = resumeOf(state, nowSecs())?.window;
  if (kept === undefined || kept === label) forget();
}

/** The main window's page, when it shows a server of the app's. */
function mainPage(): string | null {
  const page = hooks.mainPageUrl();
  if (!page) return null;
  try {
    return servers.get().servers.includes(new URL(page).origin) ? page : null;
  } catch {
    return null;
  }
}

export function setupStateGet(): Setup | null {
  const state = read();
  if (!state || !resumeOf(state, nowSecs())) return null;
  return { ...state, resumed };
}

/** Keeps the setup on screen (with the time and the main window's page), or, null, forgets it. */
export function setupStateSet(state: unknown): void {
  resumed = false;
  if (state === null || state === undefined) {
    forget();
    return;
  }
  if (typeof state !== "object" || Array.isArray(state)) throw "not a setup";
  const fields: Setup = { ...(state as Setup) };
  delete fields.resumed;
  fields.at = nowSecs();
  const page = mainPage();
  if (page) fields.page = page;
  else delete fields.page;
  const bytes = JSON.stringify(fields);
  if (Buffer.byteLength(bytes) > MAX_BYTES) throw "setup too large";
  const path = setupPath();
  mkdirSync(appDataDir(), { recursive: true });
  writeFileSync(path, bytes);
  hasSetupFile = true;
}

/** Whether the first of `files` that is there opens. */
export function opensFirst(files: readonly string[]): boolean {
  for (const path of files) {
    try {
      closeSync(openSync(path, "r"));
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      return false;
    }
  }
  return false;
}

/** Full Disk Access requires Quit & Reopen on macOS, so cache the probe per `homeDir()`. */
let diskAccessCache: { home: string; allowed: boolean } | null = null;

/**
 * Full Disk Access has no prompt and no call that reads it. The privacy database opens only with it, and a refused
 * open is "operation not permitted", never a prompt: the user's copy, or the system's on an account without one yet.
 */
export function diskAccess(): boolean {
  if (!isMac()) return true;
  const home = homeDir();
  if (diskAccessCache && diskAccessCache.home === home) return diskAccessCache.allowed;
  const tcc = join("Library", "Application Support", "com.apple.TCC", "TCC.db");
  const allowed = opensFirst([join(home, tcc), join("/", tcc)]);
  diskAccessCache = { home, allowed };
  return allowed;
}

export function screenAccess(): boolean | Promise<boolean> {
  if (!isMac()) return true;
  if (macNativeLoaded) return macNativeLoaded.screenCaptureAllowed(false);
  return loadMacNative().then((mod) => mod.screenCaptureAllowed(false));
}

let screenAsked = false;

export interface ScreenAskDeps {
  allowed?: () => boolean | Promise<boolean>;
  asked?: { current: boolean };
  reset?: () => Promise<void> | void;
  prompt?: () => boolean | Promise<boolean>;
  pane?: () => Promise<void> | void;
}

/**
 * Asks macOS for Screen Recording: once per app run, forgets the app's old TCC entry first (`tccutil reset
 * ScreenCapture`) so macOS shows its own prompt cleanly; subsequent asks in the same run open System Settings' pane.
 */
export async function screenAsk(deps: ScreenAskDeps = {}): Promise<boolean> {
  const allowed = deps.allowed ?? (() => screenAccess());
  if (await allowed()) return true;
  const asked = deps.asked ?? {
    get current() {
      return screenAsked;
    },
    set current(v: boolean) {
      screenAsked = v;
    },
  };
  if (asked.current) {
    await deps.pane?.();
    return false;
  }
  asked.current = true;
  await deps.reset?.();
  const prompt = deps.prompt ?? (() => loadMacNative().then((mod) => mod.screenCaptureAllowed(true)));
  return await prompt();
}

export async function screenRequest(): Promise<boolean> {
  if (!isMac()) return true;
  return screenAsk({
    reset: async () => {
      try {
        await execFileAsync("/usr/bin/tccutil", ["reset", "ScreenCapture", APP_ID], { timeout: 5000 });
      } catch {
        // Ignore non-zero exits (e.g. no prior TCC entry) and prompt anyway.
      }
    },
    pane: () => openPrivacy("screen").catch(() => undefined),
  });
}

export function accessibilityAccess(): boolean | Promise<boolean> {
  if (!isMac()) return true;
  if (macNativeLoaded) return macNativeLoaded.accessibilityTrusted();
  return loadMacNative().then((mod) => mod.accessibilityTrusted());
}

export function systemVersion(): string | null {
  if (!isMac()) return null;
  const getSystemVersion = (process as { getSystemVersion?: () => string }).getSystemVersion;
  if (typeof getSystemVersion === "function") {
    try {
      const version = getSystemVersion.call(process).trim();
      if (version) return version;
    } catch {
      // Fall back to mac-native once loaded.
    }
  }
  if (macNativeLoaded) return macNativeLoaded.systemVersion();
  void loadMacNative().catch(() => {});
  return null;
}

/** Off the main thread's way: the browse stays open a moment. */
export async function askLocalNetwork(): Promise<void> {
  if (!isMac()) return;
  await (await loadMacNative()).browseLocalNetwork();
}

/** System Settings › Privacy & Security on one pane. */
export function paneUrl(pane: string): string | null {
  const anchor: Record<string, string> = {
    screen: "Privacy_ScreenCapture",
    disk: "Privacy_AllFiles",
    network: "Privacy_LocalNetwork",
    accessibility: "Privacy_Accessibility",
    automation: "Privacy_Automation",
    app_management: "Privacy_AppManagement",
    camera: "Privacy_Camera",
    microphone: "Privacy_Microphone",
  };
  const name = Object.hasOwn(anchor, pane) ? anchor[pane] : undefined;
  return name ? `x-apple.systempreferences:com.apple.preference.security?${name}` : null;
}

export async function openPrivacy(pane: string): Promise<void> {
  const url = paneUrl(pane);
  if (!url) throw "unknown pane";
  await openUrl(url);
}
