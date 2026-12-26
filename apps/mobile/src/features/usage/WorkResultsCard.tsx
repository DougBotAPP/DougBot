import { can } from "@dougbot/client/lib/permissions";
import { type Metric, rateKeys, useWorkResults } from "@dougbot/client/lib/work-results";
import { memo, useCallback } from "react";
import { useTranslation } from "react-i18next";
import { ActivityIndicator, StyleSheet, TextInput, View } from "react-native";
import { useOrg } from "@/providers/org";
import { Button, fieldText, Text, useTheme } from "@/ui";
import { router } from "@/ui/navigation";
import { UsageCard } from "./parts";

function sameMetrics(prev: { items: Metric[] }, next: { items: Metric[] }): boolean {
  if (prev.items === next.items) return true;
  if (prev.items.length !== next.items.length) return false;
  for (let i = 0; i < prev.items.length; i++) {
    const a = prev.items[i] as Metric;
    const b = next.items[i] as Metric;
    if (a[0] !== b[0] || a[1] !== b[1]) return false;
  }
  return true;
}

const Metrics = memo(function Metrics({ items }: { items: Metric[] }) {
  return (
    <View style={styles.stack}>
      {items.map(([name, value]) => (
        <View key={name} style={styles.row}>
          <Text variant="small" tone="muted">
            {name}
          </Text>
          <Text variant="callout" style={styles.bold}>
            {value}
          </Text>
        </View>
      ))}
    </View>
  );
}, sameMetrics);

export function WorkResultsCard() {
  const { orgId, org } = useOrg();
  const { t, i18n } = useTranslation();
  const { colors: c, shadows } = useTheme();
  const r = useWorkResults(orgId, i18n.language);
  const { w, query, view, data } = r;
  const configure = can(org, "configure");
  const refetch = useCallback(() => {
    void query.refetch();
  }, [query]);
  if (!r.available || !can(org, "view_usage")) return null;
  return (
    <UsageCard icon="chart" title={w.title} hint={{ name: t("common.about", { label: w.title }), text: w.methodology }}>
      <Button variant="secondary" label={r.open ? w.close : w.open} onPress={r.toggle} />
      {r.open && (
        <View style={styles.contents}>
          {query.isLoading && <ActivityIndicator color={c.muted} />}
          {query.isError && (
            <>
              <Text tone="danger" variant="small">
                {w.failed}
              </Text>
              <Button variant="secondary" label={w.retry} onPress={refetch} />
            </>
          )}
          {view && data && (
            <>
              <View style={styles.row}>
                <Text style={styles.bold}>
                  {w.estimate} · {data.month} UTC
                </Text>
                <Button variant="secondary" size="sm" label={w.refresh} loading={query.isFetching} onPress={refetch} />
              </View>
              <Metrics items={view.totals} />
              {data.rates ? (
                <Metrics items={view.gains} />
              ) : (
                <Text variant="small" tone="muted">
                  {configure ? w.needRates : w.needsAdmin}
                </Text>
              )}
              {(data.rates || r.form) && (
                <Text variant="small" tone="muted">
                  {w.basis}
                </Text>
              )}
              {configure &&
                (r.form ? (
                  <View style={styles.contents}>
                    {rateKeys.map((k) => (
                      <View key={k} style={styles.stack}>
                        <Text variant="small">{w.fields[k]}</Text>
                        <TextInput
                          value={r.form?.[k] ?? ""}
                          onChangeText={(v) => r.change(k, v)}
                          editable={!r.saving}
                          keyboardType="decimal-pad"
                          accessibilityLabel={w.fields[k]}
                          style={[
                            styles.input,
                            { color: c.ink, backgroundColor: c.bg, boxShadow: `${shadows.e1}, ${shadows.top}` },
                          ]}
                        />
                      </View>
                    ))}
                    {!r.valid && (
                      <Text variant="small" tone="muted">
                        {w.invalid}
                      </Text>
                    )}
                    {r.error && (
                      <Text variant="small" tone="danger">
                        {w.error}
                      </Text>
                    )}
                    <Button
                      label={w.save}
                      disabled={!r.valid || r.saving}
                      variant="primary"
                      loading={r.saving}
                      onPress={r.save}
                    />
                    <Button variant="secondary" label={w.cancel} disabled={r.saving} onPress={r.cancel} />
                  </View>
                ) : (
                  <Button variant="secondary" label={data.rates ? w.edit : w.configure} onPress={r.edit} />
                ))}
              <Text style={styles.bold}>{w.agents}</Text>
              {view.byAgent.length === 0 && (
                <Text variant="small" tone="muted">
                  {w.noData}
                </Text>
              )}
              {view.byAgent.map((a) => (
                <View key={a.id ?? "shared"} style={styles.stack}>
                  <Text style={styles.bold}>{a.name}</Text>
                  <Text variant="small" tone="muted">
                    {a.detail}
                  </Text>
                </View>
              ))}
              <Text style={styles.bold}>{w.continuity}</Text>
              <Metrics items={view.recovery} />
              <Text variant="small" tone="muted">
                {w.recoveryHint}
              </Text>
              {view.events.length === 0 && (
                <Text variant="small" tone="muted">
                  {w.noEvents}
                </Text>
              )}
              {view.events.map((e) => (
                <View key={e.runId} style={styles.stack}>
                  <Text style={styles.bold}>{e.heading}</Text>
                  <Text variant="small" tone="muted">
                    {e.detail}
                  </Text>
                  {e.task && (
                    <Text accessibilityRole="link" onPress={() => router.push(`/issues/${e.task?.number}`)}>
                      #{e.task.number} {e.task.title}
                    </Text>
                  )}
                  {e.channelId && (
                    <Button
                      variant="secondary"
                      size="sm"
                      label={w.chat}
                      onPress={() => router.push(`/chat/${e.channelId}?m=${e.messageId}`)}
                    />
                  )}
                </View>
              ))}
            </>
          )}
        </View>
      )}
    </UsageCard>
  );
}
const styles = StyleSheet.create({
  contents: { gap: 16 },
  stack: { gap: 8 },
  bold: { fontWeight: "600" },
  row: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 8 },
  input: { minHeight: 46, borderRadius: 13, paddingHorizontal: 14, paddingVertical: 10, ...fieldText("body") },
});
