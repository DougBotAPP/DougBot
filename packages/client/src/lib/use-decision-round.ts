import { useQueryClient } from "@tanstack/react-query";
import type { TFunction } from "i18next";
import { useMemo, useRef, useState } from "react";
import { useApprovals, useApprovalsDeciding, useCalendar } from "../api/feature-queries";
import { ApiError } from "../api/http";
import { keys } from "../api/keys";
import { dropNotification, useNotificationReply, useNotifications, useWorkingRuns } from "../api/queries";
import type { AgentQuestion } from "../api/types";
import { approvalTitle } from "./approval-words";
import { addDays, startOfDay } from "./calendar";
import { meetingSoon, planRound, quickDecisions, ROUND_TIMES, type RoundTime } from "./decision-round";
import { errorText } from "./errors";
import { formatTime } from "./format";
import { agentGrammar } from "./grammar";
import { allItems } from "./notifications";
import { shownName } from "./shown-name";

type Session = ReturnType<typeof planRound> & {
  waiting: number;
  later: string[];
  answered: { key: string; agentId: string; title: string; answer: string }[];
  stopped: boolean;
};

export function useDecisionRound(
  orgId: string,
  userId: string,
  now: number,
  onAnswer?: (question: AgentQuestion) => void,
) {
  const inbox = useNotifications(orgId, "waiting");
  const approvals = useApprovals(orgId);
  const notices = useMemo(() => allItems(inbox.data), [inbox.data]);
  const runs = useWorkingRuns(
    orgId,
    notices.some((item) => item.kind === "agent_question" || item.kind === "approval"),
  );
  const available = useMemo(() => {
    if (inbox.isPlaceholderData || inbox.isError) return [];
    return quickDecisions(notices, approvals.isError ? [] : (approvals.data ?? []), runs.data ?? [], now);
  }, [inbox.isPlaceholderData, inbox.isError, notices, approvals.data, approvals.isError, runs.data, now]);
  const day = startOfDay(new Date(now));
  const margin = 5 * 60_000;
  const calendar = useCalendar(
    orgId,
    new Date(day.getTime() - margin).toISOString(),
    new Date(addDays(day, 1).getTime() + margin).toISOString(),
    available.length > 0,
  );
  const meeting =
    !calendar.isPlaceholderData && !calendar.isError ? meetingSoon(calendar.data?.events ?? [], userId, now) : null;
  const [session, setSession] = useState<Session | null>(null);
  const reply = useNotificationReply(orgId);
  const sending = useRef(false);
  const cache = useQueryClient();
  const planned = session?.keys ?? [];
  const approvalIds = planned.flatMap((key) => (key.startsWith("approval:") ? [key.slice("approval:".length)] : []));
  const deciding = useApprovalsDeciding(orgId, approvalIds);
  const failed = inbox.isError ? inbox : approvalIds.length && approvals.isError ? approvals : null;
  const busy = reply.isPending || deciding;
  const byKey = new Map(available.map((item) => [item.key, item]));
  const answeredKeys = new Set(session?.answered.map((item) => item.key));
  const pending = planned.filter((key) => byKey.has(key) && !answeredKeys.has(key));
  const pendingSet = new Set(pending);
  const later = session?.later.filter((key) => pendingSet.has(key)) ?? [];
  const laterSet = new Set(later);
  const next = pending.find((key) => !laterSet.has(key));
  const current = next && !session?.stopped && !failed ? byKey.get(next) : undefined;
  const plannedSet = new Set(planned);
  const confirmed = (approvals.data ?? []).filter(
    (item) =>
      (item.status === "approved" || item.status === "refused") &&
      item.decidedByUserId === userId &&
      plannedSet.has(`approval:${item.id}`),
  );
  const answered = (session?.answered.length ?? 0) + confirmed.length;
  const position = next ? planned.indexOf(next) + 1 : planned.length;
  const start = (budget: RoundTime = 90) => {
    if (busy) return;
    reply.reset();
    setSession({
      ...planRound(available, budget),
      waiting: Math.max(notices.length, inbox.data?.pages[0]?.counts.waiting ?? 0),
      later: [],
      answered: [],
      stopped: false,
    });
  };
  const answer = (choice: string) => {
    if (busy || sending.current || current?.kind !== "question" || !current.choices.includes(choice)) return;
    sending.current = true;
    reply.mutate(
      { target: { kind: "question", questionId: current.questionId }, text: choice, choice: true },
      {
        onSuccess: (result) => {
          if (result.kind !== "question") return;
          const answer = result.question.answer ?? choice;
          const receipt = { key: current.key, agentId: current.agentId, title: current.text, answer };
          setSession((previous) => previous && { ...previous, answered: [...previous.answered, receipt] });
          dropNotification(cache, orgId, current.notice.id);
          void cache.invalidateQueries({ queryKey: keys.waiting(orgId) });
          onAnswer?.({ ...result.question, answer });
        },
        onError: () => void inbox.refetch(),
        onSettled: () => {
          sending.current = false;
        },
      },
    );
  };
  return {
    available: available.length > 0,
    meeting,
    session,
    start,
    current,
    position,
    answered,
    confirmed,
    busy,
    answer,
    left: pending.length,
    canGoBack: !failed && later.length > 0,
    canChangeTime:
      !failed &&
      (!planned.length || (!!current && position === 1)) &&
      !answered &&
      !later.length &&
      !session?.stopped &&
      !busy,
    loadError: failed?.error,
    retry: () => void failed?.refetch(),
    picking: reply.isPending ? reply.variables.text : null,
    error:
      reply.variables?.target.kind === "question" &&
      current?.kind === "question" &&
      reply.variables.target.questionId === current.questionId
        ? reply.error
        : null,
    skip: () => {
      if (!session || !current || busy) return;
      reply.reset();
      setSession({ ...session, later: [...later, current.key] });
    },
    back: () => {
      if (session && !busy) setSession({ ...session, later: later.slice(0, -1), stopped: false });
    },
    stop: () => {
      if (session && !busy) setSession({ ...session, stopped: true });
    },
    close: () => setSession(null),
  };
}

