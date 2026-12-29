import { requireOptionalNativeModule } from "expo";
import { Platform } from "react-native";

export interface NativeInstalledVersion {
  packageName: string;
  versionCode: number;
  versionName: string;
}

export interface NativeRemoteApk {
  url: string;
  packageName: string;
  versionCode: number;
  versionName: string;
  sizeBytes: number | null;
  updatedAt: string | null;
}

export interface NativeDownloadedApk {
  path: string;
  versionCode: number;
  versionName: string;
}

export interface NativeDownloadProgressEvent {
  bytesWritten: number;
  totalBytes: number;
  percent: number;
}

export interface ApkUpdaterNative {
  getInstalledVersion(): NativeInstalledVersion;
  canInstall(): boolean;
  openInstallPermissionSettings(): boolean;
  cancelDownload(): boolean;
  clearDownloaded(): Promise<boolean> | boolean;
  probeRemoteApk(url: string): Promise<NativeRemoteApk | null>;
  downloadAndVerify(url: string, expectedVersionCode: number): Promise<NativeDownloadedApk>;
  installDownloaded(path: string): "launched" | "needs_permission";
  addListener?(
    eventName: "onDownloadProgress",
    listener: (event: NativeDownloadProgressEvent) => void,
  ): { remove: () => void };
}

/** Local Android-only Expo module for standalone APK updates (null on iOS, web, or pre-module binaries). */
export const apkUpdaterNative: ApkUpdaterNative | null =
  Platform.OS === "android" ? requireOptionalNativeModule<ApkUpdaterNative>("ApkUpdater") : null;
