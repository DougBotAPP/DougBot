/**
 * Pure logic, localized copy, version/certificate/URL guards, and throttling math for standalone in-app Android APK
 * updates (docs/adr/doug-0170-android-apk-in-app-update.md). Zero React Native imports so unit and property tests
 * import it directly.
 */

export interface AndroidApkRelease {
  url: string;
  packageName: string;
  versionCode: number;
  versionName: string;
  sizeBytes: number | null;
  updatedAt: string | null;
}

export interface InstalledAndroidApp {
  packageName: string;
  versionCode: number;
  versionName: string;
}

export type AndroidUpdatePhase =
  | "idle"
  | "checking"
  | "available"
  | "downloading"
  | "needs_permission"
  | "ready"
  | "error";

export interface AndroidUpdateState {
  phase: AndroidUpdatePhase;
  release: AndroidApkRelease | null;
  progressPercent: number;
  bytesWritten: number;
  totalBytes: number;
  downloadedPath: string | null;
  downloadedVersionCode: number | null;
  dismissedBuild: number | null;
  lastCheckedAt: number | null;
  errorCode: string | null;
}

export const AUTO_CHECK_COOLDOWN_MS = 30 * 60_000;

/** Strictly requires an `https:` URL so in-app APK checks and downloads never follow plaintext HTTP. */
export function isHttpsUrl(url: string): boolean {
  try {
    return new URL(url).protocol === "https:";
  } catch {
    return false;
  }
}

/** Validates and normalizes a `/api/android/latest` or native Range-probe response object. */
export function parseAndroidLatest(raw: unknown): AndroidApkRelease | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const url = typeof obj.url === "string" ? obj.url.trim() : "";
  const packageName = typeof obj.packageName === "string" ? obj.packageName.trim() : "";
  const versionCode = obj.versionCode;
  const versionName = typeof obj.versionName === "string" ? obj.versionName.trim() : "";
  const sizeBytes =
    typeof obj.sizeBytes === "number" && Number.isFinite(obj.sizeBytes) && obj.sizeBytes >= 0 ? obj.sizeBytes : null;
  const updatedAt = typeof obj.updatedAt === "string" && obj.updatedAt.trim() ? obj.updatedAt.trim() : null;

  if (!url || !isHttpsUrl(url) || !packageName || !versionName) return null;
  if (typeof versionCode !== "number" || !Number.isSafeInteger(versionCode) || versionCode <= 0) return null;

  return { url, packageName, versionCode, versionName, sizeBytes, updatedAt };
}

/**
 * Only offers an update when the remote APK shares the exact installed package ID, uses HTTPS, and carries a strictly
 * higher Android `versionCode`.
 */
export function isNewerAndroidApk(installed: InstalledAndroidApp | null, remote: AndroidApkRelease | null): boolean {
  if (!installed || !remote) return false;
  if (!Number.isSafeInteger(installed.versionCode) || installed.versionCode <= 0) return false;
  if (!Number.isSafeInteger(remote.versionCode) || remote.versionCode <= 0) return false;
  if (installed.packageName !== remote.packageName) return false;
  if (!isHttpsUrl(remote.url)) return false;
  return remote.versionCode > installed.versionCode;
}

/** Dismissing a build hides that build (and older ones) until a higher build number ships. */
export function isDismissedForBuild(dismissedBuild: number | null, remoteBuild: number): boolean {
  return dismissedBuild !== null && Number.isFinite(dismissedBuild) && dismissedBuild >= remoteBuild;
}

/** Only `invalid_path` means the cached APK vanished or is outside cacheDir and warrants a fresh download. */
export function isMissingCachedApkError(errorCode: string | null | undefined): boolean {
  return errorCode === "invalid_path";
}

/** Verification errors where retrying should refresh remote metadata before downloading again. */
export function shouldRefreshBeforeRetry(errorCode: string | null | undefined): boolean {
  return errorCode === "version_not_newer" || errorCode === "package_mismatch" || errorCode === "invalid_apk";
}

/**
 * Whether the inline Conversas update card should be rendered.
 * Active downloads stay visible; all other actionable phases respect the person's dismissal of that build.
 */
