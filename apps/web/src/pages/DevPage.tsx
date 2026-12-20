import { type Mission, newClientId, useDevChanges, useDevPull, useMissionParticipants } from "@dougbot/client";
import { devWord } from "@dougbot/client/dev";
import { errorText } from "@dougbot/client/lib/errors";
import { can } from "@dougbot/client/lib/permissions";
import { AvatarStack, Button, Chip, CountChip, cx, EmptyState, Icon, Segmented, Skeleton } from "@dougbot/ui";
import { useNavigate, useRouterState } from "@tanstack/react-router";
import { lazy, type ReactNode, Suspense, useCallback, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useApi } from "@/api/context";
import { ActorAvatar, AgentAvatar } from "@/components/AgentAvatar";
import { type DevView, devViewOf, useDevPlace } from "@/components/dev/place";
import { MachineChip } from "@/components/missions/MissionBits";
import { NewMissionDialog } from "@/components/missions/MissionDialogs";
import { type MissionDialog, MissionDialogs, MissionMenu } from "@/components/missions/MissionHeader";
import { NavToggle } from "@/components/NavDrawer";
import { useOrg } from "@/components/org-context";
import { useDirectory } from "@/hooks/useDirectory";
import { useToast } from "@/lib/toast";
import { DevDiff } from "../components/dev/DevDiff";
import { DevPullPanel } from "../components/dev/DevPullPanel";
import { DevResult } from "../components/dev/DevResult";
import { ThreadPage } from "./ThreadPage";
import "./dev.css";

const DevTerminal = lazy(() => import("@/components/dev/DevTerminal").then((m) => ({ default: m.DevTerminal })));

/** What fits beside what, from the page's own width: the list and the rail take theirs first. */
type Fit = "wide" | "mid" | "narrow";
const fitOf = (width: number): Fit => (width >= 1000 ? "wide" : width >= 720 ? "mid" : "narrow");

function useFit() {
  const ref = useRef<HTMLElement>(null);
  const [fit, setFit] = useState<Fit | null>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const read = () => setFit(fitOf(el.clientWidth));
    read();
    const watch = new ResizeObserver(read);
    watch.observe(el);
    return () => watch.disconnect();
  }, []);
  return { ref, fit };
}

/**
 * DEV (docs/adr/doug-0217-dev-area.md): one mission as its conversation, what runs, its code and its pull request,
 * side by side. The list (`DevSidebar`) stands where the conversations do.
 */
export function DevPage() {
  const { t } = useTranslation();
  const { org } = useOrg();
  const { ref, fit } = useFit();
  const { mission, pending, gone, error, refetch } = useDevPlace();
  const [creating, setCreating] = useState(false);
  const opens = can(org, "post") && can(org, "assign_work");
  return (
    <main ref={ref} className="shell__main devpage" data-fit={fit ?? undefined}>
      {mission && fit ? (
        <DevWork key={mission.id} mission={mission} fit={fit} />
      ) : (
        <div className="dev-work dev-work--empty">
          <header className="dev-head">
            <NavToggle />
            <h1 className="dev-head__title">{t("devArea.title")}</h1>
          </header>
          {pending || !fit ? (
            <div className="dev-wait" aria-hidden="true">
              <Skeleton width="40%" height={20} />
              <Skeleton width="70%" height={16} />
              <Skeleton width="55%" height={16} />
            </div>
          ) : error ? (
            <EmptyState
              size="page"
              icon="alert"
              title={errorText(t, error)}
              actions={<Button onClick={refetch}>{t("devArea.retry")}</Button>}
            />
          ) : (
            <EmptyState
              size="page"
              icon="code"
              title={t(gone ? "devArea.gone" : "devArea.emptyTitle")}
              actions={
                opens && (
                  <Button variant="primary" icon="plus" onClick={() => setCreating(true)}>
                    {t("devArea.new")}
                  </Button>
                )
              }
            >
              {gone ? undefined : t(opens ? "devArea.emptyText" : "devArea.emptyViewer")}
            </EmptyState>
          )}
        </div>
      )}
      {creating && <NewMissionDialog open onOpenChange={setCreating} inDev />}
    </main>
  );
}

type Tab = "talk" | "changes" | "terminal";
type Pane = "talk" | "result" | "code" | "pull";

