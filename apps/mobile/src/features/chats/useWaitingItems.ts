import { useMissionList } from "@dougbot/client";
import { approvalTitle } from "@dougbot/client/lib/approval-words";
import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { useBootSettled, useOrgId } from "../shared/hooks";
import { MISSIONS_WAITING_QUERY, useWaitingApprovals, useWaitingNotifications } from "../shared/queries";
import { missionsWaiting, openQuestions } from "./logic";
import { type WaitingItem, waitingItems } from "./waiting";

const EMPTY_WAITING: WaitingItem[] = [];

/**
 * Everything waiting on you, in Atividade's order (requests, missions, questions): what the tab's badge counts and
 * an agent's row on Conversas says. A request's title is in words ("Salvar um rascunho de resposta para…", "Ver
 * stack trace do evento"), never the tool's raw name.
 */
export function useWaitingItems(): { items: WaitingItem[]; refetch: () => Promise<unknown> } {
  const { t } = useTranslation();
  const orgId = useOrgId();
  const booted = useBootSettled(orgId);
  const approvals = useWaitingApprovals();
  const missions = useMissionList(orgId, MISSIONS_WAITING_QUERY, booted);
  const inbox = useWaitingNotifications(orgId, booted);
  const items = useMemo(() => {
    const next = waitingItems({
      approvals: approvals.map((a) => ({ ...a, title: approvalTitle(t, a) })),
      missions: missionsWaiting(missions.data?.missions ?? []),
      questions: openQuestions(inbox.data?.pages.flatMap((p) => p.items) ?? []),
    });
    return next.length === 0 ? EMPTY_WAITING : next;
  }, [approvals, missions.data, inbox.data, t]);
  return { items, refetch: () => Promise.allSettled([missions.refetch(), inbox.refetch()]) };
}
