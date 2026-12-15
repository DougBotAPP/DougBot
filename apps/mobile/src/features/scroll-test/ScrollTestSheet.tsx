import {
  ApiError,
  dwellSeconds,
  SCROLL_TEST_FEW_ANSWERS,
  type ScrollTest,
  scrollTestErrorKey,
  scrollTestHeadline,
  useCreateScrollTest,
  useRevokeScrollTest,
  useScrollTestResults,
  useScrollTests,
} from "@dougbot/client";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { ActivityIndicator, Alert, Share, StyleSheet, View } from "react-native";
import { Button, GroupedHeader, Locked, SheetScreen, Text, useToast } from "@/ui";
import { useColors, useOrgId, useWhen } from "../shared/hooks";
import { SheetTitle } from "../shared/PromptForm";
import { copyText, successHaptic } from "../shared/parts";
import { TextArea } from "../shared/TextArea";

/**
 * "Testar no feed" on the phone (docs/adr/doug-0191-scroll-test.md): the web's dialog as a sheet. A link is made only
 * by "Criar link" and shared by the person's own hand (copy, or the system's share sheet); "Revogar" stops it for
 * good. Results are the answers as people wrote them, counted, never estimated.
 */
export function ScrollTestSheet({ artifactId }: { artifactId: string }) {
  const { t } = useTranslation();
  const orgId = useOrgId();
  const c = useColors();
  const tests = useScrollTests(orgId, artifactId);
  const [making, setMaking] = useState(false);
  const [resultsOf, setResultsOf] = useState<string | null>(null);
  const list = tests.data ?? [];
  if (resultsOf) return <Results testId={resultsOf} onBack={() => setResultsOf(null)} />;
  if (tests.isLoading) {
    return (
      <SheetScreen fit>
        <ActivityIndicator color={c.faint} />
      </SheetScreen>
    );
  }
  if (making || (tests.isSuccess && list.length === 0)) {
    return (
      <MakeForm
        artifactId={artifactId}
        onDone={() => setMaking(false)}
        onBack={list.length > 0 ? () => setMaking(false) : null}
      />
    );
  }
  return (
    <SheetScreen>
      <SheetTitle title={t("scrollTest.title")} subtitle={t("scrollTest.actionHint")} />
      <View style={styles.stack}>
        {tests.isError ? <Text tone="danger">{t("scrollTest.errors.load")}</Text> : null}
        <GroupedHeader>{t("scrollTest.links")}</GroupedHeader>
        {list.map((test) => (
          <LinkCard key={test.id} artifactId={artifactId} test={test} onResults={() => setResultsOf(test.id)} />
        ))}
        <Button variant="primary" label={t("scrollTest.newLink")} onPress={() => setMaking(true)} />
      </View>
    </SheetScreen>
  );
}

function MakeForm({
  artifactId,
  onDone,
  onBack,
}: {
  artifactId: string;
  onDone: () => void;
  onBack: (() => void) | null;
}) {
  const { t } = useTranslation();
  const orgId = useOrgId();
  const create = useCreateScrollTest(orgId, artifactId);
  const [offer, setOffer] = useState("");
  const [caption, setCaption] = useState("");
  const error = create.error;
  const submit = () => {
    if (!offer.trim() || create.isPending) return;
    create.mutate(
      { offer, caption: caption.trim() || null },
      {
        onSuccess: () => {
          successHaptic();
          onDone();
        },
      },
    );
  };
  return (
    <SheetScreen>
      <SheetTitle title={t("scrollTest.title")} subtitle={t("scrollTest.lead")} />
      <Locked when={create.isPending} style={styles.stack}>
        <View style={styles.field}>
          <Text variant="label">{t("scrollTest.offer")}</Text>
          <TextArea
            value={offer}
            onChangeText={setOffer}
            placeholder={t("scrollTest.offerPlaceholder")}
            maxLength={400}
            minHeight={72}
            autoFocus
          />
          <Text variant="footnote" tone="muted">
            {t("scrollTest.offerHint")}
          </Text>
        </View>
        <View style={styles.field}>
          <Text variant="label">{t("scrollTest.caption")}</Text>
          <TextArea value={caption} onChangeText={setCaption} maxLength={280} minHeight={72} />
          <Text variant="footnote" tone="muted">
            {t("scrollTest.captionHint")}
          </Text>
        </View>
        <Text variant="small" tone="muted">
          {t("scrollTest.privacy")}
        </Text>
        {error ? (
          <Text tone="danger">
            {t(scrollTestErrorKey(error instanceof ApiError ? error.code : undefined, "failed"), {
              limit: error instanceof ApiError ? (error.params?.limit ?? 10) : 10,
            })}
          </Text>
        ) : null}
        <Button
          variant="primary"
          label={create.isPending ? t("scrollTest.making") : t("scrollTest.make")}
          loading={create.isPending}
          disabled={!offer.trim()}
          onPress={submit}
        />
        {onBack ? <Button variant="ghost" label={t("scrollTest.back")} onPress={onBack} /> : null}
      </Locked>
    </SheetScreen>
  );
}

