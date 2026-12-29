/**
 * The app updating itself: `electron-updater` against the server's own feed (`/api/desktop/electron-update`, which
 * hands out the release's `latest*.yml` and the files they name). Nothing downloads on its own and nothing installs
 * on quit: Preferences asks, shows the download's progress, and can drop it (nothing is installed until it is whole).
 * On a Mac the system takes the new version first (`stageOnMac`), so a refused one fails with the app whole. Before it
 * installs, the runners and the server here stop gracefully, as when quitting, and the new version opens the app again.
 */
import { createRequire } from "node:module";
import { win32 } from "node:path";
import { api } from "./api";
import { logLine } from "./cover";
import { emitTo } from "./windows";

/**
 * `electron-updater` is CommonJS and names `autoUpdater` through a getter Node's ESM loader can't see: `import()` of it
 * gives `autoUpdater` undefined, and every install failed at once ("Não deu para instalar"). `require` reads the getter.
 */
const requireModule = createRequire(import.meta.url);

/** Where the update feed is; the files `electron-updater` asks for are named after it (`latest-mac.yml`…). */
export const FEED_URL = "https://dougbot.app/api/desktop/electron-update";
/** The check gets this long to answer: a download of any length is fine while it keeps moving. */
const CHECK_WAIT_MS = 30_000;
/** The Mac's own updater gets this long to unpack the new version and check its signature. */
export const STAGE_WAIT_MS = 3 * 60_000;
/** The runners and the server here get this long to stop (they take 25 s at most by themselves). */
const STOP_WAIT_MS = 45_000;
/** Asked to quit and install, the app is gone well before this; still here, the install failed. */
export const LEAVE_WAIT_MS = 60_000;
export const PROGRESS_EVENT = "update://progress";

type UpdaterModule = typeof import("electron-updater");
type NsisAutoUpdater = UpdaterModule["autoUpdater"] & { installDirectory?: string };

/**
 * The folder of the packaged Windows executable currently running, or undefined elsewhere (dev mode, macOS, Linux).
 * Passed to `NsisUpdater.installDirectory` (`/D=<dir>`) so an update replaces the running copy in place even if its
 * folder differs from `HKCU\...\InstallLocation` or the default per-user path.
 */
export function windowsInstallDirectory(
  platform: NodeJS.Platform = process.platform,
  defaultApp: boolean = process.defaultApp === true,
  execPath: string = process.execPath,
): string | undefined {
  if (platform !== "win32" || defaultApp || !execPath) return undefined;
  const dir = win32.dirname(execPath);
  return dir && dir !== execPath ? dir : undefined;
}

interface Cancellable {
  cancel(): void;
}

let stopChildren: () => Promise<void> = async () => {};
let reopenAsWas: () => void = () => {};
let cancelToken: Cancellable | null = null;
let cancelRequested = false;
let configured: UpdaterModule["autoUpdater"] | null = null;

/** The runners and the server here finish their work, as when quitting (the entry says how). */
export function setStopChildrenBeforeUpdate(stop: () => Promise<void>): void {
  stopChildren = stop;
}

/** How the app opens again on the version it has, when the install never took it down (the entry says how). */
export function setReopenAfterFailedUpdate(again: () => void): void {
  reopenAsWas = again;
}

/** Calls `stopChildrenBeforeUpdate` (exported for the entry's own quit and for the tests). */
export const stopChildrenBeforeUpdate = (): Promise<void> => stopChildren();

/** Who else follows a download besides Preferences: the server windows' card (`app-update.ts`). */
export interface UpdateWatcher {
  progress(transferred: number, total: number | null): void;
  /** The download is whole and the app is about to close and open again. */
  reopening(): void;
}

const watchers = new Set<UpdateWatcher>();

/** Follows every install's progress; the returned function stops. */
export function watchUpdate(watcher: UpdateWatcher): () => void {
  watchers.add(watcher);
  return () => watchers.delete(watcher);
}

