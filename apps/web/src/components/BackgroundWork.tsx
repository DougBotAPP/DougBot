import {
  ApiError,
  type Issue,
  keys,
  type Message,
  refreshWorkAnchor,
  TASK_MANAGER_POLL_MS,
  useApprovals,
  useChannels,
  useMembers,
  useTaskSteps,
  type WorkView,
} from "@dougbot/client";
import {
  approvalCardItems,
  approvalCardSettled,
  asOfNow,
  cardDeadline,
  workApproval,
} from "@dougbot/client/lib/approval-card";
import { managesAgent } from "@dougbot/client/lib/audience";
import { agentGrammar } from "@dougbot/client/lib/grammar";
import { heldBack } from "@dougbot/client/lib/issues";
import {
  compactWork,
  type WorkChatLineView,
  workChatLine,
  workIsOver,
  workKeepsBusy,
  workLine,
  workLineText,
  workPlanProgress,
} from "@dougbot/client/lib/long-work";
import { can } from "@dougbot/client/lib/permissions";
import { calmChat } from "@dougbot/client/lib/simple-mode";
import { Button, Dialog, DialogBody, Icon, Spinner, Tip, WorkLine, WorkLineAction, WorkPlan } from "@dougbot/ui";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { lazy, Suspense, useContext, useState } from "react";
import { useTranslation } from "react-i18next";
import { useApi } from "@/api/context";
import { useChannelActions } from "@/components/channel-actions";
import { useInPlace } from "@/components/InPlace";
import { ErrorState } from "@/components/Loading";
import { useNow } from "@/components/missions/mission-panel";
import { useOrg } from "@/components/org-context";
import { ProofLine } from "@/components/ProofLine";
import { colorOf } from "@/components/Sky";
import { SeenMessagesContext } from "@/components/seen-messages-context";
import { TaskStepsBlock } from "@/components/ToolCalls";
import { useDirectory } from "@/hooks/useDirectory";
import { useToast } from "@/lib/toast";
import { useExpired } from "./RequestCard";
import { ComposerStopContext, StopControl, WorkStopAllowedContext, WorkStripStopContext } from "./StopRun";

export { SeenMessagesContext };

const LazyApprovalAsk = lazy(() => import("@/components/ApprovalAsk").then((m) => ({ default: m.ApprovalAsk })));
const LazyApprovalGroupAsk = lazy(() =>
  import("@/components/ApprovalAsk").then((m) => ({ default: m.ApprovalGroupAsk })),
);

/** Hook resolving i18n, relative timer ticks, permissions, and stop action for a long work. */
function useWorkActions(work: WorkView, inUpdatesThread = false) {
  const { t, i18n } = useTranslation();
  const { org, me } = useOrg();
  const dir = useDirectory(org.id);
  const api = useApi();
  const qc = useQueryClient();
  const toast = useToast();
  const live = work.status === "live" || work.status === "queued";
  const now = new Date(useNow(live, 30_000));
  const agent = dir.agentById.get(work.agentId);
  const canStop = managesAgent(agent) || agent?.ownerUserId === me.user.id || work.requestedByUserId === me.user.id;
  const stop = useMutation({
    mutationFn: async (runId: string) => {
      try {
        await api.agents.cancelRun(org.id, runId);
      } catch (err) {
        // 409 `run_finished`: the work already ended on the server; settle silently and refresh its anchor.
        if (err instanceof ApiError && err.status === 409) return;
        throw err;
      }
    },
    onError: () => toast.show(t("work.stopFailed"), "error"),
    onSettled: () => {
      void refreshWorkAnchor(api, qc, org.id, work);
      void qc.invalidateQueries({ queryKey: ["org", org.id, "channel", work.channelId] });
    },
  });
  const ctx = {
    locale: i18n.language,
    now,
    meId: me.user.id,
    agentName: agent?.name ?? t("channel.unknownAgent"),
    nameOf: (id: string) => dir.memberById.get(id)?.name ?? null,
    agentNameOf: (id: string) => dir.anyAgent(id)?.name,
    canStop,
    inUpdatesThread,
    // Calm chat (docs/adr/doug-0046-conversation-without-technique.md, addendum 2026-12-04): no line but a failure.
    calm: calmChat(org),
  };
  return { t, org, agent, stop, ctx };
}

