import type { Team } from "@dougbot/client";
import { useAgentStatuses, useAiStatus, useTaskManager } from "@dougbot/client";
import { durationText } from "@dougbot/client/lib/computer-queue";
import { shownName } from "@dougbot/client/lib/shown-name";
import { endedText } from "@dougbot/client/lib/task-manager";
import { deskTitle, type OfficeFilter, officeDesks, officeList } from "@dougbot/client/lib/team-office";
import { Button, cx, EmptyState, Icon, SearchField, Segmented, Toolbar } from "@dougbot/ui";
import { lazy, Suspense, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { ErrorState, LoadingCards } from "@/components/Loading";
import { useOrg } from "@/components/org-context";
import { useNow } from "@/hooks/useNow";
import { OfficeAction, OfficeAgent, OfficeBadge, OfficeTime } from "./OfficeBits";
import { OfficeMonitor } from "./OfficeMonitor";
import "./office.css";

const LazyOfficePanel = lazy(() => import("./OfficePanel").then((m) => ({ default: m.OfficePanel })));

export function TeamOffice({ team }: { team: Team }) {
  const { org, me } = useOrg();
  const { t } = useTranslation();
  const manager = useTaskManager(org.id);
  const statuses = useAgentStatuses(org.id);
  const ai = useAiStatus(org.id, true, 30_000);
  const [filter, setFilter] = useState<OfficeFilter>("all");
  const [layout, setLayout] = useState<"grid" | "list">("grid");
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<string | null>(null);
  const now = useNow(10_000);
  const desks = useMemo(
    () => (manager.data ? officeDesks(team.agents, manager.data, statuses.data ?? [], ai.data) : []),
    [team.agents, manager.data, statuses.data, ai.data],
  );
  if (manager.isError || (statuses.isError && !statuses.data)) {
    const failed = manager.isError ? manager : statuses;
    return <ErrorState error={failed.error} onRetry={() => void failed.refetch()} />;
  }
  if (manager.isLoading || statuses.isLoading) return <LoadingCards count={3} />;
  if (!manager.data) return <ErrorState onRetry={() => void manager.refetch()} />;
  const { shown, options } = officeList(t, desks, query, filter);
  const focus = desks.find((d) => d.agent.id === selected);
  const reset = () => {
    setQuery("");
    setFilter("all");
  };
  const activity = manager.data.activity;
  const stale = manager.isPaused || statuses.isPaused || statuses.isError;
  return (
    <div className="office">
      <Toolbar
        search={
          <SearchField
            value={query}
            aria-label={t("teamOffice.search")}
            placeholder={t("teamOffice.search")}
            onChange={(e) => {
              setQuery(e.currentTarget.value);
              setSelected(null);
            }}
            onClear={() => setQuery("")}
            clearLabel={t("teamOffice.clear")}
          />
        }
        actions={
          <Segmented
            value={layout}
            onValueChange={setLayout}
            label={t("teamOffice.layout")}
            options={(["grid", "list"] as const).map((k) => ({
              value: k,
              label: <Icon name={k} label={t(`teamOffice.${k}`)} />,
              title: t(`teamOffice.${k}`),
            }))}
          />
        }
      >
        <Segmented
          label={t("taskManager.columns.state")}
          value={filter}
          onValueChange={(value) => {
            setFilter(value);
            setSelected(null);
          }}
          options={options.map(({ key, label, count }) => ({ value: key, label, hint: count }))}
        />
      </Toolbar>
      {stale && (
        <div role="status" className="ac-iconline">
          <Icon name="alert" size={16} />
          {t("teamOffice.stale")}
        </div>
      )}
      <div className="office__body">
        <div className="office__floor">
          {!shown.length && (
            <EmptyState
              title={t("teamOffice.noResults")}
              actions={<Button onClick={reset}>{t("teamOffice.clear")}</Button>}
            />
          )}
          <div className="office__desks">
            {shown.map((d) => {
              const tile = layout === "grid" && d.state === "running" && !!d.lead && !stale && !d.hidden;
              const id = d.agent.id;
              return (
                <article
                  className={cx("ac-card", "office-desk", tile ? "office-desk--tile" : "office-desk--row")}
                  key={id}
                  data-selected={id === selected || undefined}
                >
                  <OfficeAgent desk={d} />
                  <OfficeBadge state={d.state} />
                  {tile && <OfficeMonitor paused={!!focus} agentId={id} activity={activity} now={now} working />}
                  <div className="office-desk__text">
                    <button
                      type="button"
                      className="office-desk__open"
                      aria-expanded={id === selected}
                      aria-label={[
                        t("taskManager.agentTasks", { name: shownName(d.agent.name) }),
                        deskTitle(t, d),
                      ].join(" · ")}
                      onClick={() => setSelected(id === selected ? null : id)}
                    >
                      {deskTitle(t, d)}
                    </button>
                    {d.lead && <OfficeAction task={d.lead} now={now} />}
                    {d.state === "free" && d.last && (
                      <span>
                        {t("teamOffice.last")} · {endedText(t, d.last, me.user.id)}
                      </span>
                    )}
                  </div>
                  <div className="office-desk__foot">
                    <div className="office-desk__metrics">
                      {d.lead && <OfficeTime task={d.lead} now={now} />}
                      {!d.lead && d.state === "free" && d.status?.activeAt && (
                        <span>
                          {t("teamOffice.since", {
                            time: durationText(t, Math.max(0, now - Date.parse(d.status.activeAt))),
                          })}
                        </span>
                      )}
                      {d.lead?.plan && d.lead.plan.total > 0 && (
                        <span className="office-count">
                          <Icon name="list" size={14} />
                          {t("teamOffice.plan", d.lead.plan)}
                        </span>
                      )}
                      {d.tasks.length > 1 && <b>{t("teamOffice.more", { count: d.tasks.length - 1 })}</b>}
                      {d.review && d.review !== d.lead && <b>{t("taskManager.state.ok")}</b>}
                    </div>
                    <Icon name="chevronRight" size={16} />
                  </div>
                </article>
              );
            })}
          </div>
        </div>
        {focus && (
          <Suspense fallback={null}>
            <LazyOfficePanel
              desk={focus}
              shown={shown}
              now={now}
              stale={stale}
              activity={activity}
              select={setSelected}
              onClose={() => setSelected(null)}
            />
          </Suspense>
        )}
      </div>
    </div>
  );
}