export function isAndroidUpdateVisibleInChats(
  enabled: boolean,
  snapshot: Pick<AndroidUpdateState, "phase" | "release" | "dismissedBuild">,
): boolean {
  if (!enabled || !snapshot.release) return false;
  if (snapshot.phase === "downloading") return true;
  if (isDismissedForBuild(snapshot.dismissedBuild, snapshot.release.versionCode)) return false;
  return (
    snapshot.phase === "available" ||
    snapshot.phase === "needs_permission" ||
    snapshot.phase === "ready" ||
    snapshot.phase === "error"
  );
}

/** Extracts a string `code` from a native module rejection when present. */
export function errorCodeOf(err: unknown): string | null {
  if (!err || typeof err !== "object") return null;
  const code = (err as { code?: unknown }).code;
  return typeof code === "string" && code.trim() ? code.trim() : null;
}

export interface AndroidLatestFetchResult {
  ok: boolean;
  status: number;
  data: unknown;
}

/**
 * Resolves the remote APK metadata from `/api/android/latest`, falling back to `/api/instance.androidApk` + native
 * Range probe on older servers (404/501). Throws on transport/server/malformed-response failures so callers report an
 * error instead of falsely claiming the app is up to date (and wiping any verified cached APK).
 * Returns `null` only when the server explicitly offers no APK (`androidApk` null/absent).
 */
export async function resolveAndroidApkRelease(deps: {
  baseUrl: string;
  fetchJson: (url: string) => Promise<AndroidLatestFetchResult>;
  probeRemoteApk?: ((url: string) => Promise<unknown>) | null;
}): Promise<AndroidApkRelease | null> {
  const base = deps.baseUrl.replace(/\/+$/, "");
  const latest = await deps.fetchJson(`${base}/api/android/latest`);
  if (latest.ok) {
    const parsed = parseAndroidLatest(latest.data);
    if (!parsed) throw new Error("android/latest invalid payload");
    return parsed;
  }

  if (latest.status === 404 || latest.status === 501) {
    const inst = await deps.fetchJson(`${base}/api/instance`);
    if (!inst.ok || !inst.data || typeof inst.data !== "object") {
      throw new Error(`instance HTTP ${inst.status}`);
    }
    const apkUrl = (inst.data as { androidApk?: unknown }).androidApk;
    if (apkUrl === null || apkUrl === undefined || apkUrl === "") return null;
    if (typeof apkUrl !== "string" || !isHttpsUrl(apkUrl)) {
      throw new Error("instance androidApk invalid");
    }
    if (!deps.probeRemoteApk) return null;
    const probed = await deps.probeRemoteApk(apkUrl);
    const parsed = parseAndroidLatest(probed);
    if (!parsed) throw new Error("android apk probe unavailable");
    return parsed;
  }

  throw new Error(`android/latest HTTP ${latest.status}`);
}

/** Auto-checks at most once per cooldown interval unless triggered manually from Sobre. */
export function shouldAutoCheck(
  lastCheckedAt: number | null,
  now: number,
  cooldownMs = AUTO_CHECK_COOLDOWN_MS,
): boolean {
  if (lastCheckedAt === null || !Number.isFinite(lastCheckedAt)) return true;
  if (now < lastCheckedAt) return true;
  return now - lastCheckedAt >= cooldownMs;
}

/** Formats an APK payload size in megabytes for display beside the build number. */
export function formatApkSize(bytes: number | null | undefined, lang?: string): string | null {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes <= 0) return null;
  const mb = bytes / (1024 * 1024);
  const rounded = mb >= 10 ? String(Math.round(mb)) : mb.toFixed(1);
  const formatted = lang?.toLowerCase().startsWith("pt") ? rounded.replace(".", ",") : rounded;
  return `${formatted} MB`;
}

export interface AndroidUpdateCopy {
  title: string;
  subtitle: (versionName: string, versionCode: number, size: string | null) => string;
  update: string;
  later: string;
  downloading: (percent: number) => string;
  cancel: string;
  needsPermission: string;
  allowInstall: string;
  ready: string;
  installNow: string;
  errorDefault: string;
  errorSignature: string;
  errorVersionNotNewer: string;
  errorPackageMismatch: string;
  errorInvalidApk: string;
  errorInstallFailed: string;
  retry: string;
  aboutRowLabel: string;
  aboutCheckLabel: string;
  aboutCheckingLabel: string;
  aboutAvailableSub: (versionName: string, versionCode: number) => string;
  aboutUpToDateToast: string;
  aboutCheckErrorToast: string;
  aboutNoPackageSub: string;
  /** An update over the air, downloaded and waiting for the app to start again (`live-update.ts`). */
  liveReady: string;
  liveRestart: string;
}

