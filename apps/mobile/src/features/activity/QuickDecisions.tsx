import { errorText } from "@dougbot/client/lib/errors";
import { roundWords, useDecisionRound } from "@dougbot/client/lib/use-decision-round";
import { useIsFocused } from "expo-router";
import { lazy, Suspense, useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { ActivityIndicator, StyleSheet, View } from "react-native";
import { Button, Icon, Segmented, Sheet, Text } from "@/ui";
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

/** Subscribes to the shared 30 s clock only while the host screen is focused (stops off-screen Home/tab re-renders). */
function NowTick({ onTick }: { onTick: (now: number) => void }) {
  const now = useNow();
  useEffect(() => {
    onTick(now);
  }, [now, onTick]);
  return null;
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
  const [now, setNow] = useState(() => Date.now());
  const onTick = useCallback((next: number) => setNow((was) => (next > was ? next : was)), []);
  const round = useDecisionRound(orgId, userId, now);
  const { current, session, busy } = round;
  if (!session && (!round.available || (meetingOnly && !round.meeting))) {
    return focused && round.available ? <NowTick onTick={onTick} /> : null;
  }
  const words = roundWords(t, i18n.language, round, (id) => dir.anyAgent(id)?.name);
  return (
    <View style={[styles.invite, !compact && styles.inset]}>
      {focused ? <NowTick onTick={onTick} /> : null}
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
                  <View style={styles.progress}>
                    <Text variant="footnote" style={styles.figure}>
                      {words.progress}
                    </Text>
                    <View style={[styles.track, { backgroundColor: colors.sunken }]}>
                      <View
                        style={[
                          styles.fill,
                          { backgroundColor: colors.green, width: `${(100 * round.position) / session.keys.length}%` },
                        ]}
                      />
                    </View>
                    <Text variant="footnote" tone="muted" style={styles.figure}>
                      {words.estimate}
                    </Text>
                  </View>
                  <Text variant="footnote" tone="muted">
                    {words.selection}
                  </Text>
                </View>
                <View key={current.key} style={[styles.stack, styles.item, { borderTopColor: colors.line }]}>
                  <View style={styles.row}>
                    <View style={styles.faces}>
                      <AgentFace agentId={current.agentId} size={28} live={false} />
                      {current.forAgentId && dir.anyAgent(current.forAgentId) ? (
                        <AgentFace agentId={current.forAgentId} size={28} live={false} />
                      ) : null}
                    </View>
                    <Text variant="footnote" tone="muted" style={[styles.name, styles.strong]}>
                      {words.who}
                    </Text>
                  </View>
                  {current.kind === "question" ? (
                    <>
                      <Text variant="title2" accessibilityLiveRegion="polite">
                        {current.text}
                      </Text>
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
              <View style={styles.wait}>
                <ActivityIndicator />
              </View>
            ) : session.keys.length === 0 ? (
              <Text tone="ink2" accessibilityRole="alert">
                {t("decisionsPage.quick.none")}
              </Text>
            ) : (
              <View style={styles.done}>
                <View style={styles.row}>
                  <View
                    style={[styles.mark, { backgroundColor: round.answered ? colors.attentionSoft : colors.plate }]}
                  >
                    <Icon
                      name={round.answered ? "check" : "clock"}
                      size={16}
                      color={round.answered ? colors.greenText : colors.muted}
                    />
                  </View>
                  <Text variant="title" style={styles.name} accessibilityLiveRegion="polite">
                    {words.summary}
                  </Text>
                </View>
                {words.receipts.length > 0 ? (
                  <View>
                    {words.receipts.map(({ key, agentId, title, answer }, index) => (
                      <View
                        key={key}
                        style={[
                          styles.row,
                          styles.receipt,
                          index > 0 && { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.line },
                        ]}
                      >
                        <AgentFace agentId={agentId} size={28} live={false} />
                        <Text variant="subhead" tone="ink2" style={styles.name}>
                          {title}
                        </Text>
                        <Text variant="subhead" style={[styles.answer, styles.strong]}>
                          {answer}
                        </Text>
                      </View>
                    ))}
                  </View>
                ) : null}
                {round.left > 0 ? (
                  <Text variant="footnote" tone="muted">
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
              ) : (
                <Button wide variant="primary" label={t("common.close")} onPress={round.close} />
              )}
              {current || round.canGoBack ? (
                <View style={styles.quiet}>
                  {current ? (
                    <View style={styles.name}>
                      <Button
                        wide
                        variant="ghost"
                        label={t("decisionsPage.quick.stop")}
                        onPress={round.stop}
                        disabled={busy}
                      />
                    </View>
                  ) : null}
                  {round.canGoBack ? (
                    <View style={styles.name}>
                      <Button
                        wide
                        variant="ghost"
                        label={t("decisionsPage.quick.back")}
                        onPress={round.back}
                        disabled={busy}
                      />
                    </View>
                  ) : null}
                </View>
              ) : null}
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
  name: { flex: 1, minWidth: 0 },
  strong: { fontWeight: "600" },
  // Where the round stands: count, bar and time left on one line, the numbers not shifting as they change.
  progress: { flexDirection: "row", alignItems: "center", gap: 12 },
  figure: { flexShrink: 0, fontVariant: ["tabular-nums"] },
  track: { flex: 1, height: 4, borderRadius: 2, overflow: "hidden" },
  fill: { height: 4, borderRadius: 2 },
  // The decision itself sits under a hairline, its question in the screen's biggest words.
  item: { paddingTop: 16, borderTopWidth: StyleSheet.hairlineWidth },
  faces: { flexDirection: "row", gap: 4, flexShrink: 0 },
  wait: { minHeight: 48, alignItems: "center", justifyContent: "center" },
  // The round's end: what was decided as rows, the answer at their end.
  done: { gap: 12 },
  mark: { width: 32, height: 32, borderRadius: 16, alignItems: "center", justifyContent: "center" },
  receipt: { minHeight: 48, paddingVertical: 8 },
  answer: { flexShrink: 1, maxWidth: "50%", textAlign: "right" },
  // Going on stays wide under the hand; stopping and going back sit quietly under it.
  actions: { gap: 8 },
  quiet: { flexDirection: "row", gap: 8 },
});
