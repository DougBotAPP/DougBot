import Constants from "expo-constants";
import { useCallback, useEffect, useSyncExternalStore } from "react";
import { Platform } from "react-native";
import { buildNumber } from "@/lib/error-reports";
import { openLink } from "@/lib/open-link";
import { serverUrl } from "@/lib/server";
import { readValueSync, writeValueSync } from "@/lib/storage";
import { canSelfUpdateApkHere } from "@/lib/store";
import { useAppActive } from "@/lib/useAppActive";
import {
  type AndroidApkRelease,
  type AndroidUpdateState,
  errorCodeOf,
  type InstalledAndroidApp,
  isAndroidUpdateVisibleInChats,
  isMissingCachedApkError,
  isNewerAndroidApk,
  resolveAndroidApkRelease,
  shouldAutoCheck,
  shouldRefreshBeforeRetry,
} from "./android-update-logic";
import { apkUpdaterNative } from "./apk-updater-native";

const DISMISSED_KEY = "android-update-dismissed";
const LAUNCH_CHECK_DELAY_MS = 2_500;
const REQUEST_TIMEOUT_MS = 10_000;

let state: AndroidUpdateState = {
  phase: "idle",
  release: null,
  progressPercent: 0,
  bytesWritten: 0,
  totalBytes: 0,
  downloadedPath: null,
  downloadedVersionCode: null,
  dismissedBuild: null,
  lastCheckedAt: null,
  errorCode: null,
};

let dismissedLoaded = false;
let inFlightCheck: Promise<"available" | "up_to_date" | "error"> | null = null;
let inFlightDownload = false;
let checkSeq = 0;
let checkedServer: string | null = null;
const listeners = new Set<() => void>();

function emit() {
  for (const listener of listeners) listener();
}

function setState(patch: Partial<AndroidUpdateState>) {
  state = { ...state, ...patch };
  emit();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot(): AndroidUpdateState {
  return state;
}

function ensureDismissedLoaded(): number | null {
  if (dismissedLoaded) return state.dismissedBuild;
  dismissedLoaded = true;
  const raw = readValueSync(DISMISSED_KEY);
  const parsed = raw ? Number(raw) : Number.NaN;
  const dismissedBuild = Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
  if (dismissedBuild !== state.dismissedBuild) {
    state = { ...state, dismissedBuild };
  }
  return dismissedBuild;
}

/** True only in opt-in standalone Android APK builds outside Google Play and iOS. */
export function isAndroidApkUpdaterEnabled(): boolean {
  return (
    Platform.OS === "android" &&
    canSelfUpdateApkHere() &&
    (Constants.expoConfig?.extra as { apkUpdater?: unknown } | undefined)?.apkUpdater === true
  );
}

/** Installed app identity (`packageName`, `versionCode`, `versionName`) from native PackageManager or Expo config. */
export function getInstalledAndroidApp(): InstalledAndroidApp {
  if (apkUpdaterNative) {
    try {
      const info = apkUpdaterNative.getInstalledVersion();
      if (info?.packageName && info.versionCode > 0) {
        return {
          packageName: info.packageName,
          versionCode: info.versionCode,
          versionName: info.versionName || (Constants.expoConfig?.version ?? "1.0.2"),
        };
      }
    } catch {
      // Fallback to Expo config below if a partial dev binary lacks the native module method.
    }
  }
  const code = Number(buildNumber() ?? 0);
  return {
    packageName: Constants.expoConfig?.android?.package ?? "app.dougbot",
    versionCode: Number.isSafeInteger(code) && code > 0 ? code : 0,
    versionName: Constants.expoConfig?.version ?? "1.0.2",
  };
}

async function fetchJsonWithTimeout(url: string): Promise<{ ok: boolean; status: number; data: unknown }> {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(url, { method: "GET", signal: abort.signal });
    const data = res.ok ? await res.json().catch(() => null) : null;
    return { ok: res.ok, status: res.status, data };
  } finally {
    clearTimeout(timer);
  }
}

async function resolveRemoteApk(base: string): Promise<AndroidApkRelease | null> {
  const native = apkUpdaterNative;
  return resolveAndroidApkRelease({
    baseUrl: base,
    fetchJson: fetchJsonWithTimeout,
    probeRemoteApk: native ? (url) => native.probeRemoteApk(url) : null,
  });
}

function openInstallSettingsSafely(): void {
  try {
    apkUpdaterNative?.openInstallPermissionSettings();
  } catch {
    // Device lacks the per-app unknown-sources screen; keep needs_permission so returning after manual grant resumes.
  }
}

