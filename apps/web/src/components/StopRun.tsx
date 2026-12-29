import type { LiveRun, Message } from "@dougbot/client";
import { ApiError, continuedRunIdOf, keys, useContinuedRun, workingSinceOf } from "@dougbot/client";
import { activityVerb, toolActivity } from "@dougbot/client/lib/activity";
import { managesAgent } from "@dougbot/client/lib/audience";
import { errorText } from "@dougbot/client/lib/errors";
import { agentGrammar } from "@dougbot/client/lib/grammar";
import { playSound } from "@dougbot/client/lib/sounds";
import { PixelStop } from "@dougbot/ui";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { TFunction } from "i18next";
import { createContext } from "react";
import { useTranslation } from "react-i18next";
import { useApi } from "@/api/context";
import { useOrg } from "@/components/org-context";
import { useDirectory } from "@/hooks/useDirectory";
import { useToast } from "@/lib/toast";
import { useLiveSlice, useLiveStore } from "@/realtime/live-context";

/** Still working (thinking, writing or running a tool), not stopped yet. */
export const isStoppable = (r: LiveRun) =>
  !r.provisional && (r.status === "thinking" || r.status === "queued" || r.status === "running");

/** The runs whose stop the conversation's composer already shows (none when no composer has a stop here). */
export const ComposerStopContext = createContext<readonly string[]>([]);

/** Whether this conversation shows a long work's own Stop (false in an archived or read-only panel thread). */
export const WorkStopAllowedContext = createContext(true);

/** Work run ids whose Stop the conversation's active work strip already shows (the anchor line hides its duplicate). */
export const WorkStripStopContext = createContext<readonly string[]>([]);

/** What decides who may stop (or continue) a run: its agent and the message that started it. */
type RunOwner = Pick<LiveRun, "agentId" | "channelId"> & {
  threadId?: string | null;
  triggerMessageId?: string | null;
  before?: string | null;
  byUserId?: string | null;
};

/**
 * "Parar" for a run: who may press it (the person whose message started it,
 * the agent's owner, who manages it) and the stop itself. Stopping is immediate (no
 * confirmation): what the agent did stays, and "Continuar" picks it up again.
 */
export function useStopRun() {
  const { t } = useTranslation();
  const { org, me } = useOrg();
  const api = useApi();
  const qc = useQueryClient();
  const live = useLiveStore();
  const toast = useToast();
  const dir = useDirectory(org.id);
  const stop = useMutation({
    mutationFn: (runId: string) => api.agents.cancelRun(org.id, runId),
    meta: { silent: true },
    onMutate: (runId) => live.stopping(runId, me.user.id),
    onError: (err, runId) => {
      // 409 `run_finished`: it ended on its own meanwhile; its message is on the way (or already here).
      if (err instanceof ApiError && err.status === 409) {
        const r = live.get().streams.runs[runId];
        live.dismiss(runId);
        if (r) void qc.invalidateQueries({ queryKey: keys.messages(org.id, r.channelId) });
        return;
      }
      live.unstopping(runId);
      toast.show(errorText(t, err), "error");
    },
  });
  const startedByMe = (r: RunOwner) => {
    if (r.byUserId && r.byUserId === me.user.id) return true;
    const targetId = r.triggerMessageId ?? r.threadId;
    if (!targetId) return false;
    const main = qc.getQueryData<Message[]>(keys.messages(org.id, r.channelId)) ?? [];
    const older = qc.getQueryData<{ pages: Message[] }>(keys.olderPages(org.id, r.channelId))?.pages ?? [];
    const thread = r.threadId ? (qc.getQueryData<Message[]>(keys.thread(org.id, r.channelId, r.threadId)) ?? []) : [];
    const root =
      main.find((m) => m.id === targetId) ??
      older.find((m) => m.id === targetId) ??
      thread.find((m) => m.id === targetId);
    return root?.author.type === "person" && root.author.id === me.user.id;
  };
  const canStop = (r: RunOwner) => {
    const agent = dir.agentById.get(r.agentId);
    return managesAgent(agent) || agent?.ownerUserId === me.user.id || startedByMe(r);
  };
  return {
    canStop,
    stop: (r: Pick<LiveRun, "runId">) => {
      playSound("stop");
      stop.mutate(r.runId);
    },
  };
}

