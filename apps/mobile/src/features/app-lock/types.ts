/**
 * Types and constants for mobile App Lock (local device-level biometric + PIN lock and app-switcher privacy).
 * Pure data only, shared across logic, storage, native bridges, UI and tests.
 */

export const PIN_LENGTH = 6;

export const LOCK_TIMEOUT_OPTIONS = ["immediate", "1m", "5m", "15m", "1h"] as const;
export type LockTimeoutId = (typeof LOCK_TIMEOUT_OPTIONS)[number];

export const LOCK_TIMEOUT_MS: Record<LockTimeoutId, number> = {
  immediate: 0,
  "1m": 60_000,
  "5m": 300_000,
  "15m": 900_000,
  "1h": 3_600_000,
};

/** The primary biometric / OS authentication modality available on this device. */
export type BiometricKind = "face" | "fingerprint" | "iris" | "biometric" | "device" | "none";

export interface BiometricCapability {
  hasHardware: boolean;
  /** At least one biometric modality (Face ID, Touch ID, fingerprint, iris) is enrolled. */
  enrolled: boolean;
  /** Device screen lock (PIN, pattern, passcode or biometrics) is enrolled at the OS level. */
  deviceCredentialEnrolled: boolean;
  /** Best display label category for this device. */
  kind: BiometricKind;
  /** All detected biometric modalities on the device. */
  types: readonly Exclude<BiometricKind, "biometric" | "device" | "none">[];
}

export const UNKNOWN_BIOMETRIC_CAPABILITY: BiometricCapability = {
  hasHardware: false,
  enrolled: false,
  deviceCredentialEnrolled: false,
  kind: "none",
  types: [],
};

export interface AppLockSettings {
  /** Whether app lock is active on this device. */
  enabled: boolean;
  /** Whether OS biometrics / device credential authentication is enabled. */
  biometricEnabled: boolean;
  /** Whether a custom in-app PIN hash is stored in SecureStore. */
  hasPin: boolean;
  /** Delay after backgrounding before re-locking. */
  timeout: LockTimeoutId;
  /** Hide/blur app contents in the OS app switcher / recent apps and block Android screenshots. */
  privacyScreen: boolean;
}

export const DEFAULT_APP_LOCK_SETTINGS: AppLockSettings = {
  enabled: false,
  biometricEnabled: false,
  hasPin: false,
  timeout: "1m",
  privacyScreen: false,
};

export interface StoredPinRecord {
  v: 1;
  /** 16-byte random salt encoded as lowercase hex. */
  salt: string;
  /** 32-byte PBKDF2-HMAC-SHA256 derived key encoded as lowercase hex. */
  hash: string;
  /** PBKDF2 iteration count used to derive `hash`. */
  iterations: number;
  /** Consecutive failed PIN verification attempts since last success. */
  failedAttempts: number;
  /** Epoch ms until which further PIN attempts are rejected, or null when not locked out. */
  lockoutUntil: number | null;
}

export type AppLifecycleState = "active" | "inactive" | "background";

export interface LockState {
  /** Full-screen unlock gate is covering the app. */
  locked: boolean;
  /** Epoch ms when the app last left the active state while lock was enabled. */
  backgroundedAt: number | null;
  /** Privacy curtain is visible (e.g. while inactive/backgrounded in app switcher). */
  privacyCurtain: boolean;
  /** True while the OS biometric prompt is presented so iOS `inactive` transitions are ignored. */
  authenticating: boolean;
}

export type BiometricAuthFailure = "cancel" | "fallback" | "lockout" | "not_available" | "failed";

export type BiometricAuthResult = { ok: true } | { ok: false; reason: BiometricAuthFailure };

export type UnlockMode = "biometric_and_pin" | "biometric" | "pin" | "none";
