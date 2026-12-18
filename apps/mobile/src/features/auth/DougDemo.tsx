import { DOWNLOAD_URL } from "@dougbot/i18n/docs";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { StyleSheet, View } from "react-native";
import { copyText } from "@/features/shared/parts";
import { Button, CARD_PAD, Icon, PressScale, Text, useTheme } from "@/ui";
import { useAndroidBackDismiss } from "@/ui/android/useAndroidBackDismiss";
import { AuthLink } from "@/ui/auth/AuthLink";
import { AuthScaffold, CENTER } from "@/ui/auth/AuthScaffold";
import { GlassCard } from "@/ui/GlassCard";
import { TOUCH } from "@/ui/rhythm";

/** Both answers come from the same fictional note. Leaving discards the whole example. */
export function DougDemo({
  start,
  onExit,
  onScan,
}: {
  start: "demo" | "setup";
  onExit: () => void;
  onScan: () => void;
}) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const [setup, setSetup] = useState(start === "setup");
  const [result, setResult] = useState<"tasks" | "draft" | null>(null);
  const [done, setDone] = useState({ quote: false, approve: false, install: false });
  const back = () => {
    if (setup && result) setSetup(false);
    else if (result) setResult(null);
    else onExit();
  };
  useAndroidBackDismiss(back);

  if (setup) return <ComputerSetup onBack={back} onScan={onScan} />;

  const tasks = result === "tasks";
  return (
    <AuthScaffold
      progress={t("mobile.auth.demo.example")}
      title={t(!result ? "mobile.auth.demo.intro" : tasks ? "mobile.auth.demo.tasks" : "mobile.auth.demo.draft")}
      subtitle={!result ? t("mobile.auth.demo.prompt") : undefined}
      stepKey={result ?? "note"}
      expression={result ? "happy" : undefined}
      onBack={back}
      footer={<AuthLink label={t("auth.flow.backToSignIn")} onPress={onExit} />}
    >
      <GlassCard style={styles.card}>
        {!result ? (
          <>
            <Text variant="title">{t("mobile.auth.demo.meeting")}</Text>
            <Text>{t("mobile.auth.demo.note")}</Text>
          </>
        ) : tasks ? (
          (["quote", "approve", "install"] as const).map((id) => {
            const label = t(`mobile.auth.demo.${id}`);
            const checked = done[id];
            return (
              <PressScale
                key={id}
                accessibilityRole="checkbox"
                accessibilityLabel={label}
                accessibilityState={{ checked }}
                onPress={() => setDone((prev) => ({ ...prev, [id]: !prev[id] }))}
                contentStyle={styles.row}
                fill={false}
              >
                <Icon
                  name={checked ? "checkc" : "circle"}
                  size={20}
                  color={checked ? colors.greenText : colors.muted}
                />
                <Text tone={checked ? "muted" : "ink"} style={styles.task}>
                  {label}
                </Text>
              </PressScale>
            );
          })
        ) : (
          <Text selectable>{t("mobile.auth.demo.message")}</Text>
        )}
      </GlassCard>
      {!tasks ? (
        <Button
          variant={result ? "secondary" : "primary"}
          wide
          label={t("mobile.auth.demo.askTasks")}
          onPress={() => setResult("tasks")}
        />
      ) : null}
      {result !== "draft" ? (
        <Button variant="secondary" wide label={t("mobile.auth.demo.askDraft")} onPress={() => setResult("draft")} />
      ) : null}
      {result ? (
        <Button variant="primary" wide label={t("mobile.auth.demo.start")} onPress={() => setSetup(true)} />
      ) : null}
    </AuthScaffold>
  );
}

function ComputerSetup({ onBack, onScan }: { onBack: () => void; onScan: () => void }) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState<boolean | null>(null);
  return (
    <AuthScaffold title={t("mobile.auth.demo.computer")} onBack={onBack} stepKey="setup">
      <GlassCard style={styles.card}>
        <Text style={CENTER}>{t("mobile.auth.demo.download")}</Text>
        <Text variant="title" selectable style={CENTER}>
          {DOWNLOAD_URL.replace(/^https:\/\//, "")}
        </Text>
        <Button
          variant="secondary"
          wide
          label={t(copied ? "common.copied" : "mobile.auth.demo.copy")}
          onPress={() => void copyText(DOWNLOAD_URL).then(setCopied)}
        />
        {copied === false ? (
          <Text tone="danger" variant="subhead" style={CENTER} accessibilityLiveRegion="polite">
            {t("mobile.auth.demo.copyFailed")}
          </Text>
        ) : null}
      </GlassCard>
      <View style={styles.pair}>
        <Text variant="subhead" tone="muted" style={CENTER}>
          {t("mobile.auth.qr.where", { settings: t("shell.settings"), pair: t("shell.openOnPhone") })}
        </Text>
        <Button variant="primary" wide label={t("mobile.auth.qr.scan")} onPress={onScan} />
      </View>
    </AuthScaffold>
  );
}

const styles = StyleSheet.create({
  card: { padding: CARD_PAD, gap: 8, marginBottom: 8 },
  row: { minHeight: TOUCH, flexDirection: "row", alignItems: "center", gap: 12 },
  task: { flex: 1 },
  pair: { gap: 12 },
});