function LinkCard({ artifactId, test, onResults }: { artifactId: string; test: ScrollTest; onResults: () => void }) {
  const { t } = useTranslation();
  const orgId = useOrgId();
  const c = useColors();
  const when = useWhen();
  const toast = useToast();
  const revoke = useRevokeScrollTest(orgId, artifactId);
  const url = test.url;
  const confirmRevoke = () =>
    Alert.alert(t("scrollTest.revoke"), t("scrollTest.revokeConfirm"), [
      { text: t("common.cancel"), style: "cancel" },
      {
        text: t("scrollTest.revoke"),
        style: "destructive",
        onPress: () =>
          revoke.mutate(test.id, {
            onError: () => toast({ title: t("scrollTest.errors.revokeFailed"), icon: "x" }),
          }),
      },
    ]);
  return (
    <View style={[styles.card, { borderColor: c.line, backgroundColor: url ? c.raised : c.sunken }]}>
      <View style={styles.head}>
        <Text variant="label" tone={url ? "ok" : "muted"}>
          {url ? t("scrollTest.live") : t("scrollTest.revoked")}
        </Text>
        <Text variant="footnote" tone="muted" style={styles.grow}>
          {t("scrollTest.version", { version: test.artifactVersion })} · {when.short(test.createdAt)}
        </Text>
        <Text variant="label">{t("scrollTest.answers", { count: test.summary.answers })}</Text>
      </View>
      <Text variant="small">
        <Text variant="small" tone="muted">
          {t("scrollTest.yourOffer")}:{" "}
        </Text>
        {test.offer}
      </Text>
      <View style={styles.acts}>
        {url ? (
          <Button
            variant="secondary"
            size="sm"
            label={t("scrollTest.share")}
            onPress={() => void Share.share({ message: `${t("scrollTest.shareText")} ${url}` }).catch(() => {})}
          />
        ) : null}
        {url ? (
          <Button
            variant="secondary"
            size="sm"
            label={t("scrollTest.copy")}
            onPress={() =>
              void copyText(url).then((ok) => {
                if (ok) toast({ title: t("scrollTest.copied"), icon: "link" });
              })
            }
          />
        ) : null}
        <Button variant="secondary" size="sm" label={t("scrollTest.results")} onPress={onResults} />
        {url ? (
          <Button
            variant="ghost"
            size="sm"
            label={t("scrollTest.revoke")}
            loading={revoke.isPending}
            onPress={confirmRevoke}
          />
        ) : null}
      </View>
    </View>
  );
}

function Results({ testId, onBack }: { testId: string; onBack: () => void }) {
  const { t } = useTranslation();
  const orgId = useOrgId();
  const c = useColors();
  const results = useScrollTestResults(orgId, testId);
  const data = results.data;
  if (!data) {
    return (
      <SheetScreen fit>
        {results.isError ? (
          <Text tone="danger">{t("scrollTest.errors.load")}</Text>
        ) : (
          <ActivityIndicator color={c.faint} />
        )}
      </SheetScreen>
    );
  }
  const head = scrollTestHeadline(data.test.summary);
  const pct = (n: number | null) => (n === null ? "–" : `${n}%`);
  const stats: [string, string][] = [
    [t("scrollTest.answers", { count: head.answers }), String(head.answers)],
    [t("scrollTest.headline.recalled"), pct(head.recalled)],
    [t("scrollTest.headline.seen"), pct(head.seen)],
    [t("scrollTest.headline.understood"), pct(head.understood)],
    [
      t("scrollTest.headline.dwell"),
      head.medianDwellMs === null
        ? t("scrollTest.headline.dwellNone")
        : t("scrollTest.headline.seconds", { seconds: dwellSeconds(head.medianDwellMs) }),
    ],
  ];
  return (
    <SheetScreen>
      <SheetTitle title={t("scrollTest.results")} />
      <View style={styles.stack}>
        <View style={styles.stats}>
          {stats.map(([label, value]) => (
            <View key={label} style={[styles.stat, { backgroundColor: c.sunken }]}>
              <Text variant="title">{value}</Text>
              <Text variant="footnote" tone="muted">
                {label}
              </Text>
            </View>
          ))}
        </View>
        {head.answers === 0 ? (
          <Text tone="muted">{t("scrollTest.none")}</Text>
        ) : head.answers < SCROLL_TEST_FEW_ANSWERS ? (
          <Text tone="muted">{t("scrollTest.few", { count: head.answers })}</Text>
        ) : null}
        <View style={styles.field}>
          <Text variant="label" tone="muted">
            {t("scrollTest.yourOffer")}
          </Text>
          <Text>{data.test.offer}</Text>
        </View>
        {data.answers.length > 0 ? (
          <Text variant="small" tone="muted">
            {t("scrollTest.compare")}
          </Text>
        ) : null}
        {data.answers.map((a) => (
          <View key={a.id} style={[styles.card, { borderColor: c.line }]}>
            <Text variant="footnote" tone="muted">
              {t("scrollTest.table.understood")}
            </Text>
            <Text tone={a.understood ? undefined : "muted"}>{a.understood ?? t("scrollTest.didntGet")}</Text>
            <Text variant="footnote" tone="muted">
              {t("scrollTest.table.recall")}
            </Text>
            <Text tone={a.recall ? undefined : "muted"}>{a.recall ?? t("scrollTest.nothingRemembered")}</Text>
            <Text variant="footnote" tone="muted">
              {t("scrollTest.table.seen")}: {t(`scrollTest.seen.${a.seen}`)} · {t("scrollTest.table.dwell")}:{" "}
              {a.dwellMs === null
                ? t("scrollTest.notMeasured")
                : t("scrollTest.headline.seconds", { seconds: dwellSeconds(a.dwellMs) })}
            </Text>
          </View>
        ))}
        <Button variant="ghost" label={t("scrollTest.back")} onPress={onBack} />
      </View>
    </SheetScreen>
  );
}

const styles = StyleSheet.create({
  stack: { gap: 16 },
  field: { gap: 4 },
  grow: { flex: 1 },
  card: { gap: 8, padding: 16, borderRadius: 16, borderWidth: StyleSheet.hairlineWidth },
  head: { flexDirection: "row", alignItems: "baseline", gap: 8, flexWrap: "wrap" },
  acts: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  stats: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  stat: { flexGrow: 1, flexBasis: "45%", gap: 4, padding: 12, borderRadius: 12 },
});
