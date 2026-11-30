import { type Issue, keys, type Message, useApprovals, useChannels, useMembers, type WorkView } from "@dougbot/client";
import { approvalCardItems, asOfNow, cardDeadline, workApproval } from "@dougbot/client/lib/approval-card";
import { managesAgent } from "@dougbot/client/lib/audience";
import { heldBack } from "@dougbot/client/lib/issues";
import { workCard, workIsOver, workLine, workLineText, workPlanProgress } from "@dougbot/client/lib/long-work";
import { can } from "@dougbot/client/lib/permissions";
import { Icon, Spinner, WorkLine, WorkLineAction, WorkPlan } from "@dougbot/ui";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useApi } from "@/api/context";
import { ApprovalCompact, ApprovalGroupAsk } from "@/components/ApprovalAsk";
import { useChannelActions } from "@/components/channel-actions";
import { useNow } from "@/components/missions/MissionBits";
import { useOrg } from "@/components/org-context";
import { ProofLine } from "@/components/ProofLine";
import { ReplyCard, ReplyCardAction } from "@/components/ReplyCard";
import { useDirectory } from "@/hooks/useDirectory";
import { useToast } from "@/lib/toast";
import { useExpired } from "./RequestCard";

/** The line of a long work (ADR 0121) and its actions, the same under the anchor and on the card. */
function useWorkLine(work: WorkView, inUpdatesThread = false) {
  const { t, i18n } = useTranslation();
  const { org, me } = useOrg();
  const dir = useDirectory(org.id);
  const api = useApi();
  const qc = useQueryClient();
  const toast = useToast();
  const live = work.status === "live" || work.status === "queued";
  // A live work's minutes move every half minute.
  const now = new Date(useNow(live, 30_000));
  const agent = dir.agentById.get(work.agentId);
  // As `mayStopRun` decides (who asked, the agent's owner, who manages it); the server has the last word, said in a
  // toast.
  const canStop = managesAgent(agent) || agent?.ownerUserId === me.user.id || work.requestedByUserId === me.user.id;
  const stop = useMutation({
    mutationFn: (runId: string) => api.agents.cancelRun(org.id, runId),
    onError: () => toast.show(t("work.stopFailed"), "error"),
    onSettled: () => void qc.invalidateQueries({ queryKey: ["org", org.id, "channel", work.channelId] }),
  });
  const view = workLine(t, work, {
    locale: i18n.language,
    now,
    meId: me.user.id,
    agentName: agent?.name ?? t("channel.unknownAgent"),
    nameOf: (id) => dir.memberById.get(id)?.name ?? null,
    agentNameOf: (id) => dir.anyAgent(id)?.name,
    canStop,
    inUpdatesThread,
  });
  return { view, stop, t, now };
}

/**
 * Under the agent's "Vou cuidar disso": how the work stands, its last update or what it asks, Tarefa #, Parar, Ver
 * resultado (ADR 0121 addendum 2026-11-29). The separate thread chip under the anchor is omitted: when people replied
 * in the task's thread (`replyCount > 0`), the reply count shows on the card's Tarefa button, which opens the thread
 * side panel over the chat. Inside a legacy thread that still holds `workUpdate` replies (`inThread`), the card skips
 * repeating the last update right above them.
 */
export function MessageWorkLine({
  message,
  replyCount = 0,
  inThread,
}: {
  message: Message;
  replyCount?: number;
  inThread?: boolean;
}) {
  const work = message.longWork;
  if (!work) return null;
  return (
    <>
      <AnchorCard message={message} work={work} replyCount={replyCount} inThread={Boolean(inThread)} />
      {/* In its thread the card is right there; elsewhere a copy of it, decided here as well. */}
      {!inThread && <WorkApproval work={work} />}
    </>
  );
}

/**
 * The approval its run waits on from this reader, as the thread's own card under the line: decided where the person
 * talks, without opening the thread (`workApproval`). The same requests as the thread's card, so either one decides.
 */
