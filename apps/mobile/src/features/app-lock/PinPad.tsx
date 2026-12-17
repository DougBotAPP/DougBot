import { useTranslation } from "react-i18next";
import { Pressable, StyleSheet, View } from "react-native";
import { haptics, Icon, type IconName, Text, useTheme } from "@/ui";
import { PIN_LENGTH } from "./types";

const DIGIT_ROWS: readonly (readonly string[])[] = [
  ["1", "2", "3"],
  ["4", "5", "6"],
  ["7", "8", "9"],
];

export interface PinPadProps {
  value: string;
  onChange: (next: string) => void;
  onComplete: (pin: string) => void;
  disabled?: boolean;
  error?: string | null;
  /** Optional bottom-left biometric trigger button (shown on the lock screen when biometrics are enabled). */
  biometricAction?: {
    icon: IconName;
    label: string;
    onPress: () => void;
  };
}

/**
 * Tactile 6-digit PIN dot indicator + 3×4 numeric keypad shared by the unlock gate and PIN setup screens.
 * Digits never appear in plaintext on screen (only filled dots) and every press fires selection haptics.
 */
export function PinPad({ value, onChange, onComplete, disabled = false, error = null, biometricAction }: PinPadProps) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const digits = value.slice(0, PIN_LENGTH);

  const appendDigit = (digit: string) => {
    if (disabled || digits.length >= PIN_LENGTH) return;
    haptics.selection();
    const next = `${digits}${digit}`;
    onChange(next);
    if (next.length === PIN_LENGTH) onComplete(next);
  };

  const removeDigit = () => {
    if (disabled || digits.length === 0) return;
    haptics.light();
    onChange(digits.slice(0, -1));
  };

  return (
    <View style={styles.container}>
      <View
        style={styles.dotsRow}
        accessible
        accessibilityRole="text"
        accessibilityLabel={t("mobile.appLock.pin.enteredCount", { entered: digits.length, total: PIN_LENGTH })}
      >
        {Array.from({ length: PIN_LENGTH }, (_, index) => {
          const filled = index < digits.length;
          return (
            <View
              // biome-ignore lint/suspicious/noArrayIndexKey: fixed ordered PIN slots
              key={index}
              style={[
                styles.dot,
                {
                  borderColor: error ? colors.danger : filled ? colors.ink : colors.line2,
                  backgroundColor: filled ? (error ? colors.danger : colors.ink) : "transparent",
                },
              ]}
            />
          );
        })}
      </View>

      <View style={styles.messageSlot}>
        {error ? (
          <Text variant="footnote" tone="danger" style={styles.errorText} accessibilityLiveRegion="polite">
            {error}
          </Text>
        ) : null}
      </View>

      <View style={styles.keypad}>
        {DIGIT_ROWS.map((row) => (
          <View key={row.join("")} style={styles.keyRow}>
            {row.map((digit) => (
              <KeyButton key={digit} disabled={disabled} accessibilityLabel={digit} onPress={() => appendDigit(digit)}>
                <Text variant="title" style={styles.digitLabel}>
                  {digit}
                </Text>
              </KeyButton>
            ))}
          </View>
        ))}

        <View style={styles.keyRow}>
          {biometricAction ? (
            <KeyButton
              ghost
              disabled={disabled}
              accessibilityLabel={biometricAction.label}
              onPress={biometricAction.onPress}
            >
              <Icon name={biometricAction.icon} size={26} color={colors.ink} />
            </KeyButton>
          ) : (
            <View style={styles.keySpacer} />
          )}

          <KeyButton disabled={disabled} accessibilityLabel="0" onPress={() => appendDigit("0")}>
            <Text variant="title" style={styles.digitLabel}>
              0
            </Text>
          </KeyButton>

          <KeyButton
            ghost
            disabled={disabled || digits.length === 0}
            accessibilityLabel={t("mobile.appLock.pin.backspace")}
            onPress={removeDigit}
          >
            <Icon name="back" size={24} color={digits.length === 0 ? colors.faint : colors.ink} />
          </KeyButton>
        </View>
      </View>
    </View>
  );
}

function KeyButton({
  children,
  onPress,
  disabled,
  ghost = false,
  accessibilityLabel,
}: {
  children: React.ReactNode;
  onPress: () => void;
  disabled?: boolean;
  ghost?: boolean;
  accessibilityLabel: string;
}) {
  const { colors } = useTheme();
  return (
    <Pressable
      onPress={onPress}
      disabled={disabled}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      style={({ pressed }) => [
        styles.key,
        !ghost && { backgroundColor: colors.raised, borderColor: colors.line, borderWidth: StyleSheet.hairlineWidth },
        pressed && !disabled && styles.keyPressed,
        disabled && styles.keyDisabled,
      ]}
    >
      {children}
    </Pressable>
  );
}

const KEY_SIZE = 74;

const styles = StyleSheet.create({
  container: { alignItems: "center", width: "100%" },
  dotsRow: { flexDirection: "row", gap: 16, marginBottom: 14 },
  dot: { width: 14, height: 14, borderRadius: 7, borderWidth: 1.5 },
  messageSlot: { minHeight: 22, justifyContent: "center", paddingHorizontal: 24, marginBottom: 18 },
  errorText: { textAlign: "center" },
  keypad: { gap: 14 },
  keyRow: { flexDirection: "row", justifyContent: "center", gap: 22 },
  key: {
    width: KEY_SIZE,
    height: KEY_SIZE,
    borderRadius: KEY_SIZE / 2,
    alignItems: "center",
    justifyContent: "center",
  },
  keySpacer: { width: KEY_SIZE, height: KEY_SIZE },
  keyPressed: { opacity: 0.6 },
  keyDisabled: { opacity: 0.4 },
  digitLabel: { fontVariant: ["tabular-nums"] },
});
