import { dateFormat } from "@dougbot/i18n/format";
import type { TFunction } from "i18next";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useDougCentralActivity } from "../doug-central/queries";
import {
  type DougCentralActivity,
  type DougCentralDecision,
  type DougCentralWorkspace,
  delegateItems,
} from "./doug-central";
import {
  delegableKeys,
  delegateGroups,
  delegationError,
  dougCentralClientId,
  dueText,
  heroIndex,
  stillSelected,
  toggled,
} from "./doug-central-view";

export function useCentralTriage<D extends DougCentralDecision, W extends DougCentralWorkspace>(
  t: TFunction,
  locale: string,
  decisions: D[],
  workspaces: W[],
) {
  const [heroKey, setHeroKey] = useState<string | null>(null);
  const [batch, setBatch] = useState<ReadonlySet<string> | null>(null);
  const index = heroIndex(decisions, heroKey);
  const hero = decisions[index] ?? null;
  const queue = useMemo(() => decisions.filter((d) => d !== hero), [decisions, hero]);
  const byOrg = useMemo(() => new Map(workspaces.map((w) => [w.orgId, w])), [workspaces]);
  const eligible = useMemo(() => new Set(delegableKeys(decisions)), [decisions]);
  // Refreshes can remove a decision or leave it visible without the delegation action.
  useEffect(() => {
    setBatch((prev) => {
      if (!prev || !eligible.size) return null;
      const next = stillSelected(prev, eligible);
      return next.size === prev.size ? prev : next;
    });
  }, [eligible]);
  const selecting = batch !== null && eligible.size > 0;
  const toggle = useCallback((key: string) => setBatch((prev) => (prev ? toggled(prev, key) : prev)), []);
  const delegable = batch?.size ? decisions.filter((d) => batch.has(d.key) && eligible.has(d.key)) : [];
  return {
    hero,
    index,
    setHeroKey,
    queue,
    byOrg,
    eligible,
    delegable,
    selecting,
    row: (d: D) => ({
      d,
      w: byOrg.get(d.orgId),
      checked: batch?.has(d.key),
      disabled: selecting && !eligible.has(d.key),
      onPress: selecting ? toggle : setHeroKey,
      ...(d.dueAt ? dueText(t, locale, d.dueAt) : null),
    }),
    selectAll: () => setBatch(eligible),
    startSelecting: () => setBatch(new Set()),
    stopSelecting: useCallback(() => setBatch(null), []),
  };
}

/** Keep the instruction attached to the exact batch that was opened, even if a revoked action later returns. */
export function useDelegation(
  t: TFunction,
  decisions: DougCentralDecision[] | null,
  eligible: ReadonlySet<string>,
  workspaces: DougCentralWorkspace[],
  words: string,
) {
  const [revoked, setRevoked] = useState<DougCentralDecision[] | null>(null);
  const stale = decisions?.some((d) => !eligible.has(d.key));
  useEffect(() => {
    if (stale || !decisions) setRevoked(decisions);
  }, [decisions, stale]);
  const clientId = useMemo(() => (decisions ? dougCentralClientId() : ""), [decisions]);
  const batch = useMemo(
    () => ({
      groups: delegateGroups(decisions ?? [], workspaces),
      items: delegateItems(decisions ?? []),
    }),
    [decisions, workspaces],
  );
  const error =
    decisions && (stale || revoked === decisions)
      ? t("errors.dougCentral.decisionNotFound")
      : delegationError(t, batch.items.length, batch.groups.length, words);
  return { ...batch, clientId, error };
}

export type ActivityTab = "inProgress" | "done";

/** Parse each timestamp once. Stable ties retain the order of the server's workspace lists. */
export function activityView(
  data: DougCentralActivity | undefined,
  tab: ActivityTab,
  workspaces: DougCentralWorkspace[],
) {
  const byOrg = new Map(workspaces.map((w) => [w.orgId, w]));
  const all = data?.workspaces ?? [];
  const rows = all.flatMap((a) => a[tab].map((task) => ({ task, w: byOrg.get(a.orgId), at: Date.parse(task.at) })));
  rows.sort((a, b) => b.at - a.at);
  return { byOrg, rows, hidden: tab === "inProgress" ? all.filter((a) => a.hidden > 0) : [] };
}

export function useCentralActivity(tab: ActivityTab, workspaces: DougCentralWorkspace[], locale: string, t: TFunction) {
  const activity = useDougCentralActivity(true);
  const view = useMemo(() => activityView(activity.data, tab, workspaces), [activity.data, tab, workspaces]);
  const clock = dateFormat(locale, { hour: "numeric", minute: "2-digit" });
  return {
    ...view,
    isPending: activity.isPending,
    failed: activity.isError && !activity.data,
    words: ({ task, at }: (typeof view.rows)[number]) => ({
      title: task.label?.trim() || task.routine || t("dougCentral.triage.activity.unnamed"),
      time: clock.format(new Date(at)),
      details: [
        task.agent?.name,
        task.routine ? t("dougCentral.triage.activity.routine") : null,
        task.background ? t("dougCentral.triage.activity.background") : null,
        task.betweenAgents ? t("dougCentral.triage.activity.betweenAgents") : null,
      ]
        .filter(Boolean)
        .join(" · "),
    }),
  };
}
