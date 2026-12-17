import * as LocalAuthentication from "expo-local-authentication";
import * as ScreenCapture from "expo-screen-capture";
import { Platform } from "react-native";
import { buildBiometricCapability } from "./logic";
import {
  type BiometricAuthFailure,
  type BiometricAuthResult,
  type BiometricCapability,
  UNKNOWN_BIOMETRIC_CAPABILITY,
} from "./types";

/**
 * Thin native wrappers over `expo-local-authentication` and `expo-screen-capture`.
 * Every call degrades gracefully on web or unsupported environments and never throws.
 */

const PRIVACY_CAPTURE_KEY = "dougbot-app-lock-privacy";
const IOS_SWITCHER_BLUR_INTENSITY = 0.85;

function platformName(): "ios" | "android" | "web" {
  if (Platform.OS === "ios") return "ios";
  if (Platform.OS === "android") return "android";
  return "web";
}

export async function detectBiometricCapability(): Promise<BiometricCapability> {
  const platform = platformName();
  if (platform === "web") return UNKNOWN_BIOMETRIC_CAPABILITY;
  try {
    const [hasHardware, enrolled, supportedTypes, enrolledLevel] = await Promise.all([
      LocalAuthentication.hasHardwareAsync(),
      LocalAuthentication.isEnrolledAsync(),
      LocalAuthentication.supportedAuthenticationTypesAsync(),
      LocalAuthentication.getEnrolledLevelAsync(),
    ]);
    return buildBiometricCapability({
      hasHardware,
      enrolled,
      supportedTypes,
      enrolledLevel,
      platform,
    });
  } catch {
    return UNKNOWN_BIOMETRIC_CAPABILITY;
  }
}

export function normalizeAuthError(error: string | undefined): BiometricAuthFailure {
  switch (error) {
    case "user_cancel":
    case "system_cancel":
    case "app_cancel":
      return "cancel";
    case "user_fallback":
      return "fallback";
    case "lockout":
      return "lockout";
    case "not_available":
    case "not_enrolled":
    case "passcode_not_set":
      return "not_available";
    default:
      return "failed";
  }
}

export interface BiometricPromptOptions {
  promptMessage: string;
  cancelLabel: string;
  fallbackLabel?: string;
  disableDeviceFallback: boolean;
}

export async function authenticateWithBiometrics(options: BiometricPromptOptions): Promise<BiometricAuthResult> {
  if (platformName() === "web") return { ok: false, reason: "not_available" };
  try {
    const result = await LocalAuthentication.authenticateAsync({
      promptMessage: options.promptMessage,
      cancelLabel: options.cancelLabel,
      disableDeviceFallback: options.disableDeviceFallback,
      // Empty string hides iOS's "Enter Password" button when custom PIN fallback is handled by our UI.
      ...(options.fallbackLabel !== undefined ? { fallbackLabel: options.fallbackLabel } : {}),
      biometricsSecurityLevel: "weak",
    });
    if (result.success) return { ok: true };
    return { ok: false, reason: normalizeAuthError(result.error) };
  } catch {
    return { ok: false, reason: "failed" };
  }
}

export async function cancelBiometricAuth(): Promise<void> {
  if (platformName() !== "android") return;
  try {
    await LocalAuthentication.cancelAuthenticate();
  } catch {
    // Ignore cancellation errors when no prompt is active.
  }
}

/**
 * Engages or releases native recent-apps / app-switcher privacy protection:
 * - Android: `FLAG_SECURE` via `expo-screen-capture`, hiding the Recents thumbnail and blocking screenshots.
 * - iOS: native blur overlay on app switcher snapshots via `enableAppSwitcherProtectionAsync`.
 */
export async function setNativePrivacyProtection(active: boolean): Promise<void> {
  const platform = platformName();
  if (platform === "web") return;
  try {
    if (platform === "android") {
      if (active) await ScreenCapture.preventScreenCaptureAsync(PRIVACY_CAPTURE_KEY);
      else await ScreenCapture.allowScreenCaptureAsync(PRIVACY_CAPTURE_KEY);
    } else if (platform === "ios") {
      if (active) await ScreenCapture.enableAppSwitcherProtectionAsync(IOS_SWITCHER_BLUR_INTENSITY);
      else await ScreenCapture.disableAppSwitcherProtectionAsync();
    }
  } catch {
    // Unsupported runtime or simulator: the React Native privacy curtain still covers the UI.
  }
}
