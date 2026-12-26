import { useFocusEffect } from "expo-router";
import { useCallback, useState } from "react";
import { useTranslation } from "react-i18next";
import { Modal, Platform, StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Page } from "@/features/me/parts";
import { pickOne } from "@/features/shared/PickerSheet";
import { Button, GroupedFooter, GroupedHeader, GroupedList, GroupedRow, haptics, Text, useTheme, useToast } from "@/ui";
import { useAppLock } from "./AppLockProvider";
import { biometricIconName, biometricLabelKey, timeoutLabelKey } from "./labels";
import { canUseBiometricOrDeviceAuth, lockoutRemainingSeconds } from "./logic";
import { PinPad } from "./PinPad";
import { LOCK_TIMEOUT_OPTIONS, type LockTimeoutId } from "./types";

type PinFlowKind = "enable_pin" | "setup_pin" | "switch_to_pin" | "change_pin" | "remove_pin" | "disable_lock";

type PinFlowStep = "verify_current" | "enter_new" | "confirm_new";

interface PinFlowState {
  kind: PinFlowKind;
  step: PinFlowStep;
  draft: string;
}

/**
 * Settings screen for local mobile App Lock: enable/disable biometric or PIN lock,
 * set/change/remove the 6-digit app PIN, configure the auto-lock timeout, and toggle
 * recent-apps / app-switcher preview protection.
 */
