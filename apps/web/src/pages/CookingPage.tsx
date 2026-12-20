import {
  type CookingCrewSetting,
  type Mission,
  useApi,
  useCookingChange,
  useCookingQueue,
  useCreateMission,
  useEligibleAgents,
  useIssueProjects,
  useMissionList,
} from "@dougbot/client";
import { can } from "@dougbot/client/lib/permissions";
import { Button, Dialog, DialogBody, Field, Icon, Segmented, Select, Textarea } from "@dougbot/ui";
import { useNavigate } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Board } from "@/components/cooking/Board";
import { CookingMark } from "@/components/cooking/CookingEntry";
import { type CrewChoice, CrewDialog, Guide, QuickStart } from "@/components/cooking/Crew";
import { Intern, MissionPane } from "@/components/cooking/MissionPane";
import { Specialists } from "@/components/cooking/Specialists";
import { TeamDialog } from "@/components/cooking/TeamDialog";
import { Directory, FolderDialog, LimitsDialog } from "@/components/cooking/WorkspaceDialogs";
import { useWords } from "@/components/cooking/words";
import { ErrorState, LoadingList } from "@/components/Loading";
import { CookingDialog } from "@/components/missions/CookingDialog";
import { useOrg } from "@/components/org-context";
import { ProjectDialog } from "./IssueProjects";
import "./cooking.css";