/** Checks for a newer standalone APK release. Returns `"available"`, `"up_to_date"`, or `"error"`. */
export async function checkForAndroidUpdate(force = false): Promise<"available" | "up_to_date" | "error"> {
  if (!isAndroidApkUpdaterEnabled()) return "up_to_date";
  ensureDismissedLoaded();
  if (state.phase === "downloading" || inFlightDownload) return "available";
  const base = serverUrl();
  if (checkedServer !== base) {
    // A check already running for another server cannot supply this server’s APK.
    inFlightCheck = null;
    checkedServer = base;
    setState({
      phase: "idle",
      release: null,
      downloadedPath: null,
      downloadedVersionCode: null,
      progressPercent: 0,
      bytesWritten: 0,
      totalBytes: 0,
      lastCheckedAt: null,
      errorCode: null,
    });
  }
  if (!force && inFlightCheck) return inFlightCheck;

  const seq = ++checkSeq;
  const prevPhase = state.phase;
  const prevErrorCode = state.errorCode;

  let task: Promise<"available" | "up_to_date" | "error"> | undefined;
  task = (async (): Promise<"available" | "up_to_date" | "error"> => {
    const installed = getInstalledAndroidApp();
    if (installed.versionCode <= 0) return "up_to_date";

    if (force && state.phase !== "available" && state.phase !== "ready" && state.phase !== "needs_permission") {
      setState({ phase: "checking", errorCode: null });
    }

    try {
      const remote = await resolveRemoteApk(base);
      if (seq !== checkSeq || base !== serverUrl()) return state.release ? "available" : "up_to_date";
      const now = Date.now();
      if (!isNewerAndroidApk(installed, remote)) {
        try {
          apkUpdaterNative?.clearDownloaded();
        } catch {
          // Non-fatal cleanup
        }
        setState({
          phase: "idle",
          release: null,
          downloadedPath: null,
          downloadedVersionCode: null,
          progressPercent: 0,
          bytesWritten: 0,
          totalBytes: 0,
          lastCheckedAt: now,
          errorCode: null,
        });
        return "up_to_date";
      }

      const nextRelease = remote as AndroidApkRelease;
      const keepDownloaded = state.downloadedPath !== null && state.downloadedVersionCode === nextRelease.versionCode;
      const keepPhase =
        keepDownloaded && (state.phase === "ready" || state.phase === "needs_permission") ? state.phase : "available";

      setState({
        phase: keepPhase,
        release: nextRelease,
        downloadedPath: keepDownloaded ? state.downloadedPath : null,
        downloadedVersionCode: keepDownloaded ? state.downloadedVersionCode : null,
        lastCheckedAt: now,
        errorCode: null,
      });
      return "available";
    } catch {
      if (seq !== checkSeq || base !== serverUrl()) return state.release ? "available" : "error";
      const nextPhase = state.phase === "checking" ? prevPhase : state.phase;
      setState({
        phase: nextPhase === "checking" ? (state.release ? "available" : "idle") : nextPhase,
        errorCode: nextPhase === "error" ? prevErrorCode : state.errorCode,
      });
      return "error";
    } finally {
      if (inFlightCheck === task) inFlightCheck = null;
    }
  })();

  inFlightCheck = task;
  return task;
}

/** Downloads (with progress + package/version/signature verification) and hands the APK to PackageInstaller. */
export async function startAndroidAppUpdate(): Promise<void> {
  if (!isAndroidApkUpdaterEnabled()) return;
  if (inFlightDownload || state.phase === "downloading" || state.phase === "checking") return;
  const initialRelease = state.release;
  if (!initialRelease) return;
  if (checkedServer !== serverUrl()) {
    await checkForAndroidUpdate(true);
    return;
  }

  // User explicitly started/retried the update: un-hide the banner for this session so feedback stays visible.
  if (state.dismissedBuild !== null && state.dismissedBuild >= initialRelease.versionCode) {
    setState({ dismissedBuild: null });
  }

  let release = initialRelease;
  if (state.phase === "error" && shouldRefreshBeforeRetry(state.errorCode)) {
    const checkResult = await checkForAndroidUpdate(true);
    if (checkResult !== "available" || !state.release) return;
    release = state.release;
  }

  if (!apkUpdaterNative) {
    openLink(release.url);
    return;
  }

  // Reuse an already verified file for the exact same target build if present.
  if (state.downloadedPath && state.downloadedVersionCode === release.versionCode) {
    try {
      const result = apkUpdaterNative.installDownloaded(state.downloadedPath);
      if (result === "needs_permission") {
        setState({ phase: "needs_permission", errorCode: null });
        openInstallSettingsSafely();
      } else {
        setState({ phase: "ready", errorCode: null });
      }
      return;
    } catch (err) {
      const code = errorCodeOf(err);
      if (!isMissingCachedApkError(code)) {
        setState({ phase: "error", errorCode: code ?? "install_failed" });
        return;
      }
      // Cached APK vanished: proceed to download cleanly below.
      setState({ downloadedPath: null, downloadedVersionCode: null });
    }
  }

  inFlightDownload = true;
  setState({
    phase: "downloading",
    progressPercent: 0,
    bytesWritten: 0,
    totalBytes: release.sizeBytes ?? 0,
    errorCode: null,
  });

  const sub =
    typeof apkUpdaterNative.addListener === "function"
      ? apkUpdaterNative.addListener("onDownloadProgress", (ev) => {
          if (state.phase !== "downloading") return;
          setState({
            bytesWritten: Number.isFinite(ev.bytesWritten) ? ev.bytesWritten : state.bytesWritten,
            totalBytes: Number.isFinite(ev.totalBytes) && ev.totalBytes > 0 ? ev.totalBytes : state.totalBytes,
            progressPercent: Number.isFinite(ev.percent) ? ev.percent : state.progressPercent,
          });
        })
      : null;

  let downloaded: { path: string; versionCode: number; versionName: string };
  try {
    downloaded = await apkUpdaterNative.downloadAndVerify(release.url, release.versionCode);
    setState({
      downloadedPath: downloaded.path,
      downloadedVersionCode: downloaded.versionCode,
      progressPercent: 100,
    });
  } catch (err) {
    const code = errorCodeOf(err);
    if (code === "cancelled") {
      setState({ phase: "available", progressPercent: 0, bytesWritten: 0, errorCode: null });
      return;
    }

    setState({ phase: "error", errorCode: code ?? "download_failed" });
    return;
  } finally {
    inFlightDownload = false;
    sub?.remove();
    if (checkedServer !== serverUrl()) {
      setState({ phase: "idle", release: null, downloadedPath: null, downloadedVersionCode: null });
      void checkForAndroidUpdate(false);
    }
  }

  if (state.release !== release) return;
  try {
    const outcome = apkUpdaterNative.installDownloaded(downloaded.path);
    if (outcome === "needs_permission") {
      setState({ phase: "needs_permission", errorCode: null });
      openInstallSettingsSafely();
    } else {
      setState({ phase: "ready", errorCode: null });
    }
  } catch (err) {
    const code = errorCodeOf(err);
    if (isMissingCachedApkError(code)) {
      setState({ downloadedPath: null, downloadedVersionCode: null, phase: "error", errorCode: "invalid_path" });
      return;
    }
    setState({ phase: "error", errorCode: code ?? "install_failed" });
  }
}

