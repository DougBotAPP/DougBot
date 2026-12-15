import { errorText } from "@dougbot/client/lib/errors";
import { roundWords, useDecisionRound } from "@dougbot/client/lib/use-decision-round";
import { useIsFocused } from "expo-router";
import { lazy, Suspense } from "react";
import { useTranslation } from "react-i18next";
import { ActivityIndicator, StyleSheet, View } from "react-native";
import { Button, Segmented, Sheet, Text } from "@/ui";
import { PAGE_X } from "@/ui/rhythm";
import { AgentFace } from "../shared/Face";
import { useColors, useDirectory, useMeId, useNow, useOrgId } from "../shared/hooks";

const ApprovalAsk = lazy(() => import("../chat/cards").then((module) => ({ default: module.ApprovalAsk })));

export function QuickDecisions({ compact = false, meetingOnly = false }: { compact?: boolean; meetingOnly?: boolean }) {
  const orgId = useOrgId();
  const userId = useMeId();
  if (!userId) return null;
  return <Round key={`${orgId}:${userId}`} orgId={orgId} userId={userId} compact={compact} meetingOnly={meetingOnly} />;
}

function Round({
  orgId,
  userId,
  compact,
  meetingOnly,
}: {
  orgId: string;
  userId: string;
  compact: boolean;
  meetingOnly: boolean;
}) {
  const { t, i18n } = useTranslation();
  const focused = useIsFocused();
  const colors = useColors();
  const dir = useDirectory();
  const round = useDecisionRound(orgId, userId, useNow());
  const { current, session, busy } = round;
  if (!session && (!round.available || (meetingOnly && !round.meeting))) return null;
  const words = roundWords(t, i18n.language, round, (id) => dir.anyAgent(id)?.name);
  return (
    <View style={[styles.invite, !compact && styles.inset]}>
      {words.meeting ? (
        <Text variant="footnote" tone="muted">
          {words.meeting}
        </Text>
      ) : null}
      <Button
        variant="secondary"
        size="sm"
        disabled={busy}
        label={t("decisionsPage.quick.enter")}
        onPress={() => round.start()}
      />
      <Sheet open={!!session && focused} onClose={round.close} solid>
        {session ? (
          <View style={styles.stack}>
            <Text variant="title" accessibilityRole="header">
              {t("decisionsPage.quick.title")}
            </Text>
            {round.canChangeTime ? (
              <Segmented wide items={words.times} value={String(session.budget)} onChange={words.select} />
            ) : null}
            {round.loadError ? (
              <View style={styles.meta}>
                <Text tone="danger" accessibilityRole="alert">
                  {errorText(t, round.loadError)}
                </Text>
                <Button wide variant="secondary" label={t("common.retry")} onPress={round.retry} />
              </View>
            ) : current ? (
              <>
                <View style={styles.meta}>
                  <Text variant="footnote" tone="muted">
                    {words.selection}
                  </Text>
                  <View style={styles.row}>
                    <Text variant="footnote">{words.progress}</Text>
                    <View style={[styles.track, { backgroundColor: colors.sunken }]}>
                      <View
                        style={[
                          styles.fill,
                          { backgroundColor: colors.green, width: `${(100 * round.position) / session.keys.length}%` },
                        ]}
                      />
                    </View>
                    <Text variant="footnote" tone="muted">
                      {words.estimate}
                    </Text>
                  </View>
                </View>
                <View key={current.key} style={styles.stack}>
                  <View style={styles.row}>
                    <AgentFace agentId={current.agentId} size={28} live={false} />
                    {current.forAgentId && dir.anyAgent(current.forAgentId) ? (
                      <AgentFace agentId={current.forAgentId} size={28} live={false} />
                    ) : null}
                    <Text variant="subhead" style={styles.name}>
                      {words.who}
                    </Text>
                  </View>
                  {current.kind === "question" ? (
                    <>
                      <Text accessibilityLiveRegion="polite">{current.text}</Text>
                      <View style={styles.meta}>
                        {current.choices.map((choice) => (
                          <Button
                            key={choice}
                            wide
                            variant="secondary"
                            label={choice}
                            disabled={busy}
                            loading={round.picking === choice}
                            onPress={() => round.answer(choice)}
                          />
                        ))}
                      </View>
                    </>
                  ) : (
                    <Suspense fallback={<ActivityIndicator />}>
                      <ApprovalAsk approval={current.approval} />
                    </Suspense>
                  )}
                  {words.error ? (
                    <Text tone="danger" accessibilityRole="alert">
                      {words.error}
                    </Text>
                  ) : null}
                </View>
              </>
            ) : busy ? (
              <ActivityIndicator />
            ) : session.keys.length === 0 ? (
              <Text>{t("decisionsPage.quick.none")}</Text>
            ) : (
              <View style={styles.meta}>
                <Text accessibilityLiveRegion="polite">{words.summary}</Text>
                {words.receipts.map(({ key, agentId, title, answer }) => (
                  <View key={key} style={styles.row}>
                    <AgentFace agentId={agentId} size={28} live={false} />
                    <View style={styles.name}>
                      <Text variant="footnote" tone="muted">
                        {title}
                      </Text>
                      <Text variant="subhead">{answer}</Text>
                    </View>
                  </View>
                ))}
                {round.left > 0 ? (
                  <Text variant="callout" tone="muted">
                    {t("decisionsPage.quick.kept")}
                  </Text>
                ) : null}
              </View>
            )}
            <View style={styles.actions}>
              {current ? (
                <Button
                  wide
                  variant="secondary"
                  label={t("decisionsPage.quick.skip")}
                  onPress={round.skip}
                  disabled={busy}
                />
              ) : null}
              {round.canGoBack ? (
                <Button
                  wide
                  variant="ghost"
                  label={t("decisionsPage.quick.back")}
                  onPress={round.back}
                  disabled={busy}
                />
              ) : null}
              {current ? (
                <Button
                  wide
                  variant="ghost"
                  label={t("decisionsPage.quick.stop")}
                  onPress={round.stop}
                  disabled={busy}
                />
              ) : (
                <Button wide variant="primary" label={t("common.close")} onPress={round.close} />
              )}
            </View>
          </View>
        ) : null}
      </Sheet>
    </View>
  );
}

const styles = StyleSheet.create({
  invite: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8, paddingVertical: 8 },
  inset: { paddingHorizontal: PAGE_X },
  stack: { gap: 16 },
  meta: { gap: 8 },
  row: { flexDirection: "row", alignItems: "center", gap: 8 },
  name: { flex: 1 },
  track: { flex: 1, height: 4, borderRadius: 2 },
  fill: { height: 4, borderRadius: 2 },
  actions: { gap: 8 },
});
