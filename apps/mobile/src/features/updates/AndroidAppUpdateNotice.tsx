import { memo } from "react";
import { useTranslation } from "react-i18next";
import { StyleSheet, View } from "react-native";
import { Button, LineIcon, Text } from "@/ui";
import { useColors } from "../shared/hooks";
import { useSurface } from "../shared/parts";
import { androidUpdateCopy, formatApkSize } from "./android-update-logic";
import { useAndroidAppUpdate } from "./useAndroidAppUpdate";

/**
 * Inline Conversas notice for standalone Android APK updates (docs/adr/doug-0170-android-apk-in-app-update.md):
 * appears only when an opt-in non-Play build finds a newer signed APK and drives 1-tap download + install right
 * inside the app. Zero idle animations or polling intervals.
 */
function AndroidAppUpdateNoticeInner() {
  const { i18n } = useTranslation();
  const c = useColors();
  const surface = useSurface();
  const { visibleInChats, snapshot, startUpdate, cancelUpdate, dismissUpdate } = useAndroidAppUpdate();

  if (!visibleInChats || !snapshot.release) return null;

  const w = androidUpdateCopy(i18n.language);
  const { phase, release, progressPercent, errorCode } = snapshot;
  const sizeLabel = formatApkSize(release.sizeBytes, i18n.language);

  const iconColor = phase === "error" ? c.badge : phase === "needs_permission" ? c.amber : c.greenText;
  const subtitle =
    phase === "downloading"
      ? w.downloading(progressPercent)
      : phase === "needs_permission"
        ? w.needsPermission
        : phase === "ready"
          ? w.ready
          : phase === "error"
            ? errorCode === "signature_mismatch"
              ? w.errorSignature
              : w.errorDefault
            : w.subtitle(release.versionName, release.versionCode, sizeLabel);

  const primaryLabel =
    phase === "needs_permission"
      ? w.allowInstall
      : phase === "ready"
        ? w.installNow
        : phase === "error"
          ? w.retry
          : w.update;

  const clampedPct = progressPercent > 0 ? Math.min(100, progressPercent) : 0;

  return (
    <View style={styles.list}>
      <View style={[styles.card, surface]}>
        <View style={styles.line} accessible accessibilityRole="summary" accessibilityLabel={`${w.title}. ${subtitle}`}>
          <LineIcon name="download" variant="callout" size={16} color={iconColor} />
          <View style={styles.tx}>
            <Text variant="callout" tone="ink" style={styles.bold}>
              {w.title}
            </Text>
            <Text variant="small" tone="muted">
              {subtitle}
            </Text>
          </View>
        </View>

        {phase === "downloading" ? (
          <View style={[styles.track, { backgroundColor: c.chip }]}>
            <View style={[styles.fill, { backgroundColor: c.greenText, width: `${clampedPct}%` }]} />
          </View>
        ) : null}

        {phase === "downloading" ? (
          <Button variant="secondary" size="sm" wide label={w.cancel} onPress={cancelUpdate} />
        ) : (
          <View style={styles.actions}>
            <View style={styles.btnSlot}>
              <Button variant="primary" size="sm" wide label={primaryLabel} onPress={startUpdate} />
            </View>
            <View style={styles.btnSlot}>
              <Button variant="secondary" size="sm" wide label={w.later} onPress={dismissUpdate} />
            </View>
          </View>
        )}
      </View>
    </View>
  );
}

export const AndroidAppUpdateNotice = memo(AndroidAppUpdateNoticeInner);

const styles = StyleSheet.create({
  list: { paddingHorizontal: 16, paddingTop: 4, paddingBottom: 8 },
  card: { borderRadius: 20, paddingHorizontal: 14, paddingVertical: 12, gap: 10 },
  line: { flexDirection: "row", alignItems: "flex-start", gap: 10 },
  tx: { flex: 1, minWidth: 0, gap: 2 },
  bold: { fontWeight: "600" },
  track: { height: 5, borderRadius: 3, overflow: "hidden" },
  fill: { height: 5, borderRadius: 3 },
  actions: { flexDirection: "row", alignItems: "center", gap: 8 },
  btnSlot: { flex: 1 },
});