/**
 * "Continuar" under a stopped answer: a new run of the same agent picks up
 * from where it stopped. The button goes away for everyone once it is
 * continued (`run.continued`, or `meta.canceled.continuedRunId` on reload).
 */
export function useContinueRun() {
  const { t } = useTranslation();
  const { org } = useOrg();
  const api = useApi();
  const live = useLiveStore();
  const toast = useToast();
  return useMutation({
    mutationFn: (runId: string) => api.agents.continueRun(org.id, runId),
    onSuccess: (out, runId) => live.continued(runId, out.runId),
    onError: (err, runId) => {
      // 409: already continued (by someone else) or the agent is busy here: the button has no job left.
      if (err instanceof ApiError && err.status === 409) live.continued(runId, null);
      toast.show(errorText(t, err), "error");
    },
  });
}

/** This stopped run was already continued (here, by someone else, or before a reload). */
export function useWasContinued(runId: string | null | undefined, message?: Pick<Message, "id" | "meta">) {
  const here = useLiveSlice("continued", (c) => (runId ? c[runId] : undefined));
  const heard = useContinuedRun(message?.id ?? "");
  return here !== undefined || Boolean(heard) || Boolean(message && continuedRunIdOf(message));
}

/** "rodando código há 2 min", "escrevendo a resposta", "pensando há 1 min". */
export function runContext(t: TFunction, run: LiveRun, now = Date.now()) {
  const ago = (since: number | undefined) => {
    const min = Math.floor((now - (since ?? now)) / 60_000);
    return min < 1 ? t("run.ctx.lessThanMin") : t("run.ctx.minutes", { count: min });
  };
  const work = run.work;
  let call: NonNullable<LiveRun["work"]>[number] | undefined;
  if (work) {
    for (let i = work.length - 1; i >= 0; i--) {
      const w = work[i];
      if (w && w.kind === "call" && w.running) {
        call = w;
        break;
      }
    }
  }
  if (call?.kind === "call") {
    const doing = toolActivity(call.tool, call.connector, call.detail, call);
    return call.code || doing.kind === "runningCode"
      ? t("run.ctx.code", { time: ago(call.since) })
      : t("run.ctx.tool", { doing: activityVerb(t, doing), time: ago(call.since) });
  }
  if (run.status === "running") return t("run.ctx.writing");
  return t("run.ctx.thinking", { time: ago(workingSinceOf(run)) });
}

/**
 * The small "Parar" (a pixel stop square; a danger tint only on hover). A
 * click stops right away; it spins with "Parando…" until the server says so.
 * The chat stops from its composer too; this one sits on a run's row and bar.
 */
export function StopControl({
  stopping = false,
  label,
  stoppingLabel,
  title,
  onStop,
  place,
}: {
  stopping?: boolean;
  label: string;
  stoppingLabel?: string;
  title?: string;
  onStop: () => void;
  place?: string;
}) {
  return (
    <span className="stop-run-wrap" data-place={place}>
      <button
        type="button"
        className="stop-run"
        title={title ?? label}
        aria-label={stopping ? (stoppingLabel ?? label) : label}
        disabled={stopping}
        data-stopping={stopping || undefined}
        onClick={onStop}
      >
        <PixelStop size={13} animated={!stopping} dim={stopping} />
      </button>
      {stopping && stoppingLabel && (
        <span className="stop-run__label small muted" aria-hidden="true">
          {stoppingLabel}
        </span>
      )}
    </span>
  );
}

export function StopButton({
  run,
  onStop,
  place = "calm",
}: {
  run: LiveRun;
  onStop: (r: LiveRun) => void;
  place?: string;
}) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const dir = useDirectory(org.id);
  const agentName = dir.agentById.get(run.agentId)?.name ?? t("channel.unknownAgent");
  const label = t("run.stopAgent", agentGrammar(agentName));
  return (
    <StopControl
      stopping={Boolean(run.stopping)}
      label={label}
      stoppingLabel={t("run.stopping")}
      title={label}
      onStop={() => onStop(run)}
      place={place}
    />
  );
}