function WorkApproval({ work }: { work: WorkView }) {
  const { org } = useOrg();
  const dir = useDirectory(org.id);
  const approvals = useApprovals(org.id);
  const people = useMembers(org.id).data;
  // Once shown, it stays, decided or not: the click's outcome reads where it was clicked.
  const [shownId, setShownId] = useState<string | null>(null);
  const approval = workApproval(approvals.data, work.runId, shownId);
  if (approval && approval.id !== shownId) setShownId(approval.id);
  const items = approval?.messageId ? approvalCardItems(approvals.data, approval.messageId, approval) : [];
  useExpired(cardDeadline(items));
  if (!approval) return null;
  const members = new Map((people ?? []).map((m) => [m.userId, m]));
  const agent = dir.anyAgent(approval.agentId);
  if (items.length > 1)
    return <ApprovalGroupAsk items={items.map((a) => asOfNow(a))} agent={agent} members={members} />;
  return <ApprovalCompact approval={approval} agent={agent} members={members} />;
}

/**
 * The work as a card under its anchor (docs/adr/doug-0046-conversation-without-technique.md, addendum 2026-11-27;
 * ADR 0121 addendum 2026-11-29): how it stands, what's left, the step it is on, "Passos" opening the agent's plan,
 * Tarefa # (opening the task's thread side panel over the chat, carrying the reply count when people replied there),
 * Parar; once done, "Pronto em 7 min", the task it closed, what it delivered and Ver resultado.
 */
function AnchorCard({
  message,
  work,
  replyCount,
  inThread,
}: {
  message: Message;
  work: WorkView;
  replyCount: number;
  inThread: boolean;
}) {
  const { org } = useOrg();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const actions = useChannelActions();
  const panelThreadId = work.threadId ?? work.anchorMessageId;
  // Legacy works posted updates as thread replies; inside their thread the card skips repeating the last update.
  const hasUpdateReplies =
    inThread &&
    Boolean(
      qc
        .getQueryData<Message[]>(keys.thread(org.id, work.channelId, panelThreadId))
        ?.some((x) => (x.meta?.workUpdate as { id?: unknown } | undefined)?.id === work.id),
    );
  const { view, stop, t, now } = useWorkLine(work, hasUpdateReplies);
  const card = workCard(t, work, view, now);
  const over = workIsOver(work);
  const opensPanel = Boolean(actions?.openThread && panelThreadId);
  const openTask = () => {
    if (actions?.openThread && panelThreadId) {
      actions.openThread(panelThreadId, view.question?.messageId ?? undefined);
      return;
    }
    if (!view.task) return;
    void navigate({
      to: "/org/$orgId/issues/$number",
      params: { orgId: org.id, number: String(view.task.number) },
    });
  };
  const taskLabel = view.task
    ? replyCount > 0
      ? t("threads.line.taskReplies", { number: view.task.number, count: replyCount })
      : view.task.label
    : null;
  const showFallbackThread = !view.task && opensPanel && (!over || replyCount > 0);
  const showDoneReplies = view.tone === "done" && replyCount > 0 && opensPanel;
  return (
    <ReplyCard
      tone={view.tone}
      title={card.title}
      side={
        card.side && view.tone === "done" && view.task ? (
          <button type="button" className="reply-card__side-link" onClick={openTask}>
            {card.side}
          </button>
        ) : (
          card.side
        )
      }
      progress={card.progress}
      step={card.step}
      next={view.next}
      stepsLabel={card.steps}
      steps={<PlanSteps plan={work.plan} />}
      chips={over ? <ProofLine message={message} /> : null}
      actions={
        <>
          {showFallbackThread && (
            <ReplyCardAction icon="thread" onClick={openTask}>
              {replyCount > 0 ? t("threads.line.replies", { count: replyCount }) : t("work.openThread")}
            </ReplyCardAction>
          )}
          {view.task && taskLabel && view.tone !== "done" && (
            <ReplyCardAction icon="issues" onClick={openTask}>
              {taskLabel}
            </ReplyCardAction>
          )}
          {showDoneReplies && (
            <ReplyCardAction icon={view.task ? "issues" : "thread"} onClick={openTask}>
              {taskLabel ?? t("threads.line.replies", { count: replyCount })}
            </ReplyCardAction>
          )}
          {view.stop && (
            <ReplyCardAction
              icon="stop"
              danger
              disabled={stop.isPending}
              onClick={() => stop.mutate(view.stop?.runId as string)}
            >
              {t("work.stop")}
            </ReplyCardAction>
          )}
          {view.result && (
            <ReplyCardAction primary onClick={() => actions?.jumpTo?.(view.result?.messageId as string)}>
              {view.result.label}
            </ReplyCardAction>
          )}
        </>
      }
    />
  );
}