/** What `stageOnMac` needs of Electron's own `autoUpdater` (Squirrel.Mac). */
export interface NativeUpdater {
  on(name: string, listener: (...args: never[]) => void): unknown;
  removeListener(name: string, listener: (...args: never[]) => void): unknown;
  checkForUpdates(): void;
}

let provided: UpdaterModule | null = null;
let providedNative: NativeUpdater | null = null;

/** For tests: stands in for `electron-updater` (which needs Electron), and for the Mac's own; null puts the real one back. */
export function provideUpdater(
  fake: Pick<UpdaterModule, "autoUpdater" | "CancellationToken"> | null,
  native: NativeUpdater | null = null,
): void {
  provided = fake as UpdaterModule | null;
  providedNative = native;
  configured = null;
}

async function updater(): Promise<{
  autoUpdater: UpdaterModule["autoUpdater"];
  CancellationToken: UpdaterModule["CancellationToken"];
}> {
  const module = provided ?? (requireModule("electron-updater") as UpdaterModule);
  const { autoUpdater } = module;
  if (configured !== autoUpdater) {
    // GitHub's storage, behind the feed, refuses a request for several ranges at once (400, read as 404 here): the
    // differential download asks for one range at a time, or the whole file.
    autoUpdater.setFeedURL({ provider: "generic", url: FEED_URL, useMultipleRangeRequest: false });
    // The whole build, never the differential download: the feed sends a whole build to the public mirror (seconds),
    // while the parts come one request each through the server (222 for the Mac's 0.8.37, more than half the build
    // anyway), and a part refused midway broke the install for good.
    autoUpdater.disableDifferentialDownload = true;
    autoUpdater.autoDownload = false;
    autoUpdater.autoInstallOnAppQuit = false;
    autoUpdater.autoRunAppAfterInstall = true;
    const installDir = windowsInstallDirectory();
    if (installDir) (autoUpdater as NsisAutoUpdater).installDirectory = installDir;
    configured = autoUpdater;
  }
  return { autoUpdater, CancellationToken: module.CancellationToken };
}

/** The Mac's own updater, on a Mac (a test's stand-in anywhere); null elsewhere. */
function nativeUpdater(): NativeUpdater | null {
  if (provided) return providedNative;
  return process.platform === "darwin" ? (api().autoUpdater as unknown as NativeUpdater) : null;
}

/**
 * Hands the downloaded build to the Mac's own updater and waits until it took it: unpacked, its signature checked
 * against the running app's. `quitAndInstall` does the same by itself, but after the runners stopped, and it tells
 * nobody when the Mac refuses the build: the card said "Reopening…" for ever. An app with another signature (a build
 * made on the Mac itself, signed ad hoc) is refused every single time. Taken already, `quitAndInstall` only quits.
 */
export function stageOnMac(native: NativeUpdater, waitMs: number = STAGE_WAIT_MS): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const end = (settle: () => void) => {
      clearTimeout(timer);
      native.removeListener("update-downloaded", taken);
      native.removeListener("update-not-available", nothing);
      native.removeListener("error", refused);
      settle();
    };
    const taken = () => end(resolve);
    const nothing = () => end(() => reject(new Error("the Mac's updater found nothing to install")));
    const refused = (error: unknown) => end(() => reject(error instanceof Error ? error : new Error(String(error))));
    const timer = setTimeout(
      () => end(() => reject(new Error("the Mac's updater took too long to take the new version"))),
      waitMs,
    );
    native.on("update-downloaded", taken);
    native.on("update-not-available", nothing);
    native.on("error", refused);
    native.checkForUpdates();
  });
}

/**
 * Quits and installs. The runners are stopped by now, so an app that is still here after `waitMs`, or that hears the
 * install failed, opens again on the version it has: never a window that says "Reopening…" with nothing behind it.
 */