/** Open the task dialog in place when inside a conversation, falling back to full-page task route. */
function useOpenTask(work: WorkView) {
  const { org } = useOrg();
  const inPlace = useInPlace();
  const navigate = useNavigate();
  return () => {
    if (!work.issue) return;
    if (inPlace) {
      inPlace.issue(work.issue.number);
      return;
    }
    void navigate({
      to: "/org/$orgId/issues/$number",
      params: { orgId: org.id, number: String(work.issue.number) },
    });
  };
}

/**
 * Quiet inline status line under a long work's anchor (ADR doug-0101): no framed background box, discreet `#N`
 * opening the task dialog in place, legacy thread fallback only when people actually replied there, and zero duplicate
 * approval cards when the approval already lives in the open conversation.
 */
export function MessageWorkLine({
  message,
  replyCount = 0,
  inThread,
  seenMessageIds,
}: {
  message: Message;
  replyCount?: number;
  inThread?: boolean;
  seenMessageIds?: ReadonlySet<string>;
}) {
  const ctxSeen = useContext(SeenMessagesContext);
  const work = message.longWork;
  if (!work) return null;
  return (
    <>
      <AnchorWorkLine message={message} work={work} replyCount={replyCount} inThread={Boolean(inThread)} />
      {!inThread && <WorkApproval work={work} excludeMessageIds={seenMessageIds ?? ctxSeen} />}
    </>
  );
}

/**
 * Fallback inline approval under the anchor only when the approval card is not already loaded in the open
 * conversation (e.g. legacy works created inside the anchor thread).
 */
function WorkApproval({ work, excludeMessageIds }: { work: WorkView; excludeMessageIds?: ReadonlySet<string> }) {
  const { org } = useOrg();
  const dir = useDirectory(org.id);
  const approvals = useApprovals(org.id);
  const people = useMembers(org.id).data;
  const [shownId, setShownId] = useState<string | null>(null);
  const approval = workApproval(approvals.data, work.runId, shownId, undefined, excludeMessageIds);
  if (approval && approval.id !== shownId) setShownId(approval.id);
  const items = approval?.messageId ? approvalCardItems(approvals.data, approval.messageId, approval) : [];
  useExpired(cardDeadline(items));
  // Settled, it leaves as the conversation's own cards do.
  if (!approval || (calmChat(org) && approvalCardSettled(items))) return null;
  const members = new Map((people ?? []).map((m) => [m.userId, m]));
  const agent = dir.anyAgent(approval.agentId);
  if (items.length > 1)
    return (
      <Suspense fallback={null}>
        <LazyApprovalGroupAsk items={items.map((a) => asOfNow(a))} agent={agent} members={members} />
      </Suspense>
    );
  return (
    <Suspense fallback={null}>
      <LazyApprovalAsk approval={approval} agent={agent} members={members} />
    </Suspense>
  );
}

/** Status icon matching the work tone without extra noise. */
function WorkToneMark({ tone }: { tone: WorkChatLineView["tone"] }) {
  if (tone === "working") return <Spinner size={12} />;
  const icon = tone === "done" ? "check" : tone === "failed" ? "close" : tone === "stopped" ? "pause" : "clock";
  return <Icon name={icon} size={14} />;
}

