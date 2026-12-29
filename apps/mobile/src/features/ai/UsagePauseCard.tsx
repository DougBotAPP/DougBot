import { type CatchUpClosed, keys, type Message, useApi, useUsageQueue } from "@dougbot/client";
import { managesAgent } from "@dougbot/client/lib/audience";
import { clockAt } from "@dougbot/client/lib/format";
import {
  answerAnywayOpen,
  mayAnswerAnyway,
  mayContinueUsage,
  planLimitNote,
  usageCheckedText,
  usagePauseCardOf,
  usagePauseText,
  usageWaitFix,
  usageWaitOf,
} from "@dougbot/client/lib/usage-pause";
import { useQueryClient } from "@tanstack/react-query";
import { memo, useState } from "react";
import { useTranslation } from "react-i18next";
import { StyleSheet, View } from "react-native";
import { useOrg } from "@/providers/org";
import { Button, EventPillAction, EventPillText, Text } from "@/ui";
import { useRaiseBudget } from "../agents/elsewhere";
import { AskDone, AskWaiting } from "../chat/asks";
import { UsageQueueSheet } from "../queue/UsageQueueSheet";
import { useFailed } from "../routines/hooks";
import { useDirectory, useMeId, useNow } from "../shared/hooks";
import { useSheetIfAny } from "../shared/SheetHost";
import { openChangeAi } from "./ChangeAiSheet";

/**
 * "Don't run it" on what waits for a plan's or budget's limit (the web's): cancels the run, so nothing runs when the
 * limit is back; the agent's status and its queue follow.
 */
function useDontRun(runId: string | null) {
  const api = useApi();
  const qc = useQueryClient();
  const { orgId } = useOrg();
  const failed = useFailed();
  const [pending, setPending] = useState(false);
  const go = async () => {
    if (!runId) return;
    setPending(true);
    try {
      await api.agents.cancelRun(orgId, runId);
    } catch (error) {
      failed(error);
    } finally {
      setPending(false);
      void qc.invalidateQueries({ queryKey: keys.agentStatus(orgId) });
    }
  };
  return { pending, go };
}

/**
 * "Don't run it" as words only (a text button): put it in `textActs`. Greyed for anyone but the person behind it,
 * the agent's owner and admins.
 */
export const DontRunButton = memo(function DontRunButton({
  runId,
  may,
  count = 1,
}: {
  runId: string | null;
  may: boolean;
  count?: number;
}) {
  const { t } = useTranslation();
  const { pending, go } = useDontRun(runId);
  if (!runId) return null;
  return (
    <Button
      variant="text"
      size="sm"
      label={count > 1 ? t("usageCard.dontRunThese", { count }) : t("usageCard.dontRun")}
      loading={pending}
      disabled={!may}
      onPress={() => void go()}
    />
  );
});

/**
 * "Responder mesmo assim" on a catch-up skipped as already handled (ADR 0136, the web's): the agent answers now. Anyone
 * who asked in it, the agent's owner and admins, for a week; anyone else sees it greyed. Words only, like Não rodar.
 */
export const AnswerAnywayButton = memo(function AnswerAnywayButton({
  runId,
  agentId,
  closed,
}: {
  runId: string;
  agentId: string | null;
  closed: CatchUpClosed;
}) {
  const { t } = useTranslation();
  const api = useApi();
  const qc = useQueryClient();
  const { orgId } = useOrg();
  const dir = useDirectory();
  const meId = useMeId();
  const failed = useFailed();
  const [pending, setPending] = useState(false);
  if (!answerAnywayOpen(closed)) return null;
  const agent = dir.agentById.get(agentId ?? "");
  const may = mayAnswerAnyway(closed, meId, agent?.ownerUserId, managesAgent(agent));
  return (
    <Button
      variant="text"
      size="sm"
      label={t("usageCard.answerAnyway")}
      loading={pending}
      disabled={!may}
      onPress={() => {
        setPending(true);
        api.agents
          .continueRun(orgId, runId)
          .catch(failed)
          .finally(() => {
            setPending(false);
            void qc.invalidateQueries({ queryKey: keys.agentStatus(orgId) });
          });
      }}
    />
  );
});

/** Mounted only for live plan-limit waits so settled/canceled waits never subscribe to `useNow(60_000)` or `useUsageQueue`. */
const UsageCheckedNote = memo(function UsageCheckedNote({
  orgId,
  agentId,
  meta,
}: {
  orgId: string;
  agentId: string;
  meta: Message["meta"];
}) {
  const { t } = useTranslation();
  const now = useNow(60_000);
  const queue = useUsageQueue(orgId, agentId, true);
  const checked = usageCheckedText(t, meta, queue.data?.checkedAt, now);
  if (!checked) return null;
  return (
    <Text variant="footnote" tone="faint">
      {checked}
    </Text>
  );
});

/**
 * Under an agent's "I'll answer when the plan resets" (the web's): "Don't run it" while the run still waits; once the
 * catch-up was skipped as already handled, "Responder mesmo assim" until someone presses it.
 */
export const UsageWaitCancel = memo(function UsageWaitCancel({ message: m }: { message: Message }) {
  const wait = m.author.type === "agent" ? usageWaitOf(m.meta) : null;
  const skipped = wait?.closed && !wait.continuedByUserId ? wait.closed : null;
  if (!wait || (!skipped && (wait.canceled || wait.ended))) return null;
  return <UsageWaitCancelBody message={m} wait={wait} skipped={skipped} />;
});

