import { type ActivityTab, useCentralActivity } from "@dougbot/client/lib/central-triage";
import type { DougCentralTask } from "@dougbot/client/lib/doug-central";
import { DougTileLogo, Icon, Skeleton } from "@dougbot/ui";
import { useNavigate } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import type { CentralWorkspace } from "./model";

export type { ActivityTab };

/**
 * "Em andamento" and "Concluídas": each workspace's task manager as the person sees it (ADR 0128), every task with its
 * Doug's color and its workspace, opening its conversation there. What they may not see is a count, never what.
 */
export function ActivityList({ tab, workspaces }: { tab: ActivityTab; workspaces: CentralWorkspace[] }) {
  const { t, i18n } = useTranslation();
  const { isPending, failed, byOrg, rows, hidden, words } = useCentralActivity(tab, workspaces, i18n.language, t);
  const navigate = useNavigate();
  if (isPending)
    return (
      <div className="dgc-activity" aria-busy="true">
        <Skeleton height={56} />
        <Skeleton height={56} />
      </div>
    );
  if (failed || (rows.length === 0 && hidden.length === 0))
    return (
      <p className="dgc-activity__empty">
        {failed
          ? t("dougCentral.loadFailed")
          : tab === "inProgress"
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
        {rows.map((row) => {
          const { task, w } = row;
          const { title, time, details } = words(row);
          return (
            <li key={`${task.orgId}:${task.runId}`}>
              <button
                type="button"
                className="dgc-item vd-card"
                disabled={task.betweenAgents}
                onClick={() => open(task)}
              >
                <span className="dgc-item__swatch" aria-hidden="true">
                  <DougTileLogo color={w?.color ?? "green"} size={24} live={tab === "inProgress"} />
                </span>
                <span className="dgc-item__text">
                  <b>{title}</b>
                  <small>
                    <span className="dgc-ws">{w?.name ?? ""}</span>
                    {details && ` · ${details}`}
                  </small>
                </span>
                <span className="dgc-item__end">
                  <time className="dgc-item__time" dateTime={task.at}>
                    {time}
                  </time>
                  <Icon name="chevronRight" size={16} />
                </span>
              </button>
            </li>
          );
        })}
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