/** Quiet single-row status meta under the agent's anchor message. */
function AnchorWorkLine({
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
  const qc = useQueryClient();
  const actions = useChannelActions();
  const [open, setOpen] = useState(false);
  const panelThreadId = work.threadId ?? work.anchorMessageId;
  const hasUpdateReplies =
    inThread &&
    Boolean(
      qc
        .getQueryData<Message[]>(keys.thread(org.id, work.channelId, panelThreadId))
        ?.some((x) => (x.meta?.workUpdate as { id?: unknown } | undefined)?.id === work.id),
    );
  const { t, stop, ctx } = useWorkActions(work, hasUpdateReplies);
  const composerStopsRunIds = useContext(ComposerStopContext);
  const stripStopsRunIds = useContext(WorkStripStopContext);
  const workStopsAllowed = useContext(WorkStopAllowedContext);
  const openTask = useOpenTask(work);
  const view = workChatLine(t, work, ctx);
  const over = workIsOver(work);
  const showLegacyReplies = !ctx.calm && !inThread && replyCount > 0 && Boolean(actions?.openThread && panelThreadId);
  if (!view) return null;

  // The mark has its own column: the words, the actions and what opens under them start on one edge, wrapped or not.
  return (
    <div className={`work-chat-line work-chat-line--${view.tone}`} role="status">
      <span className="work-chat-line__mark" aria-hidden="true">
        <WorkToneMark tone={view.tone} />
      </span>
      <div className="work-chat-line__body">
        <span className="work-chat-line__head">
          <span className="work-chat-line__text">{view.text}</span>
          {view.meta ? <span className="work-chat-line__meta">{view.meta}</span> : null}
        </span>
        <span className="work-chat-line__acts">
          {view.stepsLabel && work.plan.length > 0 && (
            <button
              type="button"
              className="work-chat-line__act"
              aria-expanded={open}
              onClick={() => setOpen((v) => !v)}
            >
              <span>{view.stepsLabel}</span>
              <Icon name={open ? "chevronDown" : "chevronRight"} size={14} />
            </button>
          )}
          {view.task && (
            <button type="button" className="work-chat-line__act" aria-label={view.task.ariaLabel} onClick={openTask}>
              {view.task.label}
            </button>
          )}
          {showLegacyReplies && (
            <button
              type="button"
              className="work-chat-line__act"
              onClick={() => actions?.openThread?.(panelThreadId, work.question?.messageId ?? undefined)}
            >
              {t("threads.line.replies", { count: replyCount })}
            </button>
          )}
          {workStopsAllowed &&
            view.stop &&
            !composerStopsRunIds.includes(view.stop.runId) &&
            !stripStopsRunIds.includes(view.stop.runId) && (
              <StopControl
                stopping={stop.isPending}
                label={t("run.stopAgent", agentGrammar(ctx.agentName))}
                stoppingLabel={t("run.stopping")}
                onStop={() => stop.mutate(view.stop?.runId as string)}
                place="work-line"
              />
            )}
          {view.result && (
            <button
              type="button"
              className="work-chat-line__act work-chat-line__act--primary"
              onClick={() => actions?.jumpTo?.(view.result?.messageId as string)}
            >
              {view.result.label}
            </button>
          )}
        </span>
        {over && (
          <div className="work-chat-line__proof">
            <ProofLine message={message} />
          </div>
        )}
        {open && work.plan.length > 0 && (
          <div className="work-chat-line__steps">
            <PlanSteps plan={work.plan} />
          </div>
        )}
      </div>
    </div>
  );
}

/** Priority rank for ordering active works in the composer strip (waiting on person first, then live, then queued). */
function stripPriority(work: WorkView, meId: string): number {
  if (work.state === "waiting_approval" || work.state === "waiting_input") {
    const target =
      (work.state === "waiting_input" ? work.question?.requestedForUserId : null) ?? work.requestedByUserId;
    return target === meId ? 0 : 1;
  }
  if (work.state === "working") return 2;
  return 3;
}

/** Compact active-work bar above the composer while agents work on long tasks in this conversation (ADR doug-0101). */
export function ActiveWorkStrip({
  works,
  onJump,
}: {
  works: readonly WorkView[];
  onJump?: (messageId: string) => void;
}) {
  const { org, me } = useOrg();
  const [expanded, setExpanded] = useState(false);
  const active = works
    .filter((w) => !workIsOver(w))
    .sort((a, b) => stripPriority(a, me.user.id) - stripPriority(b, me.user.id));
  if (active.length === 0) return null;
  const shown = expanded ? active : active.slice(0, 1);
  const calm = calmChat(org);
  return (
    <div
      className="active-work-strip"
      data-calm={calm ? "" : undefined}
      data-has-row={shown.length > 0 ? "" : undefined}
    >
      {shown.map((w, idx) => (
        <ActiveWorkStripRow
          key={w.id}
          work={w}
          onJump={onJump}
          extraCount={idx === 0 ? active.length - 1 : 0}
          expanded={expanded}
          onToggle={() => setExpanded((v) => !v)}
        />
      ))}
    </div>
  );
}

function ActiveWorkStripRow({
  work,
  onJump,
  extraCount,
  expanded,
  onToggle,
}: {
  work: WorkView;
  onJump?: (messageId: string) => void;
  extraCount: number;
  expanded: boolean;
  onToggle: () => void;
}) {
  const actions = useWorkActions(work);
  const { t, stop, ctx } = actions;
  const composerStopsRunIds = useContext(ComposerStopContext);
  const workStopsAllowed = useContext(WorkStopAllowedContext);
  const openTask = useOpenTask(work);
  if (ctx.calm) {
    return (
      <CompactWorkRow
        work={work}
        actions={actions}
        onJump={onJump}
        openTask={openTask}
        composerStopsRunIds={composerStopsRunIds}
      >
        {extraCount > 0 && (
          <button type="button" className="active-work-strip__act" aria-expanded={expanded} onClick={onToggle}>
            +{extraCount}
          </button>
        )}
      </CompactWorkRow>
    );
  }
  const view = workChatLine(t, work, ctx);
  if (!view) return null;
  return (
    <div className={`active-work-strip__row active-work-strip__row--${view.tone}`}>
      <span className="active-work-strip__mark" aria-hidden="true">
        <WorkToneMark tone={view.tone} />
      </span>
      <button
        type="button"
        className="active-work-strip__main"
        onClick={() => view.jumpMessageId && onJump?.(view.jumpMessageId)}
      >
        <span className="active-work-strip__agent">{ctx.agentName}</span>
        <span className="active-work-strip__text">{view.strip}</span>
        {view.meta ? <span className="active-work-strip__meta">{view.meta}</span> : null}
      </button>
      <span className="active-work-strip__acts">
        {view.task && (
          <button type="button" className="active-work-strip__act" aria-label={view.task.ariaLabel} onClick={openTask}>
            {view.task.label}
          </button>
        )}
        {workStopsAllowed && view.stop && !composerStopsRunIds.includes(view.stop.runId) && (
          <StopControl
            stopping={stop.isPending}
            label={t("run.stopAgent", agentGrammar(ctx.agentName))}
            stoppingLabel={t("run.stopping")}
            onStop={() => stop.mutate(view.stop?.runId as string)}
            place="work-strip"
          />
        )}
        {extraCount > 0 && (
          <button type="button" className="active-work-strip__act" aria-expanded={expanded} onClick={onToggle}>
            {t("work.chat.stripMore", { count: extraCount })}
          </button>
        )}
      </span>
    </div>
  );
}

function CompactWorkRow({
  work,
  actions,
  onJump,
  openTask,
  composerStopsRunIds,
  children,
}: {
  work: WorkView;
  actions: ReturnType<typeof useWorkActions>;
  onJump?: (messageId: string) => void;
  openTask: () => void;
  composerStopsRunIds: readonly string[];
  children: React.ReactNode;
}) {
  const { t, stop, ctx, org, agent } = actions;
  const workStopsAllowed = useContext(WorkStopAllowedContext);
  const [open, setOpen] = useState(false);
  const view = compactWork(t, work, ctx);
  const running = workKeepsBusy(work);
  const steps = useTaskSteps(
    org.id,
    open && !work.plan.length ? work.runId : null,
    open && running ? TASK_MANAGER_POLL_MS : false,
  );
  const questionId = work.state === "waiting_input" && work.question?.messageId;
  const verb = questionId ? t("work.chat.seeInChat") : t("taskManager.actions.steps");
  const label = [view.title, view.status, view.duration].filter(Boolean).join(" · ");
  const stopId = view.stop?.runId;
  return (
    <div className="active-work-strip__row calm-work" data-working={running || undefined}>
      <Tip tip={label} look="ac-msg__tip" button>
        <button
          type="button"
          className="active-work-strip__main"
          aria-label={`${verb}: ${label}`}
          onClick={() => (questionId && onJump ? onJump(questionId) : setOpen(true))}
        >
          <span className="calm-work__mark" aria-hidden="true">
            <Icon name={running ? "folder" : "clock"} size={18} />
          </span>
          <span className="active-work-strip__text">{view.title}</span>
          {view.status && <span className="calm-work__status">{view.status}</span>}
          {view.duration && (
            <span className="calm-work__clock">
              <Icon name="clock" size={14} />
              {view.duration}
            </span>
          )}
          <span className="calm-work__action">
            <span>{verb}</span>
            <Icon name="chevronRight" size={14} />
          </span>
        </button>
      </Tip>
      {children}
      {workStopsAllowed && stopId && !composerStopsRunIds.includes(stopId) && (
        <StopControl
          stopping={stop.isPending}
          label={`${t("taskManager.actions.stopTask")}: ${view.title}`}
          stoppingLabel={t("run.stopping")}
          onStop={() => stop.mutate(stopId)}
          place="work-strip"
        />
      )}
      {open && (
        <Dialog
          open
          onOpenChange={setOpen}
          width={440}
          title={view.title}
          closeLabel={t("common.close")}
          description={[ctx.agentName, view.status, view.duration].filter(Boolean).join(" · ")}
        >
          <DialogBody className="calm-work__details">
            {work.state === "waiting_approval" && <WorkApproval work={work} />}
            {work.lastUpdate && <p>{work.lastUpdate.text}</p>}
            {work.plan.length ? (
              <PlanSteps plan={work.plan} />
            ) : steps.isLoading ? (
              <Spinner size={16} />
            ) : steps.isError && !steps.data ? (
              <ErrorState error={steps.error} onRetry={() => void steps.refetch()} />
            ) : steps.data?.steps.some((step) => step.kind === "tool_call") ? (
              <TaskStepsBlock
                steps={steps.data.steps}
                run={steps.data.run}
                working={running}
                agentName={ctx.agentName}
                color={colorOf(agent)}
              />
            ) : (
              !work.lastUpdate && <p>{t("taskManager.panel.noSteps")}</p>
            )}
            {view.task && (
              <Button
                variant="link"
                onClick={() => {
                  setOpen(false);
                  openTask();
                }}
              >
                {view.task.ariaLabel}
              </Button>
            )}
          </DialogBody>
        </Dialog>
      )}
    </div>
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

/** On a card that tracks long work: its line, the agent's plan, Ver no chat, Parar, Mostrar para todos. */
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
  const { stop, ctx, t } = useWorkActions(work);
  const view = workLine(t, work, ctx);
  const progress = workPlanProgress(work);
  const share = useMutation({
    mutationFn: () => api.issues.share(org.id, issue.id),
    onSuccess: () => {
      toast.show(t("work.shared"));
      void qc.invalidateQueries({ queryKey: ["org", org.id, "issues"] });
    },
    onError: () => toast.show(t("work.shareFailed"), "error"),
  });
  const held = heldBack(issue, channels.data);
  const mayShare =
    work.requestedByUserId === me.user.id ||
    (issue.createdBy.type === "person" && issue.createdBy.id === me.user.id) ||
    can(org, "manage_agents");
  const focusId = work.question?.messageId ?? work.resultMessageId ?? work.anchorMessageId;
  const openConversation = () =>
    work.homeThreadId
      ? void navigate({
          to: "/org/$orgId/threads/$threadId",
          params: { orgId: org.id, threadId: work.homeThreadId },
          search: { m: focusId },
        })
      : void navigate({
          to: "/org/$orgId/c/$channelId",
          params: { orgId: org.id, channelId: work.channelId },
          search: { m: focusId },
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
            <WorkLineAction onClick={openConversation}>{t("work.chat.seeInChat")}</WorkLineAction>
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
