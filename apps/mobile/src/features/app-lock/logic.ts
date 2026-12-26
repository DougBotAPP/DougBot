import {
  type AppLifecycleState,
  type AppLockSettings,
  type BiometricCapability,
  type BiometricKind,
  DEFAULT_APP_LOCK_SETTINGS,
  LOCK_TIMEOUT_MS,
  LOCK_TIMEOUT_OPTIONS,
  type LockState,
  type LockTimeoutId,
  type UnlockMode,
} from "./types";

/**
 * Pure App Lock rules: settings parsing, biometric capability resolution, auto-lock timeout checks,
 * AppState transitions and privacy-screen policy. Zero React Native / Expo imports so every edge case
 * runs deterministically in unit tests.
 */

/** Numeric values matching Expo's `LocalAuthentication.AuthenticationType` enum. */
export const AUTH_TYPE = {
  FINGERPRINT: 1,
  FACIAL_RECOGNITION: 2,
  IRIS: 3,
} as const;

/** Numeric values matching Expo's `LocalAuthentication.SecurityLevel` enum. */
export const SECURITY_LEVEL = {
  NONE: 0,
  SECRET: 1,
  BIOMETRIC_WEAK: 2,
  BIOMETRIC_STRONG: 3,
} as const;

const VALID_TIMEOUTS = new Set<string>(LOCK_TIMEOUT_OPTIONS);

export function isLockTimeout(value: unknown): value is LockTimeoutId {
  return typeof value === "string" && VALID_TIMEOUTS.has(value);
}

/**
 * Parses stored JSON into valid `AppLockSettings`. Never throws; invalid or partial data falls back
 * to safe defaults, and `enabled` is forced false if neither biometrics nor PIN is configured.
 */
export function parseAppLockSettings(raw: string | null): AppLockSettings {
  if (!raw) return DEFAULT_APP_LOCK_SETTINGS;
  try {
    const data = JSON.parse(raw) as Partial<AppLockSettings> | null;
    if (!data || typeof data !== "object") return DEFAULT_APP_LOCK_SETTINGS;
    const biometricEnabled = data.biometricEnabled === true;
    const hasPin = data.hasPin === true;
    const enabled = data.enabled === true && (biometricEnabled || hasPin);
    const timeout: LockTimeoutId = isLockTimeout(data.timeout) ? data.timeout : DEFAULT_APP_LOCK_SETTINGS.timeout;
    const privacyScreen = data.privacyScreen === true;
    return { enabled, biometricEnabled, hasPin, timeout, privacyScreen };
  } catch {
    return DEFAULT_APP_LOCK_SETTINGS;
  }
}

export function serializeAppLockSettings(settings: AppLockSettings): string {
  const normalized: AppLockSettings = {
    enabled: settings.enabled && (settings.biometricEnabled || settings.hasPin),
    biometricEnabled: settings.biometricEnabled,
    hasPin: settings.hasPin,
    timeout: isLockTimeout(settings.timeout) ? settings.timeout : DEFAULT_APP_LOCK_SETTINGS.timeout,
    privacyScreen: settings.privacyScreen,
  };
  return JSON.stringify(normalized);
}

/** Resolves detected OS authentication types & security level into a clear capability object. */
export function buildBiometricCapability(input: {
  hasHardware: boolean;
  enrolled: boolean;
  supportedTypes: readonly number[];
  enrolledLevel: number;
  platform: "ios" | "android" | "web";
}): BiometricCapability {
  const types: Exclude<BiometricKind, "biometric" | "device" | "none">[] = [];
  if (input.supportedTypes.includes(AUTH_TYPE.FACIAL_RECOGNITION)) types.push("face");
  if (input.supportedTypes.includes(AUTH_TYPE.FINGERPRINT)) types.push("fingerprint");
  if (input.supportedTypes.includes(AUTH_TYPE.IRIS)) types.push("iris");

  const deviceCredentialEnrolled = input.enrolledLevel >= SECURITY_LEVEL.SECRET || input.enrolled;
  const enrolled = input.hasHardware && input.enrolled && types.length > 0;

  let kind: BiometricKind = "none";
  if (enrolled) {
    if (input.platform === "ios") {
      // iOS devices expose either Face ID or Touch ID.
      kind = types.includes("face") ? "face" : types.includes("fingerprint") ? "fingerprint" : "biometric";
    } else if (types.length === 1) {
      kind = types[0] ?? "biometric";
    } else {
      // Android devices often support both fingerprint and face unlock simultaneously.
      kind = "biometric";
    }
  } else if (deviceCredentialEnrolled) {
    kind = "device";
  }

  return {
    hasHardware: input.hasHardware,
    enrolled,
    deviceCredentialEnrolled,
    kind,
    types,
  };
}

export function canUseBiometricOrDeviceAuth(cap: BiometricCapability): boolean {
  return cap.enrolled || cap.deviceCredentialEnrolled;
}

export function effectiveUnlockMode(settings: AppLockSettings): UnlockMode {
  if (!settings.enabled) return "none";
  if (settings.biometricEnabled && settings.hasPin) return "biometric_and_pin";
  if (settings.biometricEnabled) return "biometric";
  if (settings.hasPin) return "pin";
  return "none";
}

