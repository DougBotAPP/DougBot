import { nextLabel } from "@dougbot/client/lib/format";
import { runClocks, runLabel } from "@dougbot/client/lib/recurrence";
import { memo, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { StyleSheet, View } from "react-native";
import Animated from "react-native-reanimated";
import { Button, GroupedFooter, Text } from "@/ui";
import { useOpenMotion } from "@/ui/motion/light";
import { useColors } from "../shared/hooks";
import { useMyZone } from "./hooks";

export const UpcomingRuns = memo(function UpcomingRuns({
  runs,
  zone,
  form,
}: {
  runs: string[];
  zone?: string;
  form?: boolean;
}) {
  const { t, i18n } = useTranslation();
  const c = useColors();
  const open = useOpenMotion();
  const [local, setLocal] = useState(true);
  const myZone = useMyZone();
  const lang = i18n.language;
  const clocks = useMemo(() => runClocks(lang, runs, zone, myZone), [lang, runs, zone, myZone]);
  const formatted = useMemo(() => {
    if (!runs.length) return null;
    if (form && zone) {
      return { kind: "form" as const, text: runs.map((iso) => runLabel(lang, iso, zone)).join(" · ") };
    }
    return {
      kind: "chips" as const,
      items: runs.map((iso) => ({ iso, label: nextLabel(lang, iso, zone) })),
    };
  }, [form, zone, runs, lang]);
  if (!runs.length || !formatted) return null;
  const preview =
    formatted.kind === "form" ? (
      <GroupedFooter>
        {t("routines.form.next")}: {formatted.text}
      </GroupedFooter>
    ) : (
      <View style={styles.nexts}>
        {formatted.items.map(({ iso, label }) => (
          <View key={iso} style={[styles.next, { backgroundColor: c.sunken }]}>
            <Text variant="footnote" tone="ink2">
              {label}
            </Text>
          </View>
        ))}
      </View>
    );
  if (!clocks) return preview;
  return (
    <Animated.View layout={open.slide} style={[styles.clocks, form && styles.form]}>
      {local ? (
        <View style={styles.rows}>
          <View style={styles.row}>
            <Text variant="footnote" tone="muted" style={styles.own}>
              {clocks.zone}
            </Text>
            <Text variant="footnote" tone="muted" style={styles.here}>
              {t("routines.localTime", { zone: clocks.localZone })}
            </Text>
          </View>
          {clocks.rows.map(({ iso, day, time, localTime, localDay }) => (
            <View key={iso} style={styles.row} accessible>
              <Text variant="footnote" style={styles.own}>
                {day} · {time}
              </Text>
              <Text variant="footnote" style={styles.here}>
                {localDay && `${localDay} · `}
                {localTime}
              </Text>
            </View>
          ))}
        </View>
      ) : (
        preview
      )}
      <View style={styles.action}>
        <Button
          variant="secondary"
          size="sm"
          label={t(local ? "routines.hideLocalTime" : "routines.showLocalTime")}
          onPress={() => setLocal(!local)}
        />
      </View>
    </Animated.View>
  );
});

const styles = StyleSheet.create({
  nexts: { flexDirection: "row", flexWrap: "wrap", gap: 6 },
  next: { paddingHorizontal: 10, paddingVertical: 4, borderRadius: 10 },
  clocks: { gap: 12 },
  form: { paddingVertical: 8, paddingHorizontal: 6 },
  rows: { gap: 4 },
  row: { flexDirection: "row", gap: 8, alignItems: "baseline" },
  own: { flex: 1 },
  here: { flex: 1, textAlign: "right" },
  action: { flexDirection: "row" },
});
