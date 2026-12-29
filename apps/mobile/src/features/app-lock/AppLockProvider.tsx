import { createContext, type ReactNode, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { AppState, type AppStateStatus, Platform } from "react-native";
import { signOutOf } from "@/features/account";
import { signedInServers } from "@/lib/server";
import { LockScreen } from "./LockScreen";
import { biometricLabelKey } from "./labels";
import { initialLockState, needsNativePrivacyProtection, shouldAllowDeviceFallback, transitionAppState } from "./logic";
import { authenticateWithBiometrics, detectBiometricCapability, setNativePrivacyProtection } from "./native";
import { PrivacyCurtain } from "./PrivacyCurtain";
import { appLockStore, useAppLockSettings } from "./store";
import {
  type AppLifecycleState,
  type AppLockSettings,
  type BiometricAuthResult,
  type BiometricCapability,
  type LockState,
  type LockTimeoutId,
  UNKNOWN_BIOMETRIC_CAPABILITY,
} from "./types";

function normalizeLifecycle(status: AppStateStatus): AppLifecycleState {
  if (status === "active") return "active";
  if (status === "inactive") return "inactive";
  return "background";
}

export interface AppLockContextValue {
  settings: AppLockSettings;
  capability: BiometricCapability;
  locked: boolean;
  privacyCurtain: boolean;
  refreshCapability: () => Promise<BiometricCapability>;
  promptBiometrics: (options?: { message?: string; disableDeviceFallback?: boolean }) => Promise<BiometricAuthResult>;
  enableWithBiometrics: () => Promise<BiometricAuthResult>;
  enableWithPin: (pin: string) => Promise<void>;
  disableLock: () => Promise<void>;
  setBiometricEnabled: (enabled: boolean) => Promise<BiometricAuthResult>;
  setAppPin: (pin: string) => Promise<void>;
  removeAppPin: () => Promise<void>;
  verifyAppPin: (pin: string) => Promise<{ ok: boolean; lockedOut: boolean; lockoutRemainingMs: number }>;
  setTimeoutOption: (timeout: LockTimeoutId) => Promise<void>;
  setPrivacyScreen: (enabled: boolean) => Promise<void>;
  lockNow: () => void;
  unlockWithBiometrics: () => Promise<BiometricAuthResult>;
  unlockWithPin: (pin: string) => Promise<{ ok: boolean; lockedOut: boolean; lockoutRemainingMs: number }>;
  signOutAndReset: () => Promise<void>;
  biometricBusy: boolean;
}

const AppLockContext = createContext<AppLockContextValue | null>(null);

export function useAppLock(): AppLockContextValue {
  const ctx = useContext(AppLockContext);
  if (!ctx) throw new Error("useAppLock must be used inside AppLockProvider");
  return ctx;
}

/**
 * Manages the local device-level App Lock lifecycle: cold-launch locking, background/foreground auto-lock
 * timeouts, biometric authentication prompts, in-app PIN verification and OS app-switcher privacy protection.
 */
export function AppLockProvider({
  signedIn,
  ready,
  children,
}: {
  signedIn: boolean;
  ready: boolean;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const settings = useAppLockSettings();
  const [capability, setCapability] = useState<BiometricCapability>(UNKNOWN_BIOMETRIC_CAPABILITY);
  const [lockState, setLockState] = useState<LockState>(() => initialLockState(settings, signedIn));
  const [biometricBusy, setBiometricBusy] = useState(false);

  const lockStateRef = useRef(lockState);
  lockStateRef.current = lockState;
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const signedInRef = useRef(signedIn);
  signedInRef.current = signedIn;
  const capabilityRef = useRef(capability);
  capabilityRef.current = capability;
  const capabilityLoadedRef = useRef(false);
  const nativePrivacyEngagedRef = useRef(false);
  const authInFlightRef = useRef(false);
  const initialPromptDoneRef = useRef(false);

  const refreshCapability = useCallback(async () => {
    capabilityLoadedRef.current = true;
    const cap = await detectBiometricCapability();
    capabilityRef.current = cap;
    setCapability(cap);
    return cap;
  }, []);

  // Detect biometric capability lazily: only on launch when App Lock is actually enabled (or when settings requests it).
  useEffect(() => {
    if (!settings.enabled && !settings.biometricEnabled) return;
    if (capabilityLoadedRef.current) return;
    void refreshCapability();
  }, [settings.enabled, settings.biometricEnabled, refreshCapability]);

  // Sync lock state when sign-in status changes (signing out clears lock; cold launch signed in engages lock).
  const prevSignedInRef = useRef(signedIn);
  useEffect(() => {
    const wasSignedIn = prevSignedInRef.current;
    prevSignedInRef.current = signedIn;
    if (!signedIn) {
      appLockStore.refresh();
      initialPromptDoneRef.current = false;
      setLockState({ locked: false, backgroundedAt: null, privacyCurtain: false, authenticating: false });
      return;
    }
    if (!wasSignedIn && signedIn) {
      // Newly signed in during this session: don't lock right after sign-in, wait for backgrounding.
      appLockStore.refresh();
    }
  }, [signedIn]);

  // Engage native screen capture / app-switcher privacy protection only when needed; skip no-op disable IPC on launch.
  const nativePrivacy = needsNativePrivacyProtection(settings, lockState.locked, signedIn);
  useEffect(() => {
    if (!nativePrivacy && !nativePrivacyEngagedRef.current) return;
    nativePrivacyEngagedRef.current = nativePrivacy;
    void setNativePrivacyProtection(nativePrivacy);
  }, [nativePrivacy]);

  // Cleanup native protection on unmount only if it was engaged.
  useEffect(() => {
    return () => {
      if (nativePrivacyEngagedRef.current) {
        nativePrivacyEngagedRef.current = false;
        void setNativePrivacyProtection(false);
      }
    };
  }, []);

  const promptBiometrics = useCallback(
    async (options?: { message?: string; disableDeviceFallback?: boolean }): Promise<BiometricAuthResult> => {
      if (authInFlightRef.current) return { ok: false, reason: "cancel" };
      authInFlightRef.current = true;
      setBiometricBusy(true);
      setLockState((prev) => ({ ...prev, authenticating: true }));
      try {
        const current = settingsRef.current;
        const cap = capabilityLoadedRef.current ? capabilityRef.current : await refreshCapability();
        const methodLabel = t(biometricLabelKey(cap.kind, Platform.OS));
        const disableFallback = options?.disableDeviceFallback ?? !shouldAllowDeviceFallback(current);
        const result = await authenticateWithBiometrics({
          promptMessage: options?.message ?? t("mobile.appLock.prompt.unlock", { method: methodLabel }),
          cancelLabel: t("mobile.common.cancel"),
          ...(disableFallback ? { fallbackLabel: "" } : {}),
          disableDeviceFallback: disableFallback,
        });
        return result;
      } finally {
        // Brief microtask settle so iOS's `inactive -> active` event after modal dismissal sees `authenticating`.
        await new Promise((resolve) => setTimeout(resolve, 150));
        authInFlightRef.current = false;
        setBiometricBusy(false);
        setLockState((prev) => ({ ...prev, authenticating: false }));
      }
    },
    [refreshCapability, t],
  );

  const unlockWithBiometrics = useCallback(async (): Promise<BiometricAuthResult> => {
    const result = await promptBiometrics();
    if (result.ok) {
      setLockState((prev) => ({
        ...prev,
        locked: false,
        backgroundedAt: null,
        privacyCurtain: false,
      }));
    }
    return result;
  }, [promptBiometrics]);

  // Auto-trigger biometric prompt once when the app finishes launching in a locked state.
  useEffect(() => {
    if (!ready || !signedIn || !lockState.locked || !settings.biometricEnabled || initialPromptDoneRef.current) return;
    if (AppState.currentState !== "active") return;
    initialPromptDoneRef.current = true;
    void unlockWithBiometrics();
  }, [ready, signedIn, lockState.locked, settings.biometricEnabled, unlockWithBiometrics]);

  // AppState listener: tracks background timestamps, privacy curtain and auto-lock timeout.
  useEffect(() => {
    const sub = AppState.addEventListener("change", (nextStatus) => {
      const nextLifecycle = normalizeLifecycle(nextStatus);
      const { state: nextState, shouldPromptBiometric } = transitionAppState(
        lockStateRef.current,
        nextLifecycle,
        settingsRef.current,
        signedInRef.current,
        Date.now(),
      );
      lockStateRef.current = nextState;
      setLockState(nextState);
      if (nextLifecycle === "active") {
        if (settingsRef.current.enabled || settingsRef.current.biometricEnabled) {
          void refreshCapability();
        }
        if (shouldPromptBiometric && !authInFlightRef.current) {
          void unlockWithBiometrics();
        }
      }
    });
    return () => sub.remove();
  }, [refreshCapability, unlockWithBiometrics]);

  const verifyAppPin = useCallback(async (pin: string) => {
    const outcome = await appLockStore.verifyPin(pin);
    if (!outcome) return { ok: false, lockedOut: false, lockoutRemainingMs: 0 };
    return {
      ok: outcome.ok,
      lockedOut: outcome.lockedOut,
      lockoutRemainingMs: outcome.lockoutRemainingMs,
    };
  }, []);

  const unlockWithPin = useCallback(
    async (pin: string) => {
      const outcome = await verifyAppPin(pin);
      if (outcome.ok) {
        setLockState((prev) => ({
          ...prev,
          locked: false,
          backgroundedAt: null,
          privacyCurtain: false,
        }));
      }
      return outcome;
    },
    [verifyAppPin],
  );

  const enableWithBiometrics = useCallback(async (): Promise<BiometricAuthResult> => {
    const cap = capabilityLoadedRef.current ? capabilityRef.current : await refreshCapability();
    const methodLabel = t(biometricLabelKey(cap.kind, Platform.OS));
    const result = await promptBiometrics({
      message: t("mobile.appLock.prompt.enable", { method: methodLabel }),
      disableDeviceFallback: false,
    });
    if (result.ok) {
      const current = settingsRef.current;
      await appLockStore.saveSettings({
        ...current,
        enabled: true,
        biometricEnabled: true,
        privacyScreen: current.enabled ? current.privacyScreen : true,
      });
    }
    return result;
  }, [promptBiometrics, refreshCapability, t]);

  const enableWithPin = useCallback(async (pin: string) => {
    await appLockStore.setPin(pin);
    const current = settingsRef.current;
    await appLockStore.saveSettings({
      ...current,
      enabled: true,
      hasPin: true,
      privacyScreen: current.enabled ? current.privacyScreen : true,
    });
  }, []);

  const disableLock = useCallback(async () => {
    const current = settingsRef.current;
    await appLockStore.clearPin();
    await appLockStore.saveSettings({
      ...current,
      enabled: false,
      biometricEnabled: false,
      hasPin: false,
    });
    setLockState((prev) => ({ ...prev, locked: false, backgroundedAt: null }));
  }, []);

  const setBiometricEnabled = useCallback(
    async (enabled: boolean): Promise<BiometricAuthResult> => {
      const current = settingsRef.current;
      if (enabled) {
        const cap = capabilityLoadedRef.current ? capabilityRef.current : await refreshCapability();
        const methodLabel = t(biometricLabelKey(cap.kind, Platform.OS));
        const result = await promptBiometrics({
          message: t("mobile.appLock.prompt.enable", { method: methodLabel }),
          disableDeviceFallback: current.hasPin,
        });
        if (!result.ok) return result;
        await appLockStore.saveSettings({ ...current, biometricEnabled: true });
        return result;
      }
      if (!current.hasPin) return { ok: false, reason: "failed" };
      await appLockStore.saveSettings({ ...current, biometricEnabled: false });
      return { ok: true };
    },
    [promptBiometrics, refreshCapability, t],
  );

  const setAppPin = useCallback(async (pin: string) => {
    await appLockStore.setPin(pin);
    const current = settingsRef.current;
    await appLockStore.saveSettings({ ...current, hasPin: true });
  }, []);

  const removeAppPin = useCallback(async () => {
    const current = settingsRef.current;
    if (!current.biometricEnabled) return;
    await appLockStore.clearPin();
    await appLockStore.saveSettings({ ...current, hasPin: false });
  }, []);

  const setTimeoutOption = useCallback(async (timeout: LockTimeoutId) => {
    const current = settingsRef.current;
    await appLockStore.saveSettings({ ...current, timeout });
  }, []);

  const setPrivacyScreen = useCallback(async (privacyScreen: boolean) => {
    const current = settingsRef.current;
    await appLockStore.saveSettings({ ...current, privacyScreen });
  }, []);

  const lockNow = useCallback(() => {
    if (!signedInRef.current || !settingsRef.current.enabled) return;
    setLockState((prev) => ({ ...prev, locked: true, backgroundedAt: null }));
  }, []);

  const signOutAndReset = useCallback(async () => {
    // Sign out of every server/account on this device before clearing app lock so a second account cannot bypass it.
    const servers = signedInServers();
    for (let i = 0; i < servers.length; i++) {
      const target = servers[i];
      if (!target) continue;
      await signOutOf(target, i === servers.length - 1);
    }
    await appLockStore.resetAll();
    setLockState({ locked: false, backgroundedAt: null, privacyCurtain: false, authenticating: false });
  }, []);

  const value = useMemo<AppLockContextValue>(
    () => ({
      settings,
      capability,
      locked: signedIn && lockState.locked,
      privacyCurtain: signedIn && lockState.privacyCurtain,
      refreshCapability,
      promptBiometrics,
      enableWithBiometrics,
      enableWithPin,
      disableLock,
      setBiometricEnabled,
      setAppPin,
      removeAppPin,
      verifyAppPin,
      setTimeoutOption,
      setPrivacyScreen,
      lockNow,
      unlockWithBiometrics,
      unlockWithPin,
      signOutAndReset,
      biometricBusy,
    }),
    [
      settings,
      capability,
      signedIn,
      lockState.locked,
      lockState.privacyCurtain,
      refreshCapability,
      promptBiometrics,
      enableWithBiometrics,
      enableWithPin,
      disableLock,
      setBiometricEnabled,
      setAppPin,
      removeAppPin,
      verifyAppPin,
      setTimeoutOption,
      setPrivacyScreen,
      lockNow,
      unlockWithBiometrics,
      unlockWithPin,
      signOutAndReset,
      biometricBusy,
    ],
  );

  return <AppLockContext.Provider value={value}>{children}</AppLockContext.Provider>;
}

/**
 * Full-screen overlay rendering the privacy curtain (when inactive/backgrounded) or the unlock gate
 * (when locked). Mount inside `AppLockProvider`, right before `LaunchSplash`, so cold launch hands over
 * straight to the lock screen without flashing sensitive content.
 */
export function AppLockOverlay() {
  const {
    settings,
    capability,
    locked,
    privacyCurtain,
    biometricBusy,
    unlockWithBiometrics,
    unlockWithPin,
    signOutAndReset,
  } = useAppLock();

  if (locked) {
    return (
      <LockScreen
        settings={settings}
        capability={capability}
        pinRecord={appLockStore.getPinRecord()}
        biometricBusy={biometricBusy}
        onUnlockBiometric={unlockWithBiometrics}
        onUnlockPin={unlockWithPin}
        onSignOutReset={signOutAndReset}
      />
    );
  }
  if (privacyCurtain) return <PrivacyCurtain />;
  return null;
}
