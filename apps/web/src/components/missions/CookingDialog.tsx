import { useCookingChange, useCookingQueue, useIssueProjects, useMission, useStartCooking } from "@dougbot/client";
import { errorText } from "@dougbot/client/lib/errors";
import { executorName } from "@dougbot/client/lib/missions";
import {
  Button,
  Dialog,
  DialogBody,
  DialogFooter,
  Field,
  FormActions,
  GroupHeading,
  Locked,
  Segmented,
  Select,
} from "@dougbot/ui";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { ErrorState, LoadingList } from "@/components/Loading";
import { useOrg } from "@/components/org-context";
import { useDirectory } from "@/hooks/useDirectory";
import { useStreams } from "@/realtime/context";
import "./missions.css";

/** Mounted only while open. The server supplies the current user's eligible proposals in this workspace. */
export function CookingDialog({ initialProjectId, onClose }: { initialProjectId?: string; onClose: () => void }) {
  const { t, i18n } = useTranslation();
  const { org } = useOrg();
  const projects = useIssueProjects(org.id);
  const queue = useCookingQueue(org.id);
  const change = useCookingChange(org.id);
  const [projectId, setProjectId] = useState(initialProjectId ?? "");
  const [missionId, setMissionId] = useState("");
  const [tab, setTab] = useState<"queue" | "execution">("queue");
  const [selection, select] = useState<{ id: string; project: string } | null>(null);
  const start = useStartCooking(org.id);
  const all = projects.data?.projects ?? [];
  const active = all.filter((project) => !project.archived);
  const items = queue.data?.items ?? [];
  const candidates = queue.data?.candidates ?? [];
  const canAdd = active.some((p) => p.id === projectId) && candidates.some((m) => m.missionId === missionId);
  // Keep the queue's order within each project, even when successive entries belong to different projects.
  const groups = new Map<string, typeof items>();
  for (const item of items) {
    const group = groups.get(item.projectId);
    if (group) group.push(item);
    else groups.set(item.projectId, [item]);
  }
  const executions = queue.data?.executions ?? [];
  const selected = items.find((item) => item.missionId === selection?.id && item.projectId === selection?.project);
  const current = useMission(org.id, selected?.missionId);
  const directory = useDirectory(org.id);
  const m = current.data;
  const drafting = useStreams((st) =>
    Object.values(st.runs).some((r) => r.threadId === m?.threadId && r.agentId === m?.agentId && r.status !== "failed"),
  );
  const blocked =
    m?.role !== "owner" ||
    m.status !== "proposed" ||
    !m.canAct ||
    !m.machine?.online ||
    m.needsComputer ||
    !m.machine.executors.some((executor) => executor === m.executor) ||
    current.isError ||
    current.isFetching ||
    drafting ||
    m.plan.total < 1 ||
    m.plan.total > m.plan.items.filter((i) => i.status !== "dropped").length;
  const failed = projects.isError ? projects : queue.isError ? queue : null;
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !start.isPending) onClose();
      }}
      title={t("missions.cooking.title")}
      description={t("missions.cooking.description")}
      closeLabel={t("common.close")}
    >
      <Locked when={change.isPending || start.isPending}>
        <DialogBody>
          {failed ? (
            <ErrorState error={failed.error} onRetry={() => void failed.refetch()} />
          ) : !projects.data || !queue.data ? (
            <LoadingList count={2} avatar={false} />
          ) : (
            <>
              <Segmented
                block
                label={t("missions.cooking.title")}
                value={tab}
                onValueChange={(next: "queue" | "execution") => {
                  setTab(next);
                  select(null);
                  start.reset();
                }}
                options={[
                  { value: "queue", label: t("missions.cooking.queue"), count: items.length },
                  { value: "execution", label: t("missions.cooking.execution"), count: executions.length },
                ]}
              />
              {tab === "queue" ? (
                <>
                  <Field label={t("issues.projects.label")}>
                    <Select
                      value={projectId}
                      onValueChange={setProjectId}
                      options={active.map((p) => ({ value: p.id, label: p.name }))}
                      placeholder={
                        active.length ? t("missions.cooking.chooseProject") : t("missions.cooking.noProject")
                      }
                      disabled={!active.length || change.isPending}
                    />
                  </Field>
                  <Field label={t("missions.cooking.mission")}>
                    <Select
                      value={missionId}
                      onValueChange={setMissionId}
                      options={candidates.map((m) => ({ value: m.missionId, label: m.title }))}
                      placeholder={
                        candidates.length ? t("missions.cooking.chooseMission") : t("missions.cooking.noMission")
                      }
                      disabled={!candidates.length || change.isPending}
                    />
                  </Field>
                  <FormActions note={items.length ? undefined : t("missions.cooking.empty")}>
                    <Button
                      variant="primary"
                      icon="plus"
                      disabled={!canAdd || change.isPending}
                      onClick={() =>
                        change.mutate({ action: "add", missionId, projectId }, { onSuccess: () => setMissionId("") })
                      }
                    >
                      {t("missions.cooking.add")}
                    </Button>
                  </FormActions>
                  {change.isError && (
                    <p className="ac-field__error" role="alert">
                      {errorText(t, change.error, i18n.language)}
                    </p>
                  )}
                  {items.length > 0 && (
                    <div className="ac-groups">
                      {[...groups].map(([id, entries]) => {
                        const name = all.find((p) => p.id === id)?.name ?? t("missions.cooking.unavailableProject");
                        return (
                          <section key={id}>
                            <GroupHeading title={name} count={entries.length} />
                            <ol className="mi-cooking" aria-label={name}>
                              {entries.map((item) => {
                                const remove = t("missions.cooking.remove", { title: item.title });
                                return (
                                  <li key={item.missionId}>
                                    <div className="mi-cooking__row">
                                      <Link
                                        className="ac-link"
                                        to="/org/$orgId/threads/$threadId"
                                        params={{ orgId: org.id, threadId: item.threadId }}
                                        onClick={onClose}
                                      >
                                        {item.title}
                                      </Link>
                                      <Button
                                        iconOnly
                                        icon="close"
                                        variant="ghost"
                                        size="sm"
                                        aria-label={remove}
                                        title={remove}
                                        disabled={change.isPending}
                                        onClick={() => change.mutate({ action: "remove", missionId: item.missionId })}
                                      />
                                    </div>
                                  </li>
                                );
                              })}
                            </ol>
                          </section>
                        );
                      })}
                    </div>
                  )}
                </>
              ) : (
                <>
                  {start.isError && (
                    <p role="alert" className="ac-field__error">
                      {errorText(t, start.error, i18n.language)}
                    </p>
                  )}
                  {selected ? (
                    <section className="mi-cooking__review">
                      <GroupHeading
                        title={
                          active.find((p) => p.id === selected.projectId)?.name ??
                          t("missions.cooking.unavailableProject")
                        }
                      />
                      <Link
                        className="ac-link"
                        to="/org/$orgId/threads/$threadId"
                        params={{ orgId: org.id, threadId: selected.threadId }}
                        onClick={onClose}
                      >
                        {selected.title}
                      </Link>
                      {current.isError ? (
                        <ErrorState error={current.error} onRetry={() => void current.refetch()} />
                      ) : !m ? (
                        <LoadingList count={1} avatar={false} />
                      ) : (
                        <>
                          {m.goal !== m.title && <span>{m.goal}</span>}
                          <span>
                            {executorName(m.executor, directory.agentById.get(m.agentId)?.name ?? "")} ·{" "}
                            {m.machine?.name ?? t("missions.cooking.unavailable")}
                          </span>
                          <span>
                            {t("missions.cooking.folder")} ·{" "}
                            <bdi>{m.repoDir || t("missions.cooking.defaultFolder")}</bdi>
                          </span>
                          <span>
                            {t("missions.commandApproval.label")} · {t(`missions.commandApproval.${m.commandApproval}`)}
                          </span>
                          {m.plan.items.length ? (
                            <ol className="mi-cooking">
                              {m.plan.items
                                .filter((i) => i.status !== "dropped")
                                .map((i) => (
                                  <li key={i.id}>{i.title}</li>
                                ))}
                            </ol>
                          ) : (
                            <span>{t("missions.plan.waitPlan")}</span>
                          )}
                          <span>{blocked ? t("missions.cooking.blocked") : t("missions.cooking.effect")}</span>
                        </>
                      )}
                      <FormActions>
                        <Button
                          onClick={() => {
                            select(null);
                            start.reset();
                          }}
                        >
                          {t("common.cancel")}
                        </Button>
                        <Button
                          variant="primary"
                          loading={start.isPending}
                          disabled={
                            blocked ||
                            start.isPending ||
                            !active.some((p) => p.id === selected.projectId) ||
                            m?.title !== selected.title
                          }
                          onClick={() => {
                            if (blocked || !m?.machine) return;
                            start.mutate(
                              {
                                missionId: m.id,
                                review: {
                                  expectedRepoDir: m.repoDir,
                                  projectId: selected.projectId,
                                  agentId: m.agentId,
                                  machineId: m.machine.id,
                                  executor: m.executor,
                                  commandApproval: m.commandApproval,
                                  title: m.title,
                                  planVersion: m.plan.version,
                                },
                              },
                              { onSuccess: () => select(null) },
                            );
                          }}
                        >
                          {t("missions.cooking.start")}
                        </Button>
                      </FormActions>
                    </section>
                  ) : (
                    <div className="ac-groups">
                      {!items.length && !executions.length && <p>{t("missions.cooking.empty")}</p>}
                      {active.map((p) => {
                        const list = [
                          ...executions.filter((e) => e.projectId === p.id),
                          ...(groups.get(p.id) ?? []).map((item) => ({ ...item, status: "proposed" as const })),
                        ];
                        if (!list.length) return null;
                        return (
                          <section key={p.id}>
                            <GroupHeading title={p.name} count={list.length} />
                            <ul aria-label={p.name} className="mi-cooking__runs">
                              {list.map((row) => (
                                <li className="mi-cooking__row" key={row.missionId}>
                                  <Link
                                    className="ac-link"
                                    to="/org/$orgId/threads/$threadId"
                                    params={{ orgId: org.id, threadId: row.threadId }}
                                    onClick={onClose}
                                  >
                                    {row.title}
                                  </Link>
                                  {row.status !== "proposed" ? (
                                    <span>{t(`missions.plan.after.${row.status}`)}</span>
                                  ) : (
                                    <Button
                                      size="sm"
                                      aria-label={t("missions.cooking.reviewTitle", { title: row.title })}
                                      onClick={() => {
                                        start.reset();
                                        select({ id: row.missionId, project: p.id });
                                      }}
                                    >
                                      {t("missions.cooking.review")}
                                    </Button>
                                  )}
                                </li>
                              ))}
                            </ul>
                          </section>
                        );
                      })}
                    </div>
                  )}
                </>
              )}
            </>
          )}
        </DialogBody>
      </Locked>
      <DialogFooter>
        <Button disabled={start.isPending} onClick={onClose}>
          {t("common.close")}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