export function roundWords(
  t: TFunction,
  locale: string,
  round: ReturnType<typeof useDecisionRound>,
  nameOf: (id: string) => string | undefined,
) {
  const { session, position, current } = round;
  const total = session?.keys.length ?? 0;
  const name = current && shownName(nameOf(current.agentId) || t("channel.unknownAgent"));
  const partner = current?.forAgentId && nameOf(current.forAgentId);
  const helping = partner && t("chat.consultPanel.helping", agentGrammar(shownName(partner)));
  const duration = (seconds: number) =>
    seconds === 180 ? t("missions.span.m", { m: 3 }) : t("missions.span.s", { s: seconds });
  const receipts = (() => {
    if (!session || current) return [];
    const keyIndex = new Map<string, number>();
    for (let i = 0; i < session.keys.length; i++) {
      const k = session.keys[i] as string;
      if (!keyIndex.has(k)) keyIndex.set(k, i);
    }
    return [
      ...session.answered,
      ...round.confirmed.map((item) => ({
        key: `approval:${item.id}`,
        agentId: item.agentId,
        title: approvalTitle(t, item),
        answer: t(item.status === "approved" ? "approvals.status.approved" : "approvals.status.refused"),
      })),
    ].sort((first, second) => (keyIndex.get(first.key) ?? -1) - (keyIndex.get(second.key) ?? -1));
  })();
  return {
    receipts,
    error:
      round.error instanceof ApiError && round.error.status === 409
        ? t("question.alreadyAnswered")
        : round.error && errorText(t, round.error),
    meeting:
      round.meeting &&
      t("decisionsPage.quick.meeting", { time: formatTime(locale, new Date(round.meeting).toISOString()) }),
    who: [name, helping, current?.notice.source.label].filter(Boolean).join(" · "),
    times: ROUND_TIMES.map((seconds) => ({ key: String(seconds), label: duration(seconds) })),
    select: (key: string) => round.start(ROUND_TIMES.find((seconds) => String(seconds) === key)),
    selection: t("decisionsPage.quick.selection", { total, waiting: session?.waiting, agents: session?.agents }),
    progress: `${position} / ${total}`,
    estimate: current ? t("decisionsPage.quick.estimate", { time: duration(current.seconds) }) : "",
    summary: t("decisionsPage.quick.summary", { done: round.answered, left: round.left }),
  };
}
