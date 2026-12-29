import { BlurView } from "expo-blur";
import { Platform, StyleSheet, View } from "react-native";
import { LogoMark, useTheme } from "@/ui";
import { androidLiveBlurEnabled } from "@/ui/android/glass-android";
import { useSimpleMode } from "@/ui/simple-mode";

/** Whether the privacy curtain mounts a live `BlurView` on this platform (opaque solid fill on Android when live blur is disabled). */
export function privacyCurtainUsesBlur(simple: boolean, os: string, version: string | number): boolean {
  if (simple) return false;
  if (os === "android") return androidLiveBlurEnabled(os, version);
  return true;
}

/**
 * Full-screen privacy shield shown while the app is inactive or in the OS app switcher
 * when app-switcher protection is enabled (or while locked), hiding conversations and workspace data.
 */
export function PrivacyCurtain() {
  const simple = useSimpleMode();
  const { colors, scheme } = useTheme();
  const useBlur = privacyCurtainUsesBlur(simple, Platform.OS, Platform.Version);
  return (
    <View style={[StyleSheet.absoluteFill, styles.root]} pointerEvents="auto" importantForAccessibility="yes">
      {useBlur ? (
        <BlurView intensity={85} tint={scheme === "dark" ? "dark" : "light"} style={StyleSheet.absoluteFill} />
      ) : (
        <View style={[StyleSheet.absoluteFill, { backgroundColor: colors.bg }]} />
      )}
      <View
        style={[
          StyleSheet.absoluteFill,
          { backgroundColor: scheme === "dark" ? "rgba(10, 12, 16, 0.72)" : "rgba(246, 248, 250, 0.78)" },
        ]}
      />
      <View style={[styles.badge, { backgroundColor: colors.raised, borderColor: colors.line }]}>
        <LogoMark size={52} />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { zIndex: 9998, alignItems: "center", justifyContent: "center" },
  badge: {
    width: 88,
    height: 88,
    borderRadius: 24,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
  },
});