/**
 * When the user configured a custom in-app PIN alongside biometrics, disable OS passcode fallback so
 * tapping "Use PIN" or hitting biometric failure falls back cleanly to our in-app PIN pad.
 * When no custom PIN is configured, allow OS device passcode fallback so the user is never stranded.
 */
export function shouldAllowDeviceFallback(settings: AppLockSettings): boolean {
  return !settings.hasPin;
}

export function shouldLockOnLaunch(settings: AppLockSettings, signedIn: boolean): boolean {
  return signedIn && effectiveUnlockMode(settings) !== "none";
}

/**
 * Decides whether a `signedIn: false -> true` transition must engage App Lock.
 * Cold launches hydrate the saved session asynchronously, so `signedIn` starts `false` while `ready` is still
 * `false`; locking then prevents bypassing App Lock on relaunch without locking immediately after a fresh sign-in
 * (where `sawSignedOutReady` is `true` because the signed-out UI was already shown).
 */
export function shouldLockOnSignInTransition(input: {
  wasSignedIn: boolean;
  signedIn: boolean;
  sawSignedOutReady: boolean;
  settings: AppLockSettings;
}): boolean {
  return !input.wasSignedIn && input.signedIn && !input.sawSignedOutReady && shouldLockOnLaunch(input.settings, true);
}

/**
 * Monotonically merges a newly received PIN lockout deadline without letting a stale prop (`null` or an earlier
 * timestamp) erase a newer active lockout deadline.
 */
export function resolveNextLockoutUntil(currentUntil: number | null, incomingUntil: number | null): number | null {
  if (incomingUntil === null) return currentUntil;
  if (currentUntil === null || incomingUntil > currentUntil) return incomingUntil;
  return currentUntil;
}

/**
 * Evaluates whether returning to foreground after `backgroundedAt` must engage the lock screen.
 * Clocks moving backward (`now < backgroundedAt`) are treated conservatively: immediate locks still lock,
 * timed intervals require elapsed time `>= timeoutMs`.
 */
export function shouldLockAfterBackground(
  settings: AppLockSettings,
  backgroundedAt: number | null,
  now: number,
): boolean {
  if (effectiveUnlockMode(settings) === "none") return false;
  if (backgroundedAt === null) return false;
  if (settings.timeout === "immediate") return true;
  const elapsed = now - backgroundedAt;
  if (elapsed < 0) return false;
  return elapsed >= LOCK_TIMEOUT_MS[settings.timeout];
}

export function initialLockState(settings: AppLockSettings, signedIn: boolean): LockState {
  return {
    locked: shouldLockOnLaunch(settings, signedIn),
    backgroundedAt: null,
    privacyCurtain: false,
    authenticating: false,
  };
}

export interface TransitionResult {
  state: LockState;
  /** True when returning to active in a locked state where biometric prompt should auto-trigger. */
  shouldPromptBiometric: boolean;
}

/**
 * Pure state machine for React Native `AppState` changes.
 *
 * Key invariant: while `state.authenticating` is true (iOS presents Face ID / Touch ID as a system modal
 * that briefly transitions `AppState` to `inactive` and back to `active`), those transitions do NOT stamp
 * `backgroundedAt`, do NOT engage the privacy curtain, and do NOT re-lock or re-trigger the biometric prompt.
 */
export function transitionAppState(
  state: LockState,
  nextAppState: AppLifecycleState,
  settings: AppLockSettings,
  signedIn: boolean,
  now: number,
): TransitionResult {
  const lockActive = signedIn && effectiveUnlockMode(settings) !== "none";

  if (nextAppState !== "active") {
    if (state.authenticating) {
      return { state, shouldPromptBiometric: false };
    }
    const backgroundedAt = lockActive ? (state.backgroundedAt ?? now) : null;
    const privacyCurtain = signedIn && (settings.privacyScreen || state.locked);
    return {
      state: {
        ...state,
        backgroundedAt,
        privacyCurtain,
      },
      shouldPromptBiometric: false,
    };
  }

  // Returning to `active`.
  if (state.authenticating) {
    return {
      state: { ...state, privacyCurtain: false },
      shouldPromptBiometric: false,
    };
  }

  if (!lockActive) {
    return {
      state: {
        locked: false,
        backgroundedAt: null,
        privacyCurtain: false,
        authenticating: false,
      },
      shouldPromptBiometric: false,
    };
  }

  const becameLocked = !state.locked && shouldLockAfterBackground(settings, state.backgroundedAt, now);
  const locked = state.locked || becameLocked;
  return {
    state: {
      locked,
      backgroundedAt: null,
      privacyCurtain: false,
      authenticating: false,
    },
    shouldPromptBiometric: locked && settings.biometricEnabled,
  };
}

/** Whether OS-level screen-capture / app-switcher protection (FLAG_SECURE on Android, blur on iOS) should be active. */
export function needsNativePrivacyProtection(settings: AppLockSettings, locked: boolean, signedIn: boolean): boolean {
  return signedIn && (settings.privacyScreen || locked);
}

/** Formats remaining lockout time in seconds (rounded up, minimum 1 s). */
export function lockoutRemainingSeconds(remainingMs: number): number {
  return Math.max(1, Math.ceil(remainingMs / 1000));
}