type Props = {
  returnToTasks?: boolean;
  project?: string;
  mission?: string;
  go: (project: string, mission?: string) => void;
};
export function CookingPage({ project, mission, go, returnToTasks }: Props) {
  const navigate = useNavigate();
  const { org, me } = useOrg(),
    w = useWords(),
    { t } = useTranslation(),
    api = useApi();
  const [dialog, open] = useState<"projects" | "folders" | "limits" | "interns" | "crew" | "guide" | null>(null);
  const close = () => open(null);
  const projects = useIssueProjects(org.id),
    eligible = useEligibleAgents(org.id),
    queue = useCookingQueue(org.id),
    list = useMissionList(org.id, { status: "open" });
  const change = useCookingChange(org.id),
    create = useCreateMission(org.id);
  const [view, show] = useState<"missions" | "board" | "notes">("missions");
  const [newProject, setNewProject] = useState(false);
  const [manager, manage] = useState(false),
    [team, configure] = useState(false);
  const [drafts, setDrafts] = useState<Record<string, string>>({}),
    [choices, choose] = useState<Record<string, string>>({});
  const [settings, setSettings] = useState<Record<string, CookingCrewSetting[]>>({});
  const [crews, setCrews] = useState<Record<string, CrewChoice>>({});
  const [unlinked, remember] = useState<Record<string, Mission>>({});
  const lock = useRef(false);
  const panel = useRef<HTMLElement>(null);
  const [writing, compose] = useState<string>();
  const focusNext = useRef(false);
  const openPane = (projectId: string, missionId?: string) => {
    compose(missionId ? undefined : projectId);
    focusNext.current = true;
    go(projectId, missionId);
  };
  useEffect(() => {
    if (!focusNext.current || !panel.current) return;
    focusNext.current = false;
    panel.current.focus({ preventScroll: true });
    panel.current.scrollIntoView?.({ block: "start" });
  });
  const [busy, setBusy] = useState(false),
    [failure, setFailure] = useState(false);
  const all = (projects.data?.projects ?? []).filter((p) => !p.archived);
  const entries = queue.data?.items ?? [],
    live = queue.data?.executions ?? [];
  const binding = (p: { id: string; name: string }) => {
    const legacy = p.name.toLowerCase();
    return (
      queue.data?.bindings?.find((b) => b.projectId === p.id)?.folderId ??
      (/^(box|new)-[a-f0-9]{32}$/.test(legacy) ? "" : legacy)
    );
  };
  const selected =
    all.find((p) => p.id === project) ??
    (!project
      ? (all.find((p) => eligible.data?.some((a) => a.projectFolders?.includes(binding(p)))) ?? all[0])
      : undefined);
  const id = selected?.id ?? "",
    folder = selected ? binding(selected) : "";
  const crew = crews[id] ?? [];
  const path = (p: { id: string; name: string }) =>
    queue.data?.folders?.find((f) => f.id === binding(p) && f.ready !== false)?.name;
  const folderLabel = selected ? path(selected) : undefined;
  const roster = (eligible.data ?? []).filter(
    (a) => a.eligible && a.machine && a.executors.includes("agent") && a.projectFolders,
  );
  const leaders = new Map(eligible.data?.map((a) => [a.agentId, a.name]));
  const missionLeaders = new Map(list.data?.missions.map((m) => [m.id, leaders.get(m.agentId)]));
  const destinations = [
    ...live.map((m) => ({
      ...m,
      state: w(m.status === "active" ? "active" : m.status === "paused" ? "stopped" : "closing"),
    })),
    ...entries.map((m) => ({ ...m, state: w("queued") })),
  ];
  const directories = all.map((p) => ({
    id: p.id,
    name: p.name,
    path: path(p),
    missions: destinations
      .filter((m) => m.projectId === p.id)
      .map((m) => ({ id: m.missionId, title: m.title, state: m.state, leader: missionLeaders.get(m.missionId) })),
  }));
  const browse = (value: string, target?: string) => {
    close();
    if (target) {
      show("missions");
      openPane(value, target);
    } else {
      compose(undefined);
      go(value);
    }
  };
  const policy = queue.data?.policies?.find((p) => p.projectId === id);
  const allowed = (eligible.data ?? []).filter(
    (a) => a.eligible && a.machine && a.executors.includes("agent") && a.projectFolders?.includes(folder),
  );
  const members = allowed.filter((a) => !policy || policy.memberIds.includes(a.agentId));
  const agent = members.find((a) => a.agentId === choices[id]) ?? members[0];
  const proposals = entries.filter((i) => i.projectId === id),
    running = live.filter((i) => i.projectId === id);
  const row = [...proposals, ...running].find((r) => r.missionId === mission);
  const reason = proposals.find((r) => r.missionId === mission)?.blockedBy;
  const wait = queue.data?.agentLimits
    ? reason === "agent"
      ? w("atLimit")
      : reason === "capacity"
        ? w("capacity")
        : reason === "order"
          ? w("wait")
          : reason === "team"
            ? w("noAgent")
            : undefined
    : policy && proposals.some((r) => r.missionId === mission)
      ? running.length >= policy.concurrency
        ? w("capacity")
        : proposals[0]?.missionId !== mission
          ? w("wait")
          : undefined
      : undefined;
  const key = `${id}:${mission ?? ""}`,
    draft = drafts[key] ?? "";
  const edit = (v: string) => setDrafts((prev) => ({ ...prev, [key]: v }));
  // The server may commit an add even when the response is lost. The next queue
  // read owns the association, including when another tab already started it.
  useEffect(() => {
    if (!queue.data) return;
    const linked = new Set([...queue.data.items, ...queue.data.executions].map((item) => item.missionId));
    remember((previous) => {
      const stale = Object.keys(previous).filter((key) => linked.has(previous[key]?.id ?? ""));
      if (!stale.length) return previous;
      const copy = { ...previous };
      for (const key of stale) delete copy[key];
      return copy;
    });
  }, [queue.data]);
  const pending = unlinked[id];
  const orphans = (list.data?.missions ?? []).filter(
    (m) => m.repoDir === folder && m.role === "owner" && queue.data?.candidates.some((c) => c.missionId === m.id),
  );
  if (pending && !orphans.some((m) => m.id === pending.id) && !entries.some((i) => i.missionId === pending.id))
    orphans.unshift(pending);
  const error = projects.isError
    ? projects
    : view !== "missions"
      ? null
      : queue.isError
        ? queue
        : eligible.isError
          ? eligible
          : null;
  const submit = async (existing?: Mission) => {
    if (
      lock.current ||
      !id ||
      error ||
      (!existing && (!agent?.ready || !draft.trim() || draft.trim().length > 2000 || pending))
    )
      return;
    lock.current = true;
    setBusy(true);
    setFailure(false);
    try {
      let m: Mission;
      if (existing) m = existing;
      else {
        if (!agent?.ready) return;
        m = await create.mutateAsync({
          agentId: agent.agentId,
          channelId: (await api.dms.open(org.id, { agentId: agent.agentId })).channelId,
          folder,
          goal: draft.trim(),
          executor: "agent",
          commandApproval: "always",
        });
        remember((prev) => ({ ...prev, [id]: m }));
        edit("");
      }
      try {
        await change.mutateAsync({
          action: "add",
          projectId: id,
          missionId: m.id,
          ...(!existing && queue.data?.crewEnabled && queue.data.crewModels && crew.length
            ? { crewSettings: settings[id] ?? [] }
            : {}),
          ...(!existing && queue.data?.crewEnabled
            ? crew === "auto"
              ? { autoCrew: true }
              : crew.length
                ? { crew }
                : {}
            : {}),
        });
      } catch (error) {
        const refreshed = await queue.refetch();
        if (
          !refreshed.isSuccess ||
          ![...refreshed.data.items, ...refreshed.data.executions].some(
            (item) => item.projectId === id && item.missionId === m.id,
          )
        )
          throw error;
        change.reset();
      }
      remember((prev) => {
        const next = { ...prev };
        if (next[id]?.id === m.id) delete next[id];
        return next;
      });
      if (!existing) {
        setCrews((prev) => ({ ...prev, [id]: [] }));
        setSettings((prev) => ({ ...prev, [id]: [] }));
      }
      openPane(id, m.id);
    } catch {
      setFailure(true);
      void queue.refetch();
      void list.refetch();
    } finally {
      lock.current = false;
      setBusy(false);
    }
  };
  if (projects.isError) return <ErrorState error={projects.error} onRetry={() => void projects.refetch()} />;
  if (!projects.data) return <LoadingList count={4} />;
  return (
    <section className="cook">
      <header className="cook-head">
        <div className="cook-row">
          {returnToTasks ? (
            <Button
              iconOnly
              size="sm"
              variant="ghost"
              icon="chevronLeft"
              aria-label={t("issues.missions.back")}
              onClick={() =>
                void navigate({
                  to: "/org/$orgId/issues",
                  params: { orgId: org.id },
                  search: (project ? { project } : {}) as never,
                })
              }
            />
          ) : null}
          <CookingMark size={26} />
          <h1>{t("missions.cooking.title")}</h1>
        </div>
        <div className="cook-row">
          <Button variant="ghost" size="sm" icon="book" disabled={busy} onClick={() => open("guide")}>
            {w("guide")}
          </Button>
          {can(org, "post") && (
            <Button icon="plus" size="sm" disabled={busy} onClick={() => setNewProject(true)}>
              {w("newProject")}
            </Button>
          )}
        </div>
      </header>
      <div className="cook-shell">
        <aside className="cook-projects" aria-label={w("projects")}>
          <strong>
            {w("projects")} · {all.length}
          </strong>
          <Directory current={id} items={directories} disabled={busy} mission={mission} select={browse} />
        </aside>
        <div className="cook-main">
          <div className="cook-row">
            <strong className="cook-selected">{selected?.name ?? w("none")}</strong>
            <div className="cook-mobile-project">
              <Button size="sm" icon="list" disabled={busy || !all.length} onClick={() => open("projects")}>
                {selected?.name ?? w("projects")}
              </Button>
            </div>
            {selected && (
              <div className="cook-row">
                <span className="cook-note">{folderLabel ?? w("unbound")}</span>
                <Button
                  size="sm"
                  icon="drive"
                  disabled={busy || !queue.isSuccess || !queue.data?.folders}
                  onClick={() => open("folders")}
                >
                  {folderLabel ? w("switchFolder") : w("bind")}
                </Button>
              </div>
            )}
          </div>
          <div className="cook-switch">
            <Segmented
              label={t("missions.cooking.title")}
              disabled={busy}
              value={view}
              onValueChange={show}
              options={[
                { value: "missions", label: t("missions.title") },
                { value: "board", label: w("board") },
                { value: "notes", label: w("notes") },
              ]}
            />
            <Button
              size="sm"
              icon="members"
              disabled={!selected || busy || !queue.isSuccess || !eligible.isSuccess}
              onClick={() => configure(true)}
            >
              {w("team")}
            </Button>
          </div>
          {newProject && (
            <ProjectDialog
              onClose={() => setNewProject(false)}
              onDone={(p) => {
                show("missions");
                go(p.id);
              }}
            />
          )}
          {selected && view !== "missions" ? (
            <Board
              id={id}
              key={id + view}
              notes={view === "notes"}
              onDraft={(text) => {
                const draftKey = `${id}:`;
                if (drafts[draftKey]?.trim() && !window.confirm(w("overwrite"))) return false;
                setDrafts((prev) => ({ ...prev, [draftKey]: text }));
                openPane(id);
                show("missions");
                return true;
              }}
            />
          ) : error ? (
            <ErrorState error={error.error} onRetry={() => void error.refetch()} />
          ) : !queue.data || !eligible.data ? (
            <LoadingList count={3} />
          ) : (
            <div className="cook-space">
              <article className="cook-pane" ref={panel} tabIndex={-1} key={key}>
                {mission && (
                  <div>
                    <Button icon="plus" size="sm" disabled={busy} onClick={() => openPane(id)}>
                      {w("new")}
                    </Button>
                  </div>
                )}
                {!selected ? (
                  <div className="cook-body">
                    <strong>{all.length ? t("missions.cooking.unavailableProject") : w("projectsEmpty")}</strong>
                  </div>
                ) : mission ? (
                  row ? (
                    <MissionPane
                      crewSettings={row.crewSettings}
                      autoCrew={row.autoCrew}
                      crew={row.crew}
                      consulted={row.consulted}
                      crewEnabled={queue.data.crewEnabled}
                      folderLabel={folderLabel}
                      id={mission}
                      folder={folder}
                      agents={members}
                      projectId={id}
                      wait={wait}
                      reply={draft}
                      edit={edit}
                    />
                  ) : (
                    <div className="cook-body">{w("unavailable")}</div>
                  )
                ) : writing !== id && !draft && !orphans.length && (running.length || proposals.length) ? (
                  <div className="cook-row">
                    <strong>
                      {w("active")} · {running.filter((r) => r.status === "active").length}　{w("queue")} ·{" "}
                      {proposals.length}
                    </strong>
                    <Button variant="primary" icon="plus" disabled={busy} onClick={() => openPane(id)}>
                      {w("writeRequest")}
                    </Button>
                  </div>
                ) : (
                  <div className="cook-editor">
                    <QuickStart storageKey={`cooking-tips:${org.id}:${me.user.id}`} />
                    <div className="cook-composer">
                      <div className="cook-row">
                        {agent ? (
                          <div className="cook-leader">
                            <Icon name="agent" />
                            <Field label={w("leader")}>
                              <Select
                                disabled={busy}
                                value={agent.agentId}
                                onValueChange={(v) => choose((prev) => ({ ...prev, [id]: v }))}
                                options={members.map((a) => ({ value: a.agentId, label: a.name }))}
                              />
                            </Field>
                          </div>
                        ) : (
                          <span>{w("noAgent")}</span>
                        )}
                        {agent && <span className="cook-note">{agent.ready ? agent.machine?.name : w("offline")}</span>}
                      </div>
                      <label htmlFor="cook-request">
                        <strong>{w("goal")}</strong>
                      </label>
                      <Textarea
                        id="cook-request"
                        rows={5}
                        onKeyDown={(e) => {
                          if ((e.ctrlKey || e.metaKey) && e.key === "Enter" && !e.nativeEvent.isComposing) {
                            e.preventDefault();
                            panel.current?.querySelector<HTMLButtonElement>("#cook-submit")?.click();
                          }
                        }}
                        disabled={busy}
                        value={draft}
                        onChange={(e) => edit(e.target.value)}
                        placeholder={w("requestHelp")}
                        aria-label={w("goal")}
                      />
                      {draft.length > 2000 && <span role="alert">{w("over")}</span>}
                      {failure && <span role="alert">{w("failed")}</span>}
                      <div className="cook-row">
                        {queue.data.crewEnabled ? (
                          <Button icon="sparkle" disabled={busy} onClick={() => open("crew")}>
                            <span>
                              {w("crew")} ·{" "}
                              {crew === "auto"
                                ? w("auto")
                                : crew.length
                                  ? `+${crew.length} ${w(crew.length === 1 ? "specialist" : "specialists")}`
                                  : w("solo")}
                            </span>
                          </Button>
                        ) : (
                          <span className="cook-note">{w("check")}</span>
                        )}
                        <Button
                          id="cook-submit"
                          aria-keyshortcuts="Control+Enter Meta+Enter"
                          variant="primary"
                          loading={busy}
                          disabled={
                            !can(org, "assign_work") ||
                            !can(org, "post") ||
                            !agent?.ready ||
                            busy ||
                            !!pending ||
                            !draft.trim() ||
                            draft.trim().length > 2000
                          }
                          onClick={() => void submit()}
                        >
                          {w("proposal")}
                        </Button>
                      </div>
                    </div>
                    <span className="cook-note">{w("hint")}</span>
                    {orphans.map((m) => (
                      <div className="cook-row" key={m.id}>
                        {m.title}
                        <Button size="sm" disabled={busy} onClick={() => void submit(m)}>
                          {w("retry")}
                        </Button>
                      </div>
                    ))}
                  </div>
                )}
              </article>
              <aside className="cook-rail" aria-label={w("queue")}>
                <div className="cook-row">
                  {" "}
                  <Button size="sm" variant="ghost" icon="list" disabled={busy} onClick={() => manage(true)}>
                    {w("organize")}
                  </Button>
                  <Button variant="ghost" size="sm" icon="agent" onClick={() => open("interns")}>
                    {w("interns")}
                  </Button>
                </div>
                {selected && (
                  <div className="cook-list">
                    <span className="cook-note">
                      {policy
                        ? `${w(policy.order)} · ${w("configured")} ${running.length}/${policy.concurrency}`
                        : w("pendingTeam")}
                    </span>
                    {running.length > 0 && <strong>{w("runningList")}</strong>}
                    {running.map((r) => (
                      <Button
                        variant="ghost"
                        disabled={busy}
                        key={r.missionId}
                        aria-pressed={mission === r.missionId}
                        onClick={() => openPane(id, r.missionId)}
                      >
                        <span className="cook-path">
                          {r.title}
                          <small className="cook-note">
                            {w(
                              r.status === "paused" ? "stopped" : r.status === "awaiting_close" ? "closing" : "active",
                            )}
                          </small>
                        </span>
                      </Button>
                    ))}
                    <strong>
                      {w("queue")} · {proposals.length}
                    </strong>
                    {proposals.map((r, index) => (
                      <div className="cook-item" key={r.missionId}>
                        <Button
                          variant="ghost"
                          aria-pressed={mission === r.missionId}
                          disabled={busy}
                          onClick={() => openPane(id, r.missionId)}
                        >
                          {r.title}
                        </Button>
                        {policy?.order === "manual" &&
                          (["up", "down"] as const).map((direction) => (
                            <Button
                              iconOnly
                              size="sm"
                              variant="ghost"
                              key={direction}
                              icon={direction === "up" ? "arrowUp" : "arrowDown"}
                              aria-label={`${w(direction === "up" ? "moveUp" : "moveDown")} · ${r.title}`}
                              disabled={
                                change.isPending || (direction === "up" ? index === 0 : index === proposals.length - 1)
                              }
                              onClick={() =>
                                change.mutate({ action: "move", direction, projectId: id, missionId: r.missionId })
                              }
                            />
                          ))}
                      </div>
                    ))}
                    {change.isError && <ErrorState error={change.error} onRetry={() => void queue.refetch()} />}
                  </div>
                )}
              </aside>
            </div>
          )}
        </div>
      </div>
      {dialog === "crew" && selected && queue.data?.crewEnabled && queue.data.crewModels && (
        <Specialists
          key={id}
          models={queue.data.crewModels}
          jev={queue.data.crewJev}
          context={[selected.name, agent?.name].filter(Boolean).join(" · ")}
          value={crew}
          settings={settings[id] ?? []}
          save={(chosen, entries) => {
            setCrews((prev) => ({ ...prev, [id]: chosen }));
            setSettings((prev) => ({ ...prev, [id]: entries }));
            close();
          }}
          close={close}
        />
      )}
      {dialog === "crew" && selected && queue.data?.crewEnabled && !queue.data.crewModels && (
        <CrewDialog
          key={id}
          value={crew}
          close={close}
          save={(chosen) => {
            setCrews((prev) => ({ ...prev, [id]: chosen }));
            close();
          }}
        />
      )}
      {dialog === "guide" && (
        <Guide
          close={close}
          projects={() => {
            if (all.length) open("projects");
            else {
              close();
              setNewProject(true);
            }
          }}
          folder={selected && queue.data?.folders ? () => open("folders") : undefined}
          team={
            selected && queue.isSuccess && eligible.isSuccess
              ? () => {
                  close();
                  configure(true);
                }
              : undefined
          }
          crew={selected && queue.data?.crewEnabled && !mission && view === "missions" ? () => open("crew") : undefined}
        />
      )}
      {dialog === "projects" && (
        <Dialog
          open
          title={w("projects")}
          closeLabel={t("common.close")}
          onOpenChange={(v) => {
            if (!v) close();
          }}
        >
          <DialogBody>
            <Directory current={id} items={directories} mission={mission} select={browse} />
          </DialogBody>
        </Dialog>
      )}
      {dialog === "folders" && selected && queue.data && (
        <FolderDialog
          key={id}
          projectId={id}
          current={folderLabel ? folder : ""}
          queue={queue.data}
          close={close}
          locked={!!(running.length || proposals.length || pending)}
        />
      )}
      {dialog === "limits" && queue.data && <LimitsDialog queue={queue.data} agents={roster} close={close} />}
      {dialog === "interns" && (
        <Intern
          key={id}
          id={
            running.find((m) => m.status === "active" && m.missionId === mission)?.missionId ??
            running.find((m) => m.status === "active")?.missionId ??
            ""
          }
          missions={running.filter((m) => m.status === "active")}
          close={close}
        />
      )}
      {manager && <CookingDialog initialProjectId={id} onClose={() => manage(false)} />}
      {team && selected && queue.isSuccess && eligible.isSuccess && (
        <TeamDialog
          key={id}
          id={id}
          name={selected.name}
          agents={roster}
          limits={() => open("limits")}
          policy={policy}
          close={() => configure(false)}
        />
      )}
    </section>
  );
}
