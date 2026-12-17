import type { IconName } from "@/ui";
import type { BiometricKind, LockTimeoutId } from "./types";

/** i18n key for the device's available biometric or OS passcode modality. */
export function biometricLabelKey(kind: BiometricKind, platform: string): string {
  switch (kind) {
    case "face":
      return platform === "ios" ? "mobile.appLock.biometric.faceId" : "mobile.appLock.biometric.face";
    case "fingerprint":
      return platform === "ios" ? "mobile.appLock.biometric.touchId" : "mobile.appLock.biometric.fingerprint";
    case "device":
      return "mobile.appLock.biometric.devicePasscode";
    default:
      return "mobile.appLock.biometric.biometrics";
  }
}

export function biometricIconName(kind: BiometricKind): IconName {
  switch (kind) {
    case "face":
      return "faceId";
    case "fingerprint":
    case "biometric":
      return "fingerprint";
    case "iris":
      return "eye";
    default:
      return "lock";
  }
}

export function timeoutLabelKey(timeout: LockTimeoutId): string {
  switch (timeout) {
    case "immediate":
      return "mobile.appLock.timeout.immediate";
    case "1m":
      return "mobile.appLock.timeout.1m";
    case "5m":
      return "mobile.appLock.timeout.5m";
    case "15m":
      return "mobile.appLock.timeout.15m";
    case "1h":
      return "mobile.appLock.timeout.1h";
  }
}
