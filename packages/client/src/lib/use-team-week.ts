import type { TFunction } from "i18next";
import { useRef, useState } from "react";
import { useChannels } from "../api/core-queries";
import { useApprovals } from "../api/feature-queries";
import { useActOnTeamWeek, useCardProposals, useDecideProposal, useModelLabel, useWaitingOnMe } from "../api/queries";
import type { Agent, Message } from "../api/types";
import { channelById } from "./channel-refs";
import { clockAt, formatUsd, joinNames } from "./format";
import { rightHandOf } from "./right-hand-id";
import {
  appliesInBulk,
  pendingApproval,
  skipsAlone,
  type TeamWeekCard,
  type TeamWeekNames,
  type TeamWeekPlace,
  type TeamWeekRow,
  teamWeekDoneText,
  teamWeekRowData,
  teamWeekRowMessage,
  teamWeekRowPlace,
  teamWeekRowText,
  waitingNowOf,
  withWaitingNow,
} from "./team-week";

type Place = TeamWeekPlace | { to: "approval"; id: string };
type Work = "bulk" | "dismiss" | { id: string; skip: boolean };

// Two presses can arrive before React renders the disabled button.
function useTeamWeekActions(failed: (error: unknown) => void) {
  const locked = useRef(false);
  const [work, setWork] = useState<Work>();
  const run = async (job: Work, perform: () => Promise<unknown>) => {
    if (locked.current) return;
    locked.current = true;
    setWork(job);
    try {
      await perform();
    } catch (e) {
      failed(e);
    } finally {
      locked.current = false;
      setWork(undefined);
    }
  };
  return { run, work };
}

export function useTeamWeek({
  orgId,
  dir,
  message,
  card,
  t,
  locale,
  decisions,
  go,
  failed,
}: {
  orgId: string;
  dir: { agents: readonly Agent[]; anyAgent: (id: string) => { name: string; handle?: string | null } | undefined };
  message: Message;
  card: TeamWeekCard;
  t: TFunction;
  locale: string;
  decisions: number | null;
  go: (place: Place) => void | Promise<void>;
  failed: (error: unknown) => void;
}) {
  const channels = useChannels(orgId).data;
  const model = useModelLabel();
  const names: TeamWeekNames = {
    agent: (id) => (id ? dir.anyAgent(id)?.name : undefined) ?? t("channel.unknownAgent"),
    handle: (id) => (id ? (dir.anyAgent(id)?.handle ?? null) : null),
    channel: (id) => channelById(channels, id)?.name ?? "…",
    usd: (n) => formatUsd(locale, Math.round(n / 1e9)),
    join: (list) => joinNames(list, t),
    since: (iso) => (Number.isFinite(Date.parse(iso)) ? clockAt(locale, iso) : "…"),
    model: (id) => model(id) ?? id,
  };
  const proposals = useCardProposals(orgId, card.proposalIds);
  const approvals = useApprovals(orgId).data;
  const waiting = useWaitingOnMe(orgId).data?.items;
  const decide = useDecideProposal(orgId);
  const act = useActOnTeamWeek(orgId);
  const { run, work } = useTeamWeekActions(failed);
  const messageId = message.id;
  const apply = async (row: TeamWeekRow) => {
    const place = teamWeekRowPlace(row);
    if (place) await go(place);
    else if (row.kind === "approvals") {
      const id = pendingApproval(row.approvalIds, approvals) ?? row.approvalIds[0];
      if (id !== undefined) await go({ to: "approval", id });
    } else if ("proposalId" in row) await decide.mutateAsync({ id: row.proposalId, decision: "accept" });
    else await act.mutateAsync({ messageId, act: { rowId: row.id, text: teamWeekRowMessage(t, row, names) } });
  };
  const waitingNow = waitingNowOf(card, message.createdAt, decisions);
  const lodi = rightHandOf(dir.agents)?.name ?? "Lodi";
  const rows = withWaitingNow(card.rows, waitingNow).map((row) => {
    const active = typeof work === "object" && work.id === row.id;
    return {
      row,
      message,
      ...teamWeekRowData(card, row, { proposals, approvals, waiting }),
      ...teamWeekRowText(t, locale, row, names),
      doneText: teamWeekDoneText(t, row, lodi),
      busy: work !== undefined && !active,
      pending: active && !work.skip,
      skipping: active && work.skip,
      onApply: () => run({ id: row.id, skip: false }, () => apply(row)),
      onSkip: skipsAlone(row)
        ? () =>
            run({ id: row.id, skip: true }, () => act.mutateAsync({ messageId, act: { rowId: row.id, skip: true } }))
        : undefined,
    };
  });
  const open = rows.filter((r) => r.state === "open");
  const bulk = open.filter((r) => appliesInBulk(r.row));
  const suggested = open.filter((r) => !teamWeekRowPlace(r.row));
  const applyAll = () =>
    run("bulk", async () => {
      for (const r of bulk) await apply(r.row);
    });
  const dismiss = () => run("dismiss", () => act.mutateAsync({ messageId, act: { dismiss: true } }));
  return {
    names,
    rows,
    waitingNow,
    open,
    bulk,
    suggested,
    applyAll,
    dismiss,
    applying: work === "bulk",
    dismissing: work === "dismiss",
    busy: work !== undefined,
    dismissed: !!card.dismissedAt,
    stats: card.stats,
  };
}

export type TeamWeekFix = ReturnType<typeof useTeamWeek>["rows"][number];