/** The agent's plan in the card: ✓ done, the ring on the step it is on, an empty circle for what's next. */
export function PlanSteps({ plan }: { plan: WorkView["plan"] }) {
  return (
    <ol className="reply-card__plan">
      {plan.map((p) => (
        <li key={p.id} className={`ac-iconline reply-card__plan-step reply-card__plan-step--${p.state}`}>
          <span className="reply-card__plan-mark" aria-hidden="true">
            {p.state === "done" ? <Icon name="check" size={14} /> : p.state === "doing" ? <Spinner size={14} /> : <i />}
          </span>
          <span>{p.text}</span>
        </li>
      ))}
    </ol>
  );
}

/** On a card that tracks background work: its line, the agent's plan, Abrir conversa, Parar, Mostrar para todos. */
export function IssueWorkBlock({ issue }: { issue: Issue }) {
  const work = issue.backgroundWork;
  if (!work) return null;
  return <CardBlock issue={issue} work={work} />;
}

function CardBlock({ issue, work }: { issue: Issue; work: WorkView }) {
  const { org, me } = useOrg();
  const api = useApi();
  const qc = useQueryClient();
  const toast = useToast();
  const navigate = useNavigate();
  const channels = useChannels(org.id);
  const { view, stop, t } = useWorkLine(work);
  const progress = workPlanProgress(work);
  const share = useMutation({
    mutationFn: () => api.issues.share(org.id, issue.id),
    onSuccess: () => {
      toast.show(t("work.shared"));
      void qc.invalidateQueries({ queryKey: ["org", org.id, "issues"] });
    },
    onError: () => toast.show(t("work.shareFailed"), "error"),
  });
  // Only a card a DM or a private channel holds back, for who may show it (who asked, its creator, an admin).
  const held = heldBack(issue, channels.data);
  const mayShare =
    work.requestedByUserId === me.user.id ||
    (issue.createdBy.type === "person" && issue.createdBy.id === me.user.id) ||
    can(org, "manage_agents");
  const openConversation = () =>
    view.threadId
      ? void navigate({
          to: "/org/$orgId/threads/$threadId",
          params: { orgId: org.id, threadId: view.threadId },
          search: view.question?.messageId ? { m: view.question.messageId } : {},
        })
      : void navigate({
          to: "/org/$orgId/c/$channelId",
          params: { orgId: org.id, channelId: work.channelId },
          search: { m: work.anchorMessageId },
        });
  return (
    <div className="issue-work-block">
      <WorkLine
        tone={view.tone}
        text={workLineText(view)}
        update={view.update ? `${t("work.lastUpdate")}: ${view.update}` : null}
        question={view.question?.text}
        actions={
          <>
            <WorkLineAction onClick={openConversation}>{t("work.openThread")}</WorkLineAction>
            {view.stop && (
              <WorkLineAction danger disabled={stop.isPending} onClick={() => stop.mutate(view.stop?.runId as string)}>
                {t("work.stop")}
              </WorkLineAction>
            )}
            {held && mayShare && (
              <WorkLineAction disabled={share.isPending} onClick={() => share.mutate()}>
                {t("work.shareEveryone")}
              </WorkLineAction>
            )}
          </>
        }
      />
      {work.plan.length > 0 && (
        <WorkPlan
          label={t("work.plan")}
          progress={progress ? t("work.planProgress", progress) : undefined}
          items={work.plan.map((p) => ({ key: p.id, text: p.text, state: p.state }))}
        />
      )}
    </div>
  );
}