export function AppLockPage() {
  const { t } = useTranslation();
  const toast = useToast();
  const {
    settings,
    capability,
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
  } = useAppLock();

  const [pinFlow, setPinFlow] = useState<PinFlowState | null>(null);
  const [pinInput, setPinInput] = useState("");
  const [pinError, setPinError] = useState<string | null>(null);
  const [pinBusy, setPinBusy] = useState(false);

  useFocusEffect(
    useCallback(() => {
      void refreshCapability();
    }, [refreshCapability]),
  );

  const hasDeviceAuth = canUseBiometricOrDeviceAuth(capability);
  const biometricName = t(biometricLabelKey(capability.kind, Platform.OS));
  const biometricIcon = biometricIconName(capability.kind);

  const openPinFlow = (kind: PinFlowKind, step: PinFlowStep) => {
    setPinInput("");
    setPinError(null);
    setPinBusy(false);
    setPinFlow({ kind, step, draft: "" });
  };

  const closePinFlow = () => {
    setPinFlow(null);
    setPinInput("");
    setPinError(null);
    setPinBusy(false);
  };

  const handleToggleEnabled = async () => {
    if (!settings.enabled) {
      if (hasDeviceAuth) {
        const res = await enableWithBiometrics();
        if (res.ok) {
          haptics.success();
          toast({ title: t("mobile.appLock.toast.enabled"), icon: "lock" });
        } else if (res.reason === "not_available") {
          openPinFlow("enable_pin", "enter_new");
        } else if (res.reason !== "cancel") {
          toast({ title: t("mobile.appLock.lock.biometricFailed"), icon: "x" });
        }
        return;
      }
      openPinFlow("enable_pin", "enter_new");
      return;
    }

    // Disabling requires confirming ownership via current biometric or PIN first.
    if (settings.biometricEnabled) {
      const res = await promptBiometrics({
        message: t("mobile.appLock.prompt.disable"),
        disableDeviceFallback: settings.hasPin,
      });
      if (res.ok) {
        await disableLock();
        haptics.success();
        toast({ title: t("mobile.appLock.toast.disabled"), icon: "lock" });
        return;
      }
      if (
        settings.hasPin &&
        (res.reason === "fallback" ||
          res.reason === "failed" ||
          res.reason === "lockout" ||
          res.reason === "not_available")
      ) {
        openPinFlow("disable_lock", "verify_current");
        return;
      }
      if (res.reason !== "cancel") {
        toast({ title: t("mobile.appLock.lock.biometricFailed"), icon: "x" });
      }
      return;
    }

    if (settings.hasPin) {
      openPinFlow("disable_lock", "verify_current");
      return;
    }

    await disableLock();
  };

  const handleToggleBiometric = async () => {
    if (!settings.biometricEnabled) {
      const res = await setBiometricEnabled(true);
      if (res.ok) {
        haptics.success();
      } else if (res.reason !== "cancel") {
        toast({ title: t("mobile.appLock.lock.biometricFailed"), icon: "x" });
      }
      return;
    }

    if (settings.hasPin) {
      await setBiometricEnabled(false);
      haptics.selection();
      return;
    }

    // Require setting a PIN before turning off biometrics so the app remains unlockable.
    openPinFlow("switch_to_pin", "enter_new");
  };

  const pickTimeout = () => {
    void pickOne({
      title: t("mobile.appLock.settings.autoLock"),
      value: settings.timeout,
      options: LOCK_TIMEOUT_OPTIONS.map((option) => ({
        key: option,
        label: t(timeoutLabelKey(option)),
      })),
    }).then((key) => {
      if (key) void setTimeoutOption(key as LockTimeoutId);
    });
  };

  const handlePinFlowComplete = async (entered: string) => {
    if (!pinFlow || pinBusy) return;
    setPinBusy(true);
    setPinError(null);
    try {
      if (pinFlow.step === "verify_current") {
        const result = await verifyAppPin(entered);
        setPinInput("");
        if (!result.ok) {
          haptics.error();
          setPinError(
            result.lockedOut && result.lockoutRemainingMs > 0
              ? t("mobile.appLock.pin.lockedOut", { seconds: lockoutRemainingSeconds(result.lockoutRemainingMs) })
              : t("mobile.appLock.pin.wrong"),
          );
          return;
        }
        haptics.success();
        if (pinFlow.kind === "disable_lock") {
          await disableLock();
          closePinFlow();
          toast({ title: t("mobile.appLock.toast.disabled"), icon: "lock" });
          return;
        }
        if (pinFlow.kind === "remove_pin") {
          await removeAppPin();
          closePinFlow();
          toast({ title: t("mobile.appLock.toast.pinRemoved"), icon: "check" });
          return;
        }
        if (pinFlow.kind === "change_pin") {
          setPinFlow({ ...pinFlow, step: "enter_new", draft: "" });
          return;
        }
        return;
      }

      if (pinFlow.step === "enter_new") {
        setPinInput("");
        setPinFlow({ ...pinFlow, step: "confirm_new", draft: entered });
        return;
      }

      if (pinFlow.step === "confirm_new") {
        setPinInput("");
        if (entered !== pinFlow.draft) {
          haptics.error();
          setPinError(t("mobile.appLock.pin.mismatch"));
          setPinFlow({ ...pinFlow, step: "enter_new", draft: "" });
          return;
        }
        if (pinFlow.kind === "enable_pin") {
          await enableWithPin(entered);
          haptics.success();
          closePinFlow();
          toast({ title: t("mobile.appLock.toast.enabled"), icon: "lock" });
          return;
        }
        if (pinFlow.kind === "switch_to_pin") {
          await setAppPin(entered);
          const switched = await setBiometricEnabled(false);
          if (!switched.ok) {
            haptics.error();
            toast({ title: t("mobile.appLock.lock.biometricFailed"), icon: "x" });
            return;
          }
          haptics.success();
          closePinFlow();
          toast({ title: t("mobile.appLock.toast.pinSaved"), icon: "check" });
          return;
        }
        await setAppPin(entered);
        haptics.success();
        closePinFlow();
        toast({ title: t("mobile.appLock.toast.pinSaved"), icon: "check" });
      }
    } finally {
      setPinBusy(false);
    }
  };

  const pinFlowTitle = (() => {
    if (!pinFlow) return "";
    if (pinFlow.step === "verify_current") return t("mobile.appLock.pin.enterCurrent");
    if (pinFlow.step === "confirm_new") return t("mobile.appLock.pin.confirmNew");
    if (pinFlow.kind === "change_pin") return t("mobile.appLock.pin.enterNew");
    return t("mobile.appLock.pin.createTitle");
  })();

  const pinFlowSubtitle = (() => {
    if (!pinFlow) return "";
    if (pinFlow.step === "verify_current") return t("mobile.appLock.pin.enterCurrentSub");
    if (pinFlow.step === "confirm_new") return t("mobile.appLock.pin.confirmNewSub");
    if (pinFlow.kind === "switch_to_pin") return t("mobile.appLock.pin.switchSub");
    return t("mobile.appLock.pin.createSub");
  })();

  return (
    <Page title={t("mobile.appLock.title")}>
      <View style={styles.gap} />
      <GroupedList>
        <GroupedRow
          key="enabled"
          icon="lock"
          tint="violeta"
          label={t("mobile.appLock.settings.enable")}
          toggle={settings.enabled}
          onPress={() => void handleToggleEnabled()}
        />
      </GroupedList>
      <GroupedFooter>{t("mobile.appLock.settings.enableHint")}</GroupedFooter>

      {settings.enabled ? (
        <>
          <GroupedHeader>{t("mobile.appLock.settings.methodSection")}</GroupedHeader>
          <GroupedList>
            {hasDeviceAuth ? (
              <GroupedRow
                key="biometric"
                icon={biometricIcon}
                tint="azul"
                label={biometricName}
                toggle={settings.biometricEnabled}
                onPress={() => void handleToggleBiometric()}
              />
            ) : null}
            <GroupedRow
              key="pin"
              icon="key"
              tint="laranja"
              label={settings.hasPin ? t("mobile.appLock.settings.changePin") : t("mobile.appLock.settings.setPin")}
              chevron
              onPress={() =>
                openPinFlow(
                  settings.hasPin ? "change_pin" : "setup_pin",
                  settings.hasPin ? "verify_current" : "enter_new",
                )
              }
            />
            {settings.hasPin && settings.biometricEnabled ? (
              <GroupedRow
                key="removePin"
                label={t("mobile.appLock.settings.removePin")}
                danger
                onPress={() => openPinFlow("remove_pin", "verify_current")}
              />
            ) : null}
          </GroupedList>
          <GroupedFooter>
            {settings.hasPin
              ? t("mobile.appLock.settings.methodHintWithPin")
              : t("mobile.appLock.settings.methodHintDeviceFallback")}
          </GroupedFooter>

          <GroupedHeader>{t("mobile.appLock.settings.autoLockSection")}</GroupedHeader>
          <GroupedList>
            <GroupedRow
              key="timeout"
              icon="clock"
              tint="turquesa"
              label={t("mobile.appLock.settings.autoLock")}
              value={t(timeoutLabelKey(settings.timeout))}
              menu
              onPress={pickTimeout}
            />
          </GroupedList>
          <GroupedFooter>{t("mobile.appLock.settings.autoLockHint")}</GroupedFooter>
        </>
      ) : null}

      <GroupedHeader>{t("mobile.appLock.settings.privacySection")}</GroupedHeader>
      <GroupedList>
        <GroupedRow
          key="privacyScreen"
          icon="eyeoff"
          tint="ciano"
          label={t("mobile.appLock.settings.privacyScreen")}
          labelLines={2}
          toggle={settings.privacyScreen}
          onPress={() => void setPrivacyScreen(!settings.privacyScreen)}
        />
      </GroupedList>
      <GroupedFooter>{t("mobile.appLock.settings.privacyScreenHint")}</GroupedFooter>

      {settings.enabled ? (
        <>
          <View style={styles.gapBig} />
          <GroupedList>
            <GroupedRow key="lockNow" icon="lock" label={t("mobile.appLock.settings.lockNow")} onPress={lockNow} />
          </GroupedList>
        </>
      ) : null}

      <PinFlowModal
        visible={pinFlow !== null}
        title={pinFlowTitle}
        subtitle={pinFlowSubtitle}
        value={pinInput}
        error={pinError}
        busy={pinBusy}
        onChange={(next) => {
          setPinInput(next);
          if (pinError) setPinError(null);
        }}
        onComplete={(entered) => void handlePinFlowComplete(entered)}
        onCancel={closePinFlow}
      />
    </Page>
  );
}

