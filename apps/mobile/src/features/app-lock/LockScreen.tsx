import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Alert, BackHandler, Platform, StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Button, haptics, Icon, LogoMark, Text, useTheme } from "@/ui";
import { biometricIconName, biometricLabelKey } from "./labels";
import { lockoutRemainingSeconds, resolveNextLockoutUntil } from "./logic";
import { PinPad } from "./PinPad";
import type { AppLockSettings, BiometricAuthResult, BiometricCapability, StoredPinRecord } from "./types";

export interface LockScreenProps {
  settings: AppLockSettings;
  capability: BiometricCapability;
  pinRecord: StoredPinRecord | null;
  biometricBusy: boolean;
  onUnlockBiometric: () => Promise<BiometricAuthResult>;
  onUnlockPin: (pin: string) => Promise<{ ok: boolean; lockedOut: boolean; lockoutRemainingMs: number }>;
  onSignOutReset: () => Promise<void>;
}

/**
 * Full-screen unlock gate rendered over the entire signed-in app whenever App Lock is engaged.
 * Supports Face ID / Touch ID / Android biometrics (with OS passcode fallback when no custom PIN is set),
 * standalone or fallback 6-digit in-app PIN, lockout countdown, and sign-out recovery.
 */
export function LockScreen({
  settings,
  capability,
  pinRecord,
  biometricBusy,
  onUnlockBiometric,
  onUnlockPin,
  onSignOutReset,
}: LockScreenProps) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const [pin, setPin] = useState("");
  const [verifyingPin, setVerifyingPin] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [lockoutUntil, setLockoutUntil] = useState<number | null>(() => {
    const until = pinRecord?.lockoutUntil ?? null;
    return until !== null && until > Date.now() ? until : null;
  });
  const [lockoutMs, setLockoutMs] = useState<number>(() => {
    const until = pinRecord?.lockoutUntil ?? null;
    return until !== null ? Math.max(0, until - Date.now()) : 0;
  });

  // Adopt a newer lockout deadline if the parent passes an updated record, without letting a stale prop clear it.
  const incomingLockoutUntil = pinRecord?.lockoutUntil ?? null;
  useEffect(() => {
    if (incomingLockoutUntil === null || incomingLockoutUntil <= Date.now()) return;
    setLockoutUntil((prev) => resolveNextLockoutUntil(prev, incomingLockoutUntil));
  }, [incomingLockoutUntil]);

  // Block Android hardware back button while the lock screen is active.
  useEffect(() => {
    const sub = BackHandler.addEventListener("hardwareBackPress", () => true);
    return () => sub.remove();
  }, []);

  // Tick the lockout countdown once per second against the wall-clock deadline while locked out.
  useEffect(() => {
    if (lockoutUntil === null) return;
    const sync = () => {
      const next = Math.max(0, lockoutUntil - Date.now());
      setLockoutMs(next);
      if (next <= 0) {
        setLockoutUntil(null);
        setError(null);
      }
    };
    sync();
    const timer = setInterval(sync, 1000);
    return () => clearInterval(timer);
  }, [lockoutUntil]);

  const biometricName = t(biometricLabelKey(capability.kind, Platform.OS));
  const biometricIcon = biometricIconName(capability.kind);
  const canBiometric = settings.biometricEnabled;
  const hasPin = settings.hasPin;

  const triggerBiometric = useCallback(async () => {
    if (biometricBusy) return;
    setError(null);
    const result = await onUnlockBiometric();
    if (result.ok) {
      haptics.success();
      return;
    }
    if (result.reason === "lockout") {
      haptics.error();
      setError(t("mobile.appLock.lock.biometricLockout"));
    } else if (result.reason === "not_available") {
      setError(t("mobile.appLock.lock.biometricUnavailable"));
    } else if (result.reason === "failed") {
      haptics.error();
      setError(t("mobile.appLock.lock.biometricFailed"));
    }
  }, [biometricBusy, onUnlockBiometric, t]);

  const handlePinComplete = useCallback(
    async (entered: string) => {
      if (verifyingPin || lockoutMs > 0) return;
      setVerifyingPin(true);
      setError(null);
      try {
        const result = await onUnlockPin(entered);
        if (result.ok) {
          haptics.success();
          setPin("");
          return;
        }
        haptics.error();
        setPin("");
        if (result.lockedOut && result.lockoutRemainingMs > 0) {
          setLockoutUntil(Date.now() + result.lockoutRemainingMs);
          setLockoutMs(result.lockoutRemainingMs);
          setError(t("mobile.appLock.pin.lockedOut", { seconds: lockoutRemainingSeconds(result.lockoutRemainingMs) }));
        } else {
          setError(t("mobile.appLock.pin.wrong"));
        }
      } finally {
        setVerifyingPin(false);
      }
    },
    [verifyingPin, lockoutMs, onUnlockPin, t],
  );

  const confirmSignOut = () => {
    Alert.alert(t("mobile.appLock.lock.signOutTitle"), t("mobile.appLock.lock.signOutText"), [
      { text: t("mobile.common.cancel"), style: "cancel" },
      {
        text: t("mobile.me.signOut"),
        style: "destructive",
        onPress: () => void onSignOutReset(),
      },
    ]);
  };

  const activeError =
    lockoutMs > 0 ? t("mobile.appLock.pin.lockedOut", { seconds: lockoutRemainingSeconds(lockoutMs) }) : error;

  return (
    <View
      style={[
        StyleSheet.absoluteFill,
        styles.root,
        {
          backgroundColor: colors.bg,
          paddingTop: insets.top + 32,
          paddingBottom: Math.max(insets.bottom, 20) + 12,
        },
      ]}
      accessibilityViewIsModal
      importantForAccessibility="yes"
    >
      <View style={styles.header}>
        <View style={[styles.markBox, { backgroundColor: colors.raised, borderColor: colors.line }]}>
          <LogoMark size={48} />
          <View style={[styles.lockBadge, { backgroundColor: colors.ink, borderColor: colors.bg }]}>
            <Icon name="lock" size={12} color={colors.bg} />
          </View>
        </View>
        <Text variant="title2" style={[styles.centered, styles.title]}>
          {t("mobile.appLock.lock.title")}
        </Text>
        <Text variant="subhead" tone="muted" style={[styles.centered, styles.subtitle]}>
          {hasPin
            ? t("mobile.appLock.lock.enterPin")
            : t("mobile.appLock.lock.useBiometric", { method: biometricName })}
        </Text>
      </View>

      <View style={styles.body}>
        {hasPin ? (
          <PinPad
            value={pin}
            onChange={(next) => {
              setPin(next);
              if (error && lockoutMs <= 0) setError(null);
            }}
            onComplete={(entered) => void handlePinComplete(entered)}
            disabled={verifyingPin || lockoutMs > 0}
            error={activeError}
            {...(canBiometric
              ? {
                  biometricAction: {
                    icon: biometricIcon,
                    label: t("mobile.appLock.lock.unlockWith", { method: biometricName }),
                    onPress: () => void triggerBiometric(),
                  },
                }
              : {})}
          />
        ) : (
          <View style={styles.biometricOnly}>
            <View style={[styles.biometricGlyph, { backgroundColor: colors.raised, borderColor: colors.line }]}>
              <Icon name={biometricIcon} size={36} color={colors.ink} />
            </View>
            {activeError ? (
              <Text variant="footnote" tone="danger" style={[styles.centered, styles.biometricError]}>
                {activeError}
              </Text>
            ) : null}
            <Button
              variant="primary"
              wide
              loading={biometricBusy}
              label={t("mobile.appLock.lock.unlockWith", { method: biometricName })}
              onPress={() => void triggerBiometric()}
            />
          </View>
        )}
      </View>

      <View style={styles.footer}>
        <Button variant="ghost" size="sm" label={t("mobile.appLock.lock.forgotAction")} onPress={confirmSignOut} />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { zIndex: 9999, paddingHorizontal: 24, justifyContent: "space-between" },
  header: { alignItems: "center", gap: 8 },
  markBox: {
    width: 78,
    height: 78,
    borderRadius: 22,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
    marginBottom: 8,
  },
  lockBadge: {
    position: "absolute",
    right: -4,
    bottom: -4,
    width: 24,
    height: 24,
    borderRadius: 12,
    borderWidth: 2,
    alignItems: "center",
    justifyContent: "center",
  },
  centered: { textAlign: "center" },
  title: { marginTop: 2 },
  subtitle: { maxWidth: 280 },
  body: { flex: 1, justifyContent: "center", alignItems: "center", width: "100%" },
  biometricOnly: { width: "100%", maxWidth: 320, alignItems: "center", gap: 20 },
  biometricGlyph: {
    width: 76,
    height: 76,
    borderRadius: 38,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
  },
  biometricError: { paddingHorizontal: 12 },
  footer: { alignItems: "center" },
});