function DevWork({ mission: m, fit }: { mission: Mission; fit: Fit }) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const api = useApi();
  const toast = useToast();
  const navigate = useNavigate();
  const dir = useDirectory(org.id);
  const agent = dir.agentById.get(m.agentId)?.name ?? "";
  const folder = useDevChanges(org.id, m.id);
  const gh = useDevPull(org.id, m.id);
  const people = useMissionParticipants(org.id, m.id);
  const view = useRouterState({ select: (s) => devViewOf((s.location.search as { view?: string }).view) }) ?? "split";
  const [tab, setTab] = useState<Tab>(fit === "mid" ? "talk" : "changes");
  const [pane, setPane] = useState<Pane>("talk");
  const [terminal, setTerminal] = useState(false);
  const [dialog, setDialog] = useState<MissionDialog | null>(null);
  const [jump, setJump] = useState<{ path: string; at: number } | null>(null);
  const word = devWord(m);
  const who = [...(people.data?.owner ? [people.data.owner] : []), ...(people.data?.participants ?? [])];
  const files = folder.data?.changes?.files.length ?? 0;
  const branch = folder.data?.changes?.branch ?? m.branch;
  const commits = folder.data?.changes?.commits.length ?? 0;
  const project = m.repo?.split("/").at(-1) ?? m.repoDir?.split("/").filter(Boolean).at(-1);

  /** What a person says from the code, as a message of theirs in the mission's conversation. */
  const tell = useCallback(
    async (body: string) => {
      try {
        await api.chat.post(org.id, m.channelId, { body, threadId: m.threadId, clientId: newClientId() });
        toast.show(t("devArea.asked", { name: agent }));
        return true;
      } catch (error) {
        toast.show(errorText(t, error), "error");
        return false;
      }
    },
    [api, org.id, m.channelId, m.threadId, agent, t, toast],
  );
  const setView = (next: DevView) =>
    void navigate({ to: "/org/$orgId/dev", params: { orgId: org.id }, search: { m: m.id, view: next }, replace: true });
  const openFile = (path: string) => {
    setTab("changes");
    setPane("code");
    if (view === "result" && fit !== "narrow") setView("split");
    setJump({ path, at: Date.now() });
  };
  const openTab = (next: Tab) => {
    setTab(next);
    if (next === "terminal") setTerminal(true);
  };

  const talk = (
    <div className="dev-talk">
      <ThreadPage threadId={m.threadId} bare={{ to: agent }} />
    </div>
  );
  const result = (
    <DevResult mission={m} agent={agent} pull={gh.data} onTell={tell} compact={fit !== "narrow" && view === "split"} />
  );
  const shown: Tab = fit !== "mid" && tab === "talk" ? "changes" : tab;
  const canTerminal = Boolean(m.machine);
  const code = (
    <section className="dev-code" aria-label={t("devArea.code")}>
      <div className="dev-tabs">
        <div className="dev-tabs__list" role="tablist" aria-label={t("devArea.code")}>
          {fit === "mid" && (
            <TabButton on={shown === "talk"} icon="comment" onClick={() => openTab("talk")}>
              {t("devArea.conversation")}
            </TabButton>
          )}
          <TabButton on={shown === "changes"} icon="code" count={files} onClick={() => openTab("changes")}>
            {t("devArea.changes")}
          </TabButton>
          {canTerminal && (
            <TabButton on={shown === "terminal"} icon="computerLinux" onClick={() => openTab("terminal")}>
              {t("devArea.terminal")}
            </TabButton>
          )}
        </div>
        {shown === "changes" && m.baseBranch && (
          <span className="dev-tabs__side">{t("devArea.against", { branch: m.baseBranch })}</span>
        )}
      </div>
      {shown === "talk" && talk}
      {shown === "changes" && (
        <DevDiff
          mission={m}
          agent={agent}
          folder={folder.data}
          error={folder.error}
          comments={gh.data?.pull?.comments}
          jump={jump}
          onTell={tell}
          onRetry={() => void folder.refetch()}
        />
      )}
      {/* Kept while the other tabs are looked at: leaving it would end what runs in it. */}
      {terminal && (
        <div className="dev-term" hidden={shown !== "terminal"}>
          <Suspense fallback={null}>
            <DevTerminal mission={m} dir={folder.data?.dir ?? null} shown={shown === "terminal"} />
          </Suspense>
        </div>
      )}
    </section>
  );
  const pull = (
    <DevPullPanel
      mission={m}
      agent={agent}
      folder={folder.data}
      gh={gh.data}
      error={gh.error}
      onRetry={() => void gh.refetch()}
      onFile={openFile}
      onTell={tell}
    />
  );

  return (
    <>
      <div className="dev-work">
        <header className="dev-head">
          <NavToggle />
          <AgentAvatar agentId={m.agentId} name={agent} size="sm" running={word === "working"} />
          <div className="dev-head__text">
            <h1 className="dev-head__title">{m.title}</h1>
            <p className="dev-head__where">
              <Icon name="pullRequest" size={14} />
              <code>{[project, branch].filter(Boolean).join(" / ") || t("devArea.noProject")}</code>
            </p>
          </div>
          <div className="dev-head__end">
            <Chip tone={word === "ready" ? "done" : word === "needsYou" || word === "plan" ? "waiting" : "neutral"}>
              {t(`devArea.word.${word}`)}
            </Chip>
            {who.length > 1 && fit === "wide" && (
              <button
                type="button"
                className="dev-head__people"
                onClick={() => setDialog("share")}
                aria-label={t("missions.pinned.people", { count: who.length })}
              >
                <AvatarStack aria-label={who.map((p) => p.name).join(", ")}>
                  {who.slice(0, 3).map((p) => (
                    <ActorAvatar key={p.userId} actor={{ type: "person", id: p.userId }} name={p.name} size="xs" />
                  ))}
                </AvatarStack>
              </button>
            )}
            {fit !== "narrow" && (
              <Segmented
                size="sm"
                label={t("devArea.view")}
                value={view}
                onValueChange={setView}
                options={[
                  { value: "code", label: t("devArea.code") },
                  { value: "split", label: t("devArea.split") },
                  { value: "result", label: t("devArea.result") },
                ]}
              />
            )}
            <MissionMenu mission={m} onDialog={setDialog} />
          </div>
        </header>
        {fit === "narrow" && (
          <div className="dev-panes">
            <Segmented
              block
              label={t("devArea.view")}
              value={pane}
              onValueChange={setPane}
              options={[
                { value: "talk", label: t("devArea.conversation") },
                { value: "result", label: t("devArea.result") },
                { value: "code", label: t("devArea.code") },
                { value: "pull", label: t("devArea.pull") },
              ]}
            />
          </div>
        )}
        <div className="dev-body">
          {fit === "narrow" ? (
            pane === "talk" ? (
              talk
            ) : pane === "result" ? (
              result
            ) : pane === "code" ? (
              code
            ) : (
              <div className="dev-pull dev-pull--inline">{pull}</div>
            )
          ) : (
            <>
              {fit === "wide" && talk}
              <div className="dev-stage" data-view={view}>
                {view !== "code" && result}
                {/* Hidden, never gone: a terminal lives in it. */}
                <div className="dev-stage__code" hidden={view === "result" && fit === "wide"}>
                  {code}
                </div>
              </div>
            </>
          )}
        </div>
        {fit !== "narrow" && (
          <footer className="dev-foot">
            {branch && (
              <span>
                <Icon name="pullRequest" size={14} />
                <code>{branch}</code>
                {commits > 0 && <b>↑{commits}</b>}
              </span>
            )}
            {folder.data?.dir && <code className="dev-foot__dir">{folder.data.dir}</code>}
            <span className="dev-foot__end">
              <MachineChip machine={m.machine} />
            </span>
          </footer>
        )}
      </div>
      {fit !== "narrow" && <aside className="dev-pull vd-glass">{pull}</aside>}
      <MissionDialogs mission={m} dialog={dialog} onDialog={setDialog} />
    </>
  );
}

function TabButton({
  on,
  icon,
  count,
  onClick,
  children,
}: {
  on: boolean;
  icon: "comment" | "code" | "computerLinux";
  count?: number;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button type="button" role="tab" aria-selected={on} className={cx("dev-tab", on && "is-on")} onClick={onClick}>
      <Icon name={icon} size={16} />
      {children}
      {Boolean(count) && <CountChip>{count}</CountChip>}
    </button>
  );
}
