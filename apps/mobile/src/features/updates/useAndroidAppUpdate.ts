import Constants from "expo-constants";
import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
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
  type InstalledAndroidApp,
  isDismissedForBuild,
  isHttpsUrl,
  isNewerAndroidApk,
  parseAndroidLatest,
  shouldAutoCheck,
} from "./android-update-logic";
import { apkUpdaterNative } from "./apk-updater-native";

const DISMISSED_KEY = "android-update-dismissed";
const LAUNCH_CHECK_DELAY_MS = 2_500;
const REQUEST_TIMEOUT_MS = 5_000;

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

let cachedInstalledApp: InstalledAndroidApp | null = null;
let cachedInstalledNative: typeof apkUpdaterNative | undefined;
let cachedInstalledOs: typeof Platform.OS | undefined;

export function resetInstalledAndroidAppCacheForTest(): void {
  cachedInstalledApp = null;
  cachedInstalledNative = undefined;
  cachedInstalledOs = undefined;
}

/** Installed app identity (`packageName`, `versionCode`, `versionName`) from native PackageManager or Expo config. */
export function getInstalledAndroidApp(): InstalledAndroidApp {
  if (cachedInstalledApp !== null && cachedInstalledNative === apkUpdaterNative && cachedInstalledOs === Platform.OS) {
    return cachedInstalledApp;
  }
  let resolved: InstalledAndroidApp | null = null;
  if (apkUpdaterNative) {
    try {
      const info = apkUpdaterNative.getInstalledVersion();
      if (info?.packageName && info.versionCode > 0) {
        resolved = {
          packageName: info.packageName,
          versionCode: info.versionCode,
          versionName: info.versionName || (Constants.expoConfig?.version ?? "1.0.2"),
        };
      }
    } catch {
      // Fallback to Expo config below if a partial dev binary lacks the native module method.
    }
  }
  if (!resolved) {
    const code = Number(buildNumber() ?? 0);
    resolved = {
      packageName: Constants.expoConfig?.android?.package ?? "app.dougbot",
      versionCode: Number.isSafeInteger(code) && code > 0 ? code : 0,
      versionName: Constants.expoConfig?.version ?? "1.0.2",
    };
  }
  cachedInstalledApp = resolved;
  cachedInstalledNative = apkUpdaterNative;
  cachedInstalledOs = Platform.OS;
  return resolved;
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

async function resolveRemoteApk(): Promise<AndroidApkRelease | null> {
  const base = serverUrl();
  const latest = await fetchJsonWithTimeout(`${base}/api/android/latest`);
  if (latest.ok) return parseAndroidLatest(latest.data);

  // Older servers lacking `/api/android/latest`: read `/api/instance.androidApk` and inspect via native Range probe.
  if (latest.status === 404 || latest.status === 501) {
    const inst = await fetchJsonWithTimeout(`${base}/api/instance`);
    if (!inst.ok || !inst.data || typeof inst.data !== "object") return null;
    const apkUrl = (inst.data as { androidApk?: unknown }).androidApk;
    if (typeof apkUrl !== "string" || !isHttpsUrl(apkUrl) || !apkUpdaterNative) return null;
    const probed = await apkUpdaterNative.probeRemoteApk(apkUrl);
    return parseAndroidLatest(probed);
  }

  throw new Error(`android/latest HTTP ${latest.status}`);
}

/** Checks for a newer standalone APK release. Returns `"available"`, `"up_to_date"`, or `"error"`. */
export async function checkForAndroidUpdate(force = false): Promise<"available" | "up_to_date" | "error"> {
  if (!isAndroidApkUpdaterEnabled()) return "up_to_date";
  ensureDismissedLoaded();
  if (state.phase === "downloading") return "available";
  if (!force && inFlightCheck) return inFlightCheck;

  let task: Promise<"available" | "up_to_date" | "error"> | undefined;
  task = (async (): Promise<"available" | "up_to_date" | "error"> => {
    const installed = getInstalledAndroidApp();
    if (installed.versionCode <= 0) return "up_to_date";

    if (force && state.phase !== "available" && state.phase !== "ready" && state.phase !== "needs_permission") {
      setState({ phase: "checking", errorCode: null });
    }

    try {
      const remote = await resolveRemoteApk();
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
      const nextPhase = state.phase === "checking" ? (state.release ? "available" : "idle") : state.phase;
      setState({ phase: nextPhase, lastCheckedAt: Date.now() });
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
  const release = state.release;
  if (!release || !isAndroidApkUpdaterEnabled()) return;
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
        apkUpdaterNative.openInstallPermissionSettings();
      } else {
        setState({ phase: "ready", errorCode: null });
      }
      return;
    } catch {
      // Cached APK vanished: proceed to download cleanly below.
      setState({ downloadedPath: null, downloadedVersionCode: null });
    }
  }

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

  try {
    const downloaded = await apkUpdaterNative.downloadAndVerify(release.url, release.versionCode);
    setState({
      downloadedPath: downloaded.path,
      downloadedVersionCode: downloaded.versionCode,
      progressPercent: 100,
    });
    const outcome = apkUpdaterNative.installDownloaded(downloaded.path);
    if (outcome === "needs_permission") {
      setState({ phase: "needs_permission", errorCode: null });
      apkUpdaterNative.openInstallPermissionSettings();
    } else {
      setState({ phase: "ready", errorCode: null });
    }
  } catch (err) {
    const code = typeof (err as { code?: unknown })?.code === "string" ? (err as { code: string }).code : null;
    if (code === "cancelled") {
      setState({ phase: "available", progressPercent: 0, bytesWritten: 0, errorCode: null });
      return;
    }
    setState({ phase: "error", errorCode: code ?? "download_failed" });
  } finally {
    sub?.remove();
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
    if (state.phase === "needs_permission" && state.downloadedPath && apkUpdaterNative?.canInstall()) {
      try {
        const result = apkUpdaterNative.installDownloaded(state.downloadedPath);
        if (result === "launched") {
          setState({ phase: "ready", errorCode: null });
        }
      } catch {
        setState({ downloadedPath: null, downloadedVersionCode: null, phase: "available" });
      }
      return;
    }
    if (shouldAutoCheck(state.lastCheckedAt, Date.now())) {
      void checkForAndroidUpdate(false);
    }
  }, [enabled, active]);
}

export function useAndroidAppUpdate() {
  const enabled = isAndroidApkUpdaterEnabled();
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const installed = enabled ? getInstalledAndroidApp() : null;

  const visibleInChats =
    enabled &&
    snapshot.release !== null &&
    (snapshot.phase === "downloading" ||
      snapshot.phase === "needs_permission" ||
      snapshot.phase === "ready" ||
      snapshot.phase === "error" ||
      (snapshot.phase === "available" && !isDismissedForBuild(snapshot.dismissedBuild, snapshot.release.versionCode)));

  const checkNow = useCallback(() => checkForAndroidUpdate(true), []);
  const startUpdate = useCallback(() => {
    void startAndroidAppUpdate();
  }, []);
  const cancelUpdate = useCallback(() => cancelAndroidAppUpdate(), []);
  const dismissUpdate = useCallback(() => dismissAndroidAppUpdate(), []);

  return useMemo(
    () => ({
      enabled,
      snapshot,
      installed,
      visibleInChats,
      checkNow,
      startUpdate,
      cancelUpdate,
      dismissUpdate,
    }),
    [enabled, snapshot, installed, visibleInChats, checkNow, startUpdate, cancelUpdate, dismissUpdate],
  );
}