export function cancelAndroidAppUpdate(): void {
  if (state.phase !== "downloading") return;
  try {
    apkUpdaterNative?.cancelDownload();
  } finally {
    setState({ phase: "available", progressPercent: 0, bytesWritten: 0, errorCode: null });
  }
}

export function dismissAndroidAppUpdate(): void {
  const build = state.release?.versionCode;
  if (!build) return;
  dismissedLoaded = true;
  writeValueSync(DISMISSED_KEY, String(build));
  setState({ dismissedBuild: build });
}

/**
 * Mounts the lifecycle watcher once inside Conversas: defers initial auto-check past cold start and resumes pending
 * installation automatically when returning from Android's "Allow from this source" permission screen.
 */
export function useAndroidUpdateWatcher(): void {
  const enabled = isAndroidApkUpdaterEnabled();
  const active = useAppActive();

  useEffect(() => {
    if (!enabled) return;
    const timer = setTimeout(() => {
      if (shouldAutoCheck(state.lastCheckedAt, Date.now())) {
        void checkForAndroidUpdate(false);
      }
    }, LAUNCH_CHECK_DELAY_MS);
    return () => clearTimeout(timer);
  }, [enabled]);

  useEffect(() => {
    if (!enabled || !active) return;
    if (checkedServer !== null && checkedServer !== serverUrl()) {
      void checkForAndroidUpdate(false);
      return;
    }
    if (state.phase === "needs_permission" && state.downloadedPath && apkUpdaterNative?.canInstall()) {
      try {
        const result = apkUpdaterNative.installDownloaded(state.downloadedPath);
        if (result === "launched") {
          setState({ phase: "ready", errorCode: null });
        }
      } catch (err) {
        const code = errorCodeOf(err);
        if (isMissingCachedApkError(code)) {
          setState({ downloadedPath: null, downloadedVersionCode: null, phase: "available", errorCode: null });
        } else {
          setState({ phase: "error", errorCode: code ?? "install_failed" });
        }
      }
      return;
    }
    if (checkedServer !== serverUrl() || shouldAutoCheck(state.lastCheckedAt, Date.now())) {
      void checkForAndroidUpdate(false);
    }
  }, [enabled, active]);
}

export function useAndroidAppUpdate() {
  const enabled = isAndroidApkUpdaterEnabled();
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const installed = enabled ? getInstalledAndroidApp() : null;

  const visibleInChats = isAndroidUpdateVisibleInChats(enabled, snapshot);

  const checkNow = useCallback(() => checkForAndroidUpdate(true), []);
  const startUpdate = useCallback(() => {
    void startAndroidAppUpdate();
  }, []);
  const cancelUpdate = useCallback(() => cancelAndroidAppUpdate(), []);
  const dismissUpdate = useCallback(() => dismissAndroidAppUpdate(), []);

  return {
    enabled,
    snapshot,
    installed,
    visibleInChats,
    checkNow,
    startUpdate,
    cancelUpdate,
    dismissUpdate,
  };
}