const UsageWaitCancelBody = memo(function UsageWaitCancelBody({
  message: m,
  wait,
  skipped,
}: {
  message: Message;
  wait: NonNullable<ReturnType<typeof usageWaitOf>>;
  skipped: CatchUpClosed | null;
}) {
  const { t } = useTranslation();
  const sheet = useSheetIfAny();
  const { orgId } = useOrg();
  const dir = useDirectory();
  const meId = useMeId();
  const raiseBudget = useRaiseBudget();
  const live = !skipped && !wait.canceled && !wait.ended;
  const author = dir.agentById.get(m.author.id ?? "");
  const owner = author?.ownerUserId;
  // Who manages the agent (the server's `canManage`), as on its page.
  const admin = managesAgent(author);
  const mayStop = mayContinueUsage(wait, meId, owner, admin);
  // Who may press it, under the row, for anyone it is greyed for.
  const forbidden = skipped
    ? answerAnywayOpen(skipped) && !mayAnswerAnyway(skipped, meId, owner, admin)
      ? "usageCard.answerAnywayForbidden"
      : null
    : wait.runId && !mayStop
      ? "usageCard.dontRunForbidden"
      : null;
  const fix = !skipped && m.author.id ? usageWaitFix(m.meta, { admin, owner: owner === meId }) : null;
  return (
    <View style={styles.acts}>
      {live && planLimitNote(m.meta) ? (
        <UsageCheckedNote orgId={orgId} agentId={m.author.id ?? ""} meta={m.meta} />
      ) : null}
      <View style={styles.textActs}>
        {fix ? (
          <Button
            variant="secondary"
            size="sm"
            label={fix === "changeAi" ? t("aiPanel.change") : t(`usageCard.${fix}`)}
            onPress={() => (fix === "raiseBudget" ? raiseBudget : openChangeAi)(m.author.id ?? "")}
          />
        ) : null}
        {skipped ? (
          <AnswerAnywayButton runId={wait.runId} agentId={m.author.id ?? null} closed={skipped} />
        ) : (
          <DontRunButton runId={wait.runId} may={mayStop} count={wait.count} />
        )}
        {m.author.id && sheet ? (
          <Button
            variant="text"
            size="sm"
            label={t("queue.see")}
            onPress={() =>
              sheet.open(<UsageQueueSheet agentId={m.author.id ?? ""} tab={skipped ? "skipped" : undefined} />)
            }
          />
        ) : null}
      </View>
      {forbidden ? (
        <Text variant="footnote" tone="faint">
          {t(forbidden)}
        </Text>
      ) : null}
    </View>
  );
});

/**
 * The web's pause of long work near its plan's or budget's limit (ADR 0118), in place of its text, as a waiting pill:
 * when it picks up by itself under it, and "Continue now" (tinted) and "Don't run it" for the person behind the work,
 * the agent's owner and admins (anyone else reads who may press them). Then a decided request's pill: who let it go
 * on, or that it picked up, ended or was canceled.
 */
export const UsagePauseCard = memo(function UsagePauseCard({ message: m }: { message: Message }) {
  const card = usagePauseCardOf(m.meta);
  if (!card || m.author.type !== "agent") return null;
  return <UsagePauseCardBody message={m} card={card} />;
});

const UsagePauseCardBody = memo(function UsagePauseCardBody({
  message: m,
  card,
}: {
  message: Message;
  card: NonNullable<ReturnType<typeof usagePauseCardOf>>;
}) {
  const { t, i18n } = useTranslation();
  const api = useApi();
  const { orgId } = useOrg();
  const dir = useDirectory();
  const meId = useMeId();
  const failed = useFailed();
  const [pending, setPending] = useState(false);
  const dontRun = useDontRun(card.runId ?? null);
  const agent = dir.agentById.get(card.agentId);
  const name = agent?.name ?? t("channel.unknownAgent");
  const { title, line } = usagePauseText(t, i18n.language, card, name);
  const may = mayContinueUsage(card, meId, agent?.ownerUserId, managesAgent(agent));
  const by = card.continuedByUserId;
  const time = card.continuedAt ? clockAt(i18n.language, card.continuedAt) : "";
  const go = async () => {
    setPending(true);
    try {
      await api.chat.answerNow(orgId, m.id);
    } catch (error) {
      failed(error);
    } finally {
      setPending(false);
    }
  };
  if (card.state === "continued" && by)
    return (
      <AskDone
        done
        words={
          by === meId
            ? t("stretchCard.continuedByYou", { time })
            : t("stretchCard.continued", { name: dir.memberById.get(by)?.name ?? t("channel.unknownPerson"), time })
        }
      />
    );
  if (card.state === "resumed" || card.state === "ended" || card.state === "canceled")
    return <AskDone done={card.state === "resumed"} words={t(`usageCard.${card.state}`, { agent: name })} />;
  const busy = pending || dontRun.pending;
  return (
    <AskWaiting
      forMe={may}
      mark="pause"
      words={title}
      actions={
        may
          ? [
              <EventPillAction
                key="continue"
                primary
                label={t("usageCard.continue")}
                loading={pending}
                disabled={busy}
                onPress={() => void go()}
              />,
              card.runId ? (
                <EventPillAction
                  key="dontRun"
                  label={t("usageCard.dontRun")}
                  loading={dontRun.pending}
                  disabled={busy}
                  onPress={() => void dontRun.go()}
                />
              ) : null,
            ]
          : null
      }
      below={
        <EventPillText>
          <Text variant="footnote" tone="muted">
            {line}
          </Text>
          {may ? null : (
            <Text variant="footnote" tone="muted">
              {t("usageCard.forbidden")}
            </Text>
          )}
        </EventPillText>
      }
    />
  );
});

const styles = StyleSheet.create({
  acts: { gap: 2, alignItems: "flex-start" },
  // Words-only actions: text buttons have no side padding, so the first one's words start where the text above does.
  textActs: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", columnGap: 16 },
});