const COPY: Record<"pt" | "en", AndroidUpdateCopy> = {
  pt: {
    title: "Nova versão do DougBot",
    subtitle: (versionName, versionCode, size) =>
      size ? `Versão ${versionName} (${versionCode}) · ${size}` : `Versão ${versionName} (${versionCode})`,
    update: "Atualizar",
    later: "Depois",
    downloading: (percent) => (percent >= 0 ? `Baixando atualização… ${percent}%` : "Baixando atualização…"),
    cancel: "Cancelar",
    needsPermission: "Permita instalar apps do DougBot para concluir a atualização.",
    allowInstall: "Permitir instalação",
    ready: "Atualização pronta para instalar",
    installNow: "Instalar agora",
    errorDefault: "Não foi possível baixar a atualização",
    errorSignature: "Este APK foi assinado com outra chave e não pode atualizar por cima.",
    errorVersionNotNewer: "O arquivo disponível não é mais novo que o app instalado.",
    errorPackageMismatch: "O arquivo encontrado não corresponde a este app.",
    errorInvalidApk: "O arquivo baixado está corrompido ou incompleto.",
    errorInstallFailed: "Atualização baixada, mas não foi possível abrir o instalador do Android.",
    retry: "Tentar novamente",
    aboutRowLabel: "Versão do app",
    aboutCheckLabel: "Verificar atualização",
    aboutCheckingLabel: "Verificando atualização…",
    aboutAvailableSub: (versionName, versionCode) => `Versão ${versionName} (${versionCode}) disponível`,
    aboutUpToDateToast: "Você já está na versão mais recente",
    aboutCheckErrorToast: "Não foi possível verificar atualizações agora",
    aboutNoPackageSub: "Instalação direta",
    liveReady: "Atualização pronta",
    liveRestart: "Reiniciar",
  },
  en: {
    title: "New DougBot version",
    subtitle: (versionName, versionCode, size) =>
      size ? `Version ${versionName} (${versionCode}) · ${size}` : `Version ${versionName} (${versionCode})`,
    update: "Update",
    later: "Later",
    downloading: (percent) => (percent >= 0 ? `Downloading update… ${percent}%` : "Downloading update…"),
    cancel: "Cancel",
    needsPermission: "Allow installing apps from DougBot to finish updating.",
    allowInstall: "Allow installs",
    ready: "Update ready to install",
    installNow: "Install now",
    errorDefault: "Could not download the update",
    errorSignature: "This APK was signed with a different key and cannot update in place.",
    errorVersionNotNewer: "The available APK is not newer than the installed app.",
    errorPackageMismatch: "The available APK does not match this app.",
    errorInvalidApk: "The downloaded APK is corrupted or incomplete.",
    errorInstallFailed: "Update downloaded, but Android's installer could not be opened.",
    retry: "Try again",
    aboutRowLabel: "App version",
    aboutCheckLabel: "Check for updates",
    aboutCheckingLabel: "Checking for updates…",
    aboutAvailableSub: (versionName, versionCode) => `Version ${versionName} (${versionCode}) available`,
    aboutUpToDateToast: "You're already on the latest version",
    aboutCheckErrorToast: "Could not check for updates right now",
    aboutNoPackageSub: "Direct APK install",
    liveReady: "Update ready",
    liveRestart: "Restart",
  },
};

export function androidUpdateCopy(lang: string | undefined): AndroidUpdateCopy {
  return lang?.toLowerCase().startsWith("pt") ? COPY.pt : COPY.en;
}

/** Localized user-facing message for an update error code. */
export function androidUpdateErrorMessage(errorCode: string | null | undefined, lang: string | undefined): string {
  const w = androidUpdateCopy(lang);
  switch (errorCode) {
    case "signature_mismatch":
      return w.errorSignature;
    case "version_not_newer":
      return w.errorVersionNotNewer;
    case "package_mismatch":
      return w.errorPackageMismatch;
    case "invalid_apk":
      return w.errorInvalidApk;
    case "install_failed":
    case "invalid_path":
      return w.errorInstallFailed;
    default:
      return w.errorDefault;
  }
}
