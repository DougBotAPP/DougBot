import { keys, type Message, useAgentActions, useTeamWeekPrefs } from "@dougbot/client";
import { can } from "@dougbot/client/lib/permissions";
import { teamWeekOn, teamWeekWhen } from "@dougbot/client/lib/right-hand-prefs";
import { type TeamWeekCard, teamWeekCardOf, teamWeekTitleKey } from "@dougbot/client/lib/team-week";
import { type TeamWeekFix, useTeamWeek } from "@dougbot/client/lib/use-team-week";
import { useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Pressable, StyleSheet, View } from "react-native";
import Animated, { FadeIn, LayoutAnimationConfig } from "react-native-reanimated";
import { useToSchedule } from "@/features/portal/hooks";
import { pendingBadge } from "@/features/portal/schedule";
import { useWaitingCountOrNull } from "@/features/shared/queries";
import { useOrg } from "@/providers/org";
import { Button, LineIcon, Text, useReducedMotion } from "@/ui";
import { router } from "@/ui/navigation";
import { useCardTop } from "../chat/look";
import { chatHref } from "../links/logic";
import { useFailed } from "../routines/hooks";
import { AgentFace } from "../shared/Face";
import { useColors, useDirectory } from "../shared/hooks";
import { openRightHandSettings } from "./SettingsScreen";

/**
 * Lodi's weekly card (ADR 0137 §9), as on the web: the four numbers two by two, what worked, then each fix stacked
 * with its button under its words, applied as whoever taps; "Aplicar as N", "Agora não", and the day and hour,
 * changed in Configurações › Lodi. The day's card (ADR 0177 §2) is led by what waits on its reader and what is stuck,
 * each opened where it is.
 */
export function TeamWeek({ message: m }: { message: Message }) {
  const card = m.author.type === "agent" ? teamWeekCardOf(m.meta) : null;
  // A fix done while the card shows fades into its done line; one done before it mounts just shows.
  return card ? (
    <LayoutAnimationConfig skipEntering>
      <WeekCard message={m} card={card} />
    </LayoutAnimationConfig>
  ) : null;
}

