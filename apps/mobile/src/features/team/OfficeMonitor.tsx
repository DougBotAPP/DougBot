import { asksPicture, desktopStatusState, useDesktopPicture, useDesktopStatus } from "@dougbot/client";
import { pictureWhen } from "@dougbot/client/lib/agent-computer";
import { activityLine } from "@dougbot/client/lib/task-manager";
import { memo, useCallback, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { Image, Pressable, StyleSheet, View } from "react-native";
import { Button, Icon, Text, weights } from "@/ui";
import { openComputer } from "../computer/AgentComputerRow";
import { useColors, useMeId, useOrgId } from "../shared/hooks";

const MonitorImage = memo(function MonitorImage({ source }: { source: { uri: string } }) {
  return <Image source={source} resizeMode="contain" style={styles.image} />;
});

/** No live connection until the viewer opens the computer. Even a still must not start a sleeping desktop. */
export const OfficeMonitor = memo(function OfficeMonitor({
  agentId,
  activity,
  now,
  visible,
  compact,
}: {
  agentId: string;
  activity: Record<string, number[]>;
  now: number;
  visible: boolean;
  compact: boolean;
}) {
  const { t, i18n } = useTranslation();
  const orgId = useOrgId();
  const me = useMeId();
  const c = useColors();
  const status = useDesktopStatus(orgId, agentId, { enabled: visible, wake: false, poll: visible ? 15_000 : false });
  const screen = me && status.isSuccess && desktopStatusState(status.data, me) === null ? status.data : null;
  const available = asksPicture(visible, screen);
  const shot = useDesktopPicture(orgId, agentId, { enabled: available && !compact, working: true });
  const open = useCallback(() => openComputer(agentId), [agentId]);
  const picture = available && !compact && shot.isSuccess && !shot.data.reason ? shot.data.picture : null;
  const pictureData = picture?.data ?? null;
  const pictureSource = useMemo(
    () => (pictureData ? { uri: `data:image/jpeg;base64,${pictureData}` } : null),
    [pictureData],
  );
  if (compact)
    return available ? <Button variant="secondary" size="sm" label={t("teamOffice.screen")} onPress={open} /> : null;
  if (picture && pictureSource)
    return (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t("teamOffice.screen")}
        onPress={open}
        style={[styles.frame, { backgroundColor: c.sunken }]}
      >
        <MonitorImage source={pictureSource} />
        <View style={styles.row}>
          <Text variant="footnote" tone="muted">
            {pictureWhen(t, i18n.language, picture.capturedAt, new Date(now))}
          </Text>
          <Icon name="expand" size={16} color={c.ink2} />
        </View>
      </Pressable>
    );
  const counts = activityLine(activity, agentId);
  const peak = Math.max(1, ...counts);
  return (
    <View style={[styles.frame, { backgroundColor: c.sunken }]}>
      <View style={styles.row}>
        <Text variant="caption" tone="muted" style={styles.shrink}>
          {t("teamOffice.activity")}
        </Text>
        <Text variant="caption" style={styles.count}>
          {t("teamOffice.calls", { count: counts.reduce((sum, n) => sum + n, 0) })}
        </Text>
      </View>
      <View style={styles.chart} accessible={false}>
        {counts.map((n, i) => (
          <View
            // biome-ignore lint/suspicious/noArrayIndexKey: fixed slots for the last 30 minutes
            key={i}
            style={[
              styles.bar,
              { height: n ? Math.max(4, (42 * n) / peak) : 2, backgroundColor: n ? c.greenText : c.line },
            ]}
          />
        ))}
      </View>
      {available && <Button variant="text" size="sm" label={t("teamOffice.screen")} onPress={open} />}
    </View>
  );
});

const styles = StyleSheet.create({
  frame: { borderRadius: 14, overflow: "hidden" },
  image: { width: "100%", aspectRatio: 16 / 9 },
  row: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", padding: 10, gap: 6 },
  shrink: { flexShrink: 1 },
  count: { fontWeight: weights.semibold, fontVariant: ["tabular-nums"] },
  chart: { flexDirection: "row", alignItems: "flex-end", height: 44, gap: 4, marginHorizontal: 12, marginBottom: 12 },
  bar: { flex: 1, borderRadius: 3 },
});