function PinFlowModal({
  visible,
  title,
  subtitle,
  value,
  error,
  busy,
  onChange,
  onComplete,
  onCancel,
}: {
  visible: boolean;
  title: string;
  subtitle: string;
  value: string;
  error: string | null;
  busy: boolean;
  onChange: (next: string) => void;
  onComplete: (pin: string) => void;
  onCancel: () => void;
}) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  return (
    <Modal
      visible={visible}
      animationType="slide"
      presentationStyle="pageSheet"
      supportedOrientations={["portrait", "landscape"]}
      onRequestClose={onCancel}
    >
      <View
        style={[
          styles.modalRoot,
          {
            backgroundColor: colors.bg,
            paddingTop: Platform.OS === "ios" ? 20 : insets.top + 16,
            paddingBottom: Math.max(insets.bottom, 20) + 12,
          },
        ]}
      >
        <View style={styles.modalTop}>
          <Button variant="ghost" size="sm" label={t("mobile.common.cancel")} onPress={onCancel} />
        </View>
        <View style={styles.modalHeader}>
          <Text variant="title2" style={styles.centered}>
            {title}
          </Text>
          <Text variant="subhead" tone="muted" style={[styles.centered, styles.modalSubtitle]}>
            {subtitle}
          </Text>
        </View>
        <View style={styles.modalBody}>
          <PinPad value={value} onChange={onChange} onComplete={onComplete} disabled={busy} error={error} />
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  gap: { height: 14 },
  gapBig: { height: 24 },
  modalRoot: { flex: 1, paddingHorizontal: 24 },
  modalTop: { alignItems: "flex-start" },
  modalHeader: { alignItems: "center", gap: 8, marginTop: 20, marginBottom: 24 },
  centered: { textAlign: "center" },
  modalSubtitle: { maxWidth: 300 },
  modalBody: { flex: 1, justifyContent: "center", alignItems: "center" },
});