function WeekCard({ message, card }: { message: Message; card: TeamWeekCard }) {
  const { t, i18n } = useTranslation();
  const { orgId, org } = useOrg();
  const c = useColors();
  const cardTop = useCardTop();
  const dir = useDirectory();
  const prefs = useTeamWeekPrefs(orgId).data;
  const admin = can(org, "administrator");
  // A weekly card kept by someone who no longer administers: the daily one is what they get now.
  const period = admin ? (card.period ?? "week") : "day";
  const failed = useFailed();
  const locale = i18n.language;
  const waitingLive = useWaitingCountOrNull();
  const toSchedule = useToSchedule();
  const {
    names,
    rows,
    waitingNow,
    open,
    bulk,
    suggested,
    applyAll,
    dismiss,
    applying,
    dismissing,
    busy,
    dismissed,
    stats,
  } = useTeamWeek({
    orgId,
    dir,
    message,
    card,
    t,
    locale,
    failed,
    decisions: waitingLive === null || !toSchedule.known ? null : pendingBadge(waitingLive, toSchedule.items.length),
    go: (place) => {
      if (place.to === "approval") return router.push(`/approval/${place.id}` as never);
      router.push(
        (place.to === "waiting"
          ? "/activity"
          : place.to === "task"
            ? `/issues/${place.number}`
            : chatHref(place.channelId)) as never,
      );
    },
  });
  // Flat on the card: three on one line, or two by two with the workspace's money. Amber only for what waits on the
  // person; "stuck" counts the week's failed runs (the server's `failed`), errors, so red.
  const stat = (value: string, label: string, color?: string) => (
    <View key={label} style={[styles.stat, stats.budgetNanoUsd > 0 ? styles.statOfFour : styles.statOfThree]}>
      <Text variant="title" style={[styles.statValue, color ? { color } : null]} numberOfLines={1}>
        {value}
      </Text>
      <Text variant="caption" tone="muted">
        {label}
      </Text>
    </View>
  );
  return (
    // Its week ("Como foi a semana do time, de 28 out. a 3 nov.") is the message's text, above.
    <View>
      <View style={[styles.card, { backgroundColor: c.raised, borderColor: c.line2 }, cardTop]}>
        <View style={styles.head}>
          <Text variant="footnote" tone="muted" style={styles.semibold}>
            {t(teamWeekTitleKey(card))}
          </Text>
          {suggested.length > 0 && !dismissed ? (
            <Text variant="caption" style={[styles.semibold, { color: c.amber }]}>
              {t("teamWeek.suggestions", { count: suggested.length })}
            </Text>
          ) : null}
        </View>
        <View style={styles.stats}>
          {stat(String(stats.done), t("teamWeek.stat.done"))}
          {stat(String(stats.stuck), t("teamWeek.stat.stuck"), stats.stuck > 0 ? c.danger : undefined)}
          {stat(String(waitingNow), t("teamWeek.stat.waiting"), waitingNow > 0 ? c.amber : undefined)}
          {/* The workspace's money: only on an administrator's card. */}
          {stats.budgetNanoUsd > 0
            ? stat(names.usd(stats.spentNanoUsd), t("teamWeek.stat.budget", { budget: names.usd(stats.budgetNanoUsd) }))
            : null}
        </View>
        {card.worked.length > 0 ? (
          <View style={styles.section}>
            <Text variant="caption" tone="muted" style={styles.semibold}>
              {t("teamWeek.worked")}
            </Text>
            {card.worked.map((w) => (
              <View key={`${w.kind}:${w.agentId}`} style={styles.line}>
                <LineIcon name="check" size={13} color={c.ok} variant="footnote" />
                <Text variant="footnote" tone="ink" style={styles.fill}>
                  {w.kind === "runs"
                    ? t("teamWeek.workedRuns", {
                        name: names.agent(w.agentId),
                        count: w.count,
                        channel: names.channel(w.channelId),
                      })
                    : t("teamWeek.workedTasks", { name: names.agent(w.agentId), count: w.count })}
                </Text>
              </View>
            ))}
          </View>
        ) : null}
        {dismissed ? (
          <Text variant="footnote" tone="muted" style={styles.section}>
            {t("teamWeek.dismissed")}
          </Text>
        ) : rows.length > 0 ? (
          <View style={styles.section}>
            <Text variant="caption" tone="muted" style={styles.semibold}>
              {t(card.period === "day" ? "teamWeek.needsYou" : "teamWeek.improve")}
            </Text>
            {rows.map((fix, i) => (
              <Fix key={fix.row.id} divider={i > 0} {...fix} />
            ))}
          </View>
        ) : null}
        <View style={[styles.foot, { borderTopColor: c.line2 }]}>
          {/* One row to apply has its own button for it: the footer's would only repeat it. */}
          {!dismissed && bulk.length > 1 ? (
            <Button
              variant="primary"
              wide
              label={t("teamWeek.applyAll", { count: bulk.length })}
              loading={applying}
              disabled={busy}
              onPress={() => void applyAll()}
            />
          ) : null}
          {!dismissed && open.length > 0 ? (
            <Button
              variant="ghost"
              wide
              label={t("teamWeek.notNow")}
              disabled={busy}
              loading={dismissing}
              onPress={dismiss}
            />
          ) : null}
          {prefs ? (
            <Pressable
              accessibilityRole="button"
              onPress={openRightHandSettings}
              hitSlop={8}
              style={({ pressed }) => [styles.when, pressed && styles.pressed]}
            >
              <Text variant="footnote" tone="muted">
                {teamWeekOn(prefs, period, admin) ? teamWeekWhen(t, locale, prefs, period) : t("teamWeek.off")}
                {" · "}
                <Text variant="footnote" tone="ink" style={styles.semibold}>
                  {t("teamWeek.change")}
                </Text>
              </Text>
            </Pressable>
          ) : null}
        </View>
      </View>
    </View>
  );
}