export function quitForInstall(
  autoUpdater: Pick<UpdaterModule["autoUpdater"], "on" | "quitAndInstall"> &
    Partial<Pick<UpdaterModule["autoUpdater"], "removeListener">>,
  waitMs: number = LEAVE_WAIT_MS,
): void {
  let failed = false;
  const fail = (why: unknown) => {
    if (failed) return;
    failed = true;
    clearTimeout(timer);
    autoUpdater.removeListener?.("error", fail);
    logLine(`update: the install failed, opening again as it was: ${reason(why)}`);
    reopenAsWas();
  };
  const timer = setTimeout(() => fail("the app never quit"), waitMs);
  timer.unref?.();
  autoUpdater.on("error", fail);
  try {
    autoUpdater.quitAndInstall(false, true);
  } catch (error) {
    fail(error);
  }
}

const reason = (error: unknown): string =>
  typeof error === "string" ? error : error instanceof Error ? error.message : String(error);

/** How far the download has come, said once per percent (or per MB without a size): never once per chunk. */
export function progressStep(transferred: number, total: number | null): number {
  return total ? Math.floor((transferred * 100) / Math.max(total, 1)) : Math.floor(transferred / 1_048_576);
}

/**
 * Downloads the newer version, with its progress to Preferences, then installs it, stops the runners and opens the
 * app again. Resolves false when there is nothing newer to install; rejects with "cancelled" when Cancel dropped the
 * check or the download.
 */
export function installUpdate(): Promise<boolean> {
  // One install at a time: Preferences, the window's card and the night's install share the one under way.
  running ??= install().finally(() => {
    running = null;
  });
  return running;
}

let running: Promise<boolean> | null = null;

async function install(): Promise<boolean> {
  cancelRequested = false;
  const { autoUpdater, CancellationToken } = await updater();
  const token = new CancellationToken();
  cancelToken = token;
  let said: number | null = null;
  const onProgress = (progress: { transferred: number; total: number }) => {
    const total = progress.total > 0 ? progress.total : null;
    const step = progressStep(progress.transferred, total);
    if (said === step) return;
    said = step;
    emitTo("prefs", PROGRESS_EVENT, [progress.transferred, total]);
    for (const watcher of watchers) watcher.progress(progress.transferred, total);
  };
  autoUpdater.on("download-progress", onProgress);
  try {
    // The check and the download are one task: Preferences shows Cancel from the click, and the check can take its 30 s.
    let checkTimer: ReturnType<typeof setTimeout> | undefined;
    const found = await Promise.race([
      autoUpdater.checkForUpdates(),
      new Promise<never>((_, reject) => {
        checkTimer = setTimeout(() => reject(new Error("the update check took too long")), CHECK_WAIT_MS);
      }),
    ]).finally(() => {
      clearTimeout(checkTimer);
    });
    if (cancelRequested) throw "cancelled";
    if (!found?.isUpdateAvailable) return false;
    await autoUpdater.downloadUpdate(token);
    if (cancelRequested) throw "cancelled";
    const native = nativeUpdater();
    if (native) await stageOnMac(native);
  } catch (error) {
    if (cancelRequested) throw "cancelled";
    // The window says only that it failed: the cause stays in the app's log, for whoever looks into it.
    console.error("[updater] install failed:", error);
    logLine(`update: failed: ${reason(error)}`);
    throw reason(error);
  } finally {
    autoUpdater.removeListener("download-progress", onProgress);
    cancelToken = null;
  }
  // The new app starts the server here's new version; one started at login stays in the background.
  for (const watcher of watchers) watcher.reopening();
  // A child that never ends must not hold the update: past the wait, the quit takes it along.
  let waited: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    stopChildren().catch((error) => logLine(`update: stopping failed: ${reason(error)}`)),
    new Promise<void>((done) => {
      waited = setTimeout(done, STOP_WAIT_MS);
    }),
  ]);
  clearTimeout(waited);
  quitForInstall(autoUpdater);
  return true;
}

/** Preferences' Cancel while an update downloads. */
export function cancelUpdate(): void {
  cancelRequested = true;
  cancelToken?.cancel();
}
