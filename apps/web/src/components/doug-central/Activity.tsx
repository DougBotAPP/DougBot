import { useDougCentralActivity } from "@dougbot/client";
import type { DougCentralTask } from "@dougbot/client/lib/doug-central";
import { DougTileLogo, Icon, Skeleton } from "@dougbot/ui";
import { useNavigate } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { cachedDateTimeFormat } from "@/lib/intl";
import type { CentralWorkspace } from "./model";

export type ActivityTab = "inProgress" | "done";

/**
 * "Em andamento" and "Concluídas": each workspace's task manager as the person sees it (ADR 0128), every task with its
 * Doug's color and its workspace, opening its conversation there. What they may not see is a count, never what.
 */
export function ActivityList({ tab, workspaces }: { tab: ActivityTab; workspaces: CentralWorkspace[] }) {
  const { t, i18n } = useTranslation();
  const activity = useDougCentralActivity(true);
  const navigate = useNavigate();
  if (activity.isPending)
    return (
      <div className="dgc-activity" aria-busy="true">
        <Skeleton height={56} />
        <Skeleton height={56} />
      </div>
    );
  const byOrg = new Map(workspaces.map((w) => [w.orgId, w]));
  const rows = (activity.data?.workspaces ?? []).flatMap((a) =>
    (tab === "inProgress" ? a.inProgress : a.done).map((task) => ({ task, w: byOrg.get(a.orgId) })),
  );
  rows.sort((a, b) => Date.parse(b.task.at) - Date.parse(a.task.at));
  const hidden = (activity.data?.workspaces ?? []).filter((a) => a.hidden > 0 && tab === "inProgress");
  const time = cachedDateTimeFormat(i18n.language, "hm-num", { hour: "numeric", minute: "2-digit" });
  if (rows.length === 0 && hidden.length === 0)
    return (
      <p className="dgc-activity__empty">
        {tab === "inProgress"
          ? t("dougCentral.triage.activity.emptyInProgress")
          : t("dougCentral.triage.activity.emptyDone")}
      </p>
    );
  const open = (task: DougCentralTask) =>
    void navigate({
      to: "/org/$orgId/c/$channelId",
      params: { orgId: task.orgId, channelId: task.channelId },
      search: task.threadId ? { thread: task.threadId } : {},
    });
  return (
    <div className="dgc-activity">
      <ul className="dgc-queue">
        {rows.map(({ task, w }) => (
          <li key={`${task.orgId}:${task.runId}`}>
            <button type="button" className="dgc-item vd-card" onClick={() => open(task)}>
              <span className="dgc-item__swatch" aria-hidden="true">
                <DougTileLogo color={w?.color ?? "green"} size={24} live={tab === "inProgress"} />
              </span>
              <span className="dgc-item__text">
                <b>{task.label?.trim() || task.routine || t("dougCentral.triage.activity.unnamed")}</b>
                <small>
                  <span className="dgc-ws">{w?.name ?? ""}</span>
                  {[
                    task.agent?.name,
                    task.routine ? t("dougCentral.triage.activity.routine") : null,
                    task.background ? t("dougCentral.triage.activity.background") : null,
                    task.betweenAgents ? t("dougCentral.triage.activity.betweenAgents") : null,
                  ]
                    .filter(Boolean)
                    .map((part) => ` · ${part}`)
                    .join("")}
                </small>
              </span>
              <span className="dgc-item__end">
                <time className="dgc-item__time" dateTime={task.at}>
                  {time.format(new Date(task.at))}
                </time>
                <Icon name="chevronRight" size={16} />
              </span>
            </button>
          </li>
        ))}
      </ul>
      {hidden.map((a) => (
        <p key={a.orgId} className="dgc-hint">
          <span className="dgc-ws">{byOrg.get(a.orgId)?.name ?? ""}</span>
          {" · "}
          {t("dougCentral.triage.activity.hidden", { count: a.hidden })}
        </p>
      ))}
    </div>
  );
}