function Fix({
  divider,
  message,
  row,
  state,
  title,
  line,
  action,
  proposal,
  doneText,
  busy,
  onApply,
  onSkip,
  pending,
  skipping,
}: TeamWeekFix & { divider: boolean }) {
  const { t } = useTranslation();
  const { orgId } = useOrg();
  const c = useColors();
  const reduced = useReducedMotion();
  const qc = useQueryClient();
  const failed = useFailed();
  const actions = useAgentActions(orgId, message.channelId);
  const agentId = "agentId" in row ? row.agentId : null;
  const receipt = proposal?.undoActionId ? message.actions?.find((a) => a.id === proposal.undoActionId) : undefined;
  const undoable =
    receipt && !receipt.undoneAt && receipt.undoableUntil && Date.parse(receipt.undoableUntil) > Date.now();
  const done = state !== "open";
  return (
    // A flat row on the card, divided by a hairline (never a plate or a box in a card).
    <View style={[styles.fix, divider && [styles.divided, { borderTopColor: c.line2 }]]}>
      {/* The face and the title on one line, the rest under them at the row's width: a face never owns a column
          beside lines of words. */}
      <View style={[styles.fixTop, agentId ? styles.fixFace : null]}>
        <View style={styles.lead}>
          {agentId ? (
            <AgentFace agentId={agentId} size={32} live={false} />
          ) : (
            <LineIcon
              name={
                row.kind === "unanswered" || row.kind === "waiting"
                  ? "help"
                  : row.kind === "stalled"
                    ? "issue"
                    : row.kind === "howto"
                      ? "sparkle"
                      : "clock"
              }
              size={15}
              color={c.muted}
              variant="small"
            />
          )}
        </View>
        <Text variant="small" tone={done ? "muted" : "ink"} style={[styles.semibold, styles.fill]}>
          {title}
        </Text>
      </View>
      <Text variant="footnote" tone="ink2">
        {line}
      </Text>
      {state === "done" ? (
        <Animated.View entering={reduced ? undefined : FadeIn.duration(160)} style={styles.doneRow}>
          <View style={[styles.line, styles.fill]}>
            <LineIcon name="check" size={13} color={c.ok} variant="footnote" />
            <Text variant="footnote" tone="ok" style={[styles.semibold, styles.fill]}>
              {receipt?.undoneAt ? t("rightHand.card.undone") : doneText}
            </Text>
          </View>
          {undoable ? (
            <Button
              variant="ghost"
              size="sm"
              label={t("teamWeek.undo")}
              loading={actions.undo.isPending}
              onPress={() =>
                actions.undo.mutate(receipt.id, {
                  onSuccess: () => void qc.invalidateQueries({ queryKey: keys.agents(orgId) }),
                  onError: failed,
                })
              }
            />
          ) : null}
        </Animated.View>
      ) : state === "gone" || state === "skipped" ? (
        <Text variant="footnote" tone="muted">
          {t(state === "gone" ? "teamWeek.gone" : "teamWeek.skipped")}
        </Text>
      ) : (
        <>
          <Button
            variant="secondary"
            size="sm"
            wide
            label={action}
            loading={pending}
            disabled={busy || skipping}
            onPress={onApply}
          />
          {onSkip ? (
            <Button
              variant="ghost"
              size="sm"
              wide
              label={t("teamWeek.skip")}
              loading={skipping}
              disabled={busy || pending}
              onPress={onSkip}
            />
          ) : null}
        </>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    paddingTop: 12,
    paddingHorizontal: 14,
    borderRadius: 14,
    borderBottomLeftRadius: 6,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: "hidden",
  },
  head: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 8 },
  semibold: { fontWeight: "600" },
  stats: { flexDirection: "row", flexWrap: "wrap", rowGap: 12, columnGap: 8, marginTop: 12 },
  stat: { flexGrow: 1, gap: 2 },
  statOfFour: { flexBasis: "47%" },
  statOfThree: { flexBasis: "30%" },
  statValue: { fontVariant: ["tabular-nums"] },
  section: { marginTop: 16, gap: 8 },
  // An icon on the first line of the words beside it.
  line: { flexDirection: "row", alignItems: "flex-start", gap: 8 },
  fill: { flex: 1, minWidth: 0 },
  fix: { gap: 10 },
  // 12 above the hairline (with the section's gap) and 12 under it.
  divided: { marginTop: 4, paddingTop: 12, borderTopWidth: StyleSheet.hairlineWidth },
  fixTop: { flexDirection: "row", alignItems: "flex-start", gap: 10 },
  // Beside a face the title centres on it. An icon keeps the title's first line.
  fixFace: { alignItems: "center" },
  // One column for whatever leads (a face, or an icon on the title's first line): the words start at one place.
  lead: { width: 32, alignItems: "center" },
  doneRow: { flexDirection: "row", alignItems: "center", gap: 6 },
  foot: {
    marginTop: 14,
    marginHorizontal: -14,
    paddingTop: 12,
    paddingHorizontal: 14,
    paddingBottom: 14,
    gap: 10,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  when: { alignSelf: "flex-start", minHeight: 28, justifyContent: "center" },
  pressed: { opacity: 0.6 },
});
