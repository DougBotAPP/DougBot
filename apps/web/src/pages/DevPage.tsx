import {
  type Mission,
  newClientId,
  useDevBridge,
  useDevChanges,
  useDevPull,
  useMissionParticipants,
} from "@dougbot/client";
import { type DevWord, devWord, projectOf } from "@dougbot/client/dev";
import { ErrorBoundary } from "@dougbot/client/lib/error-boundary";
import { errorText } from "@dougbot/client/lib/errors";
import { shownName } from "@dougbot/client/lib/shown-name";
import { AvatarStack, Button, Chip, CountChip, cx, EmptyState, Icon, Segmented, Skeleton, Tip } from "@dougbot/ui";
import { Link, useNavigate, useRouterState } from "@tanstack/react-router";
import {
  type KeyboardEvent,
  lazy,
  type ReactNode,
  Suspense,
  useCallback,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { useApi } from "@/api/context";
import { ActorAvatar, AgentAvatar } from "@/components/AgentAvatar";
import { type DevBridgeUiState, initialDevBridgeUiState } from "@/components/dev/bridge-state";
import { DevHome } from "@/components/dev/DevHome";
import { useDevPlace } from "@/components/dev/place";
import { type DevView, devViewOf } from "@/components/dev/view";
import { MachineChip } from "@/components/missions/MissionBits";
import { type MissionDialog, MissionDialogs, MissionMenu } from "@/components/missions/MissionMenu";
import { NAV_ID, NavToggle, useNavDrawer } from "@/components/nav-id";
import { useOrg } from "@/components/org-context";
import { useDirectory } from "@/hooks/useDirectory";
import { useToast } from "@/lib/toast";
import "./dev.css";

const DevTerminal = lazy(() => import("@/components/dev/DevTerminal").then((m) => ({ default: m.DevTerminal })));
const DevBridgePanel = lazy(() =>
  import("../components/dev/DevBridgePanel").then((m) => ({ default: m.DevBridgePanel })),
);
const DevDiff = lazy(() => import("../components/dev/DevDiff").then((m) => ({ default: m.DevDiff })));
const DevPullPanel = lazy(() => import("../components/dev/DevPullPanel").then((m) => ({ default: m.DevPullPanel })));
const DevResult = lazy(() => import("../components/dev/DevResult").then((m) => ({ default: m.DevResult })));
const ThreadPage = lazy(() => import("./ThreadPage").then((m) => ({ default: m.ThreadPage })));

function DevPaneSkeleton() {
  return (
    <div className="dev-wait" aria-hidden="true">
      <Skeleton width="40%" height={20} />
      <Skeleton width="70%" height={16} />
    </div>
  );
}

/** What fits beside what, from the page's own width: the list and the rail take theirs first. */
type Fit = "wide" | "mid" | "narrow";
const fitOf = (width: number): Fit => (width >= 1000 ? "wide" : width >= 680 ? "mid" : "narrow");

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

const useView = () =>
  useRouterState({ select: (s) => devViewOf((s.location.search as { view?: string }).view) }) ?? "split";

/** The list on a narrow window: the menu's button, and on a phone's browser (which has no menu) the list's own. */
function ListButton() {
  const { t } = useTranslation();
  const drawer = useNavDrawer();
  if (!drawer?.mobileWeb) return <NavToggle />;
  return (
    <Button
      variant="ghost"
      iconOnly
      icon="list"
      className="dev-head__list"
      aria-label={t("devArea.openList")}
      aria-controls={NAV_ID}
      aria-expanded={drawer.open}
      onClick={drawer.toggle}
    />
  );
}

/**
 * DEV (docs/adr/doug-0217-dev-area.md): a new request, open (`DevHome`), until one is chosen; then one mission as its conversation, what runs, its code and its pull request,
 * side by side. The list (`DevSidebar`) stands where the conversations do.
 */
export function DevPage() {
  const { t } = useTranslation();
  const { org } = useOrg();
  const { ref, fit } = useFit();
  const place = useDevPlace();
  const { mission, id, opens, pending, gone, error, refetch } = place;
  const drawer = useNavDrawer();
  const home = id === null && opens;
  return (
    <main ref={ref} className="shell__main devpage" data-fit={fit ?? undefined}>
      {mission && fit ? (
        <DevWork key={mission.id} mission={mission} fit={fit} />
      ) : (
        <div className={cx("dev-work", !home && "dev-work--empty")}>
          {/* Beside the list, its own heading already says where this is. */}
          {drawer?.compact ? (
            <header className="dev-head">
              <div className="dev-head__who">
                <ListButton />
                {home ? (
                  <span className="dev-head__title">{t("devArea.title")}</span>
                ) : (
                  <h1 className="dev-head__title">{t("devArea.title")}</h1>
                )}
              </div>
            </header>
          ) : (
            !home && <h1 className="ac-visually-hidden">{t("devArea.title")}</h1>
          )}
          {home ? (
            // A phone's keyboard waits for a tap: opened with the page it would cover half of it.
            <DevHome key={org.id} place={place} focus={!drawer?.compact} />
          ) : pending || !fit ? (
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
              title={t(gone ? "devArea.gone" : "devArea.emptyViewer")}
              actions={
                opens && (
                  <Button asChild variant="primary">
                    <Link to="/org/$orgId/dev" params={{ orgId: org.id }} search={{}}>
                      <Icon name="plus" />
                      {t("devArea.new")}
                    </Link>
                  </Button>
                )
              }
            />
          )}
        </div>
      )}
    </main>
  );
}

const TABS = ["talk", "changes", "bridge", "terminal"] as const;
type Tab = (typeof TABS)[number];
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
  const view = useView();
  const phone = Boolean(useNavDrawer()?.compact);
  const tabs = useId();
  const [tab, setTab] = useState<Tab>(fit === "mid" && view !== "code" ? "talk" : "changes");
  const [pane, setPane] = useState<Pane>("talk");
  const [terminal, setTerminal] = useState(false);
  const [bridgeUi, setBridgeUi] = useState<DevBridgeUiState>(initialDevBridgeUiState);
  const [dialog, setDialog] = useState<MissionDialog | null>(null);
  const [jump, setJump] = useState<{ path: string; at: number } | null>(null);
  const word = devWord(m);
  const who = [...(people.data?.owner ? [people.data.owner] : []), ...(people.data?.participants ?? [])];
  // The colleagues the request brought in, each with its part and what it hands back.
  const team = (m.team ?? []).flatMap((mate) => {
    const name = dir.agentById.get(mate.agentId)?.name;
    if (!name) return [];
    const does = t("devArea.team.does", {
      name: shownName(name),
      job: t(`devArea.team.jobs.${mate.job}`),
      delivers: t(`devArea.team.${mate.delivers}`),
    });
    return [{ id: mate.agentId, name, does }];
  });
  const files = folder.data?.changes?.files.length ?? 0;
  const branch = folder.data?.changes?.branch ?? m.branch;
  const commits = folder.data?.changes?.commits.length ?? 0;
  const project = projectOf(m).name;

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
  const setView = (next: DevView) => {
    // "Código" is the code, where the conversation is one of its tabs too.
    if (next === "code" && tab === "talk") setTab("changes");
    void navigate({ to: "/org/$orgId/dev", params: { orgId: org.id }, search: { m: m.id, view: next }, replace: true });
  };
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
      <Suspense fallback={<DevPaneSkeleton />}>
        <ThreadPage threadId={m.threadId} bare={{ to: agent }} />
      </Suspense>
    </div>
  );
  const result = (
    <Suspense fallback={<DevPaneSkeleton />}>
      <DevResult
        mission={m}
        agent={agent}
        pull={gh.data}
        onTell={tell}
        compact={fit !== "narrow" && view === "split"}
      />
    </Suspense>
  );
  const shown: Tab = fit !== "mid" && tab === "talk" ? "changes" : tab;
  const bridge = useDevBridge(org.id, m.id, shown === "bridge");
  const bridgeSessions = bridge.data?.sessions.length ?? 0;
  const canTerminal = Boolean(m.machine);
  const tabProps = (value: Tab) => ({
    id: `${tabs}-${value}`,
    panel: `${tabs}-panel-${value}`,
    on: shown === value,
    onClick: () => openTab(value),
  });
  const panelProps = (value: Tab) => ({
    id: `${tabs}-panel-${value}`,
    role: "tabpanel",
    "aria-labelledby": `${tabs}-${value}`,
  });
  const code = (
    <section className="dev-code" aria-label={t("devArea.code")}>
      <div className="dev-tabs">
        <div className="dev-tabs__list" role="tablist" aria-label={t("devArea.code")} onKeyDown={walkTabs}>
          {fit === "mid" && (
            <TabButton {...tabProps("talk")} icon="comment">
              {t("devArea.conversation")}
            </TabButton>
          )}
          <TabButton {...tabProps("changes")} icon="code" count={files}>
            {t("devArea.changes")}
          </TabButton>
          {canTerminal && (
            <TabButton {...tabProps("bridge")} icon="computer" count={bridgeSessions}>
              {t("devArea.bridge.tab")}
            </TabButton>
          )}
          {canTerminal && (
            <TabButton {...tabProps("terminal")} icon="computerLinux">
              {t("devArea.terminal")}
            </TabButton>
          )}
        </div>
        {shown === "changes" && m.baseBranch && (
          <span className="dev-tabs__side">{t("devArea.against", { branch: m.baseBranch })}</span>
        )}
      </div>
      {shown === "talk" && (
        <div className="dev-panel" {...panelProps("talk")}>
          {talk}
        </div>
      )}
      {shown === "changes" && (
        <div className="dev-panel" {...panelProps("changes")}>
          <Suspense fallback={<DevPaneSkeleton />}>
            <DevDiff
              mission={m}
              agent={agent}
              folder={folder.data}
              error={folder.error}
              comments={gh.data?.pull?.comments}
              jump={jump}
              // With the panel beside it, its foot says who is writing.
              alone={fit === "narrow"}
              onTell={tell}
              onRetry={() => void folder.refetch()}
            />
          </Suspense>
        </div>
      )}
      {shown === "bridge" && (
        <div className="dev-panel" {...panelProps("bridge")}>
          <Suspense fallback={<DevPaneSkeleton />}>
            <DevBridgePanel
              mission={m}
              bridge={bridge.data}
              pending={bridge.isPending}
              error={bridge.error}
              hasFailedCheck={Boolean(gh.data?.checks.some((c) => c.status === "failed"))}
              ui={bridgeUi}
              onUiChange={setBridgeUi}
              onRetry={() => void bridge.refetch()}
            />
          </Suspense>
        </div>
      )}
      {/* Kept while the other tabs are looked at: leaving it would end what runs in it. */}
      {terminal && (
        <div className="dev-term" hidden={shown !== "terminal"} {...panelProps("terminal")}>
          <ErrorBoundary
            fallback={(_, reset) => (
              <EmptyState
                size="panel"
                icon="computerLinux"
                title={t("devArea.terminalFailed")}
                actions={<Button onClick={reset}>{t("devArea.retry")}</Button>}
              />
            )}
          >
            <Suspense fallback={null}>
              <DevTerminal mission={m} dir={folder.data?.dir ?? null} shown={shown === "terminal"} />
            </Suspense>
          </ErrorBoundary>
        </div>
      )}
    </section>
  );
  const pull = (
    <Suspense fallback={<DevPaneSkeleton />}>
      <DevPullPanel
        mission={m}
        agent={agent}
        folder={folder.data}
        gh={gh.data}
        error={gh.data ? null : gh.error}
        folderError={folder.error}
        onRetry={() => void gh.refetch()}
        onRetryFolder={() => void folder.refetch()}
        onFile={openFile}
        onTell={tell}
      />
    </Suspense>
  );

  return (
    <>
      <div className="dev-work">
        <header className="dev-head">
          <div className="dev-head__who">
            <ListButton />
            <AgentAvatar agentId={m.agentId} name={agent} size="sm" running={word === "working"} />
            <div className="dev-head__text">
              <h1 className="dev-head__title">{m.title}</h1>
              {/* One line: the whole branch is in the panel and at the page's foot. */}
              <p className="dev-head__where">
                <Icon name="pullRequest" size={14} />
                <code title={branch ?? undefined}>
                  {[project, branch?.split("/").at(-1)].filter(Boolean).join(" / ") || t("devArea.noProject")}
                </code>
                {phone && m.machine && !m.machine.online && <MachineChip machine={m.machine} />}
              </p>
            </div>
          </div>
          <div className="dev-head__end">
            <Chip tone={CHIP[word] ?? "neutral"}>{t(`devArea.word.${word}`)}</Chip>
            {team.length > 0 && fit !== "narrow" && (
              // biome-ignore lint/a11y/noNoninteractiveTabindex: what each one delivers opens on the keys' focus too.
              <Tip
                tip={
                  <>
                    {team.map((line) => (
                      <span key={line.id} className="dev-head__mate">
                        {line.does}
                      </span>
                    ))}
                  </>
                }
                look="ac-msg__note-tip ac-glass"
                align="end"
                tabIndex={0}
                role="img"
                className="dev-head__team"
                aria-label={[t("devArea.team.title"), ...team.map((line) => line.does)].join(". ")}
              >
                <AvatarStack aria-hidden="true">
                  {team.map((line) => (
                    <AgentAvatar key={line.id} agentId={line.id} name={line.name} size="xs" />
                  ))}
                </AvatarStack>
              </Tip>
            )}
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
        {!phone && (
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

/** What asks for someone is lit, what holds the branch back is in the danger ink. */
const CHIP: Partial<Record<DevWord, "done" | "waiting" | "error">> = {
  ready: "done",
  needsYou: "waiting",
  plan: "waiting",
  failed: "error",
  conflict: "error",
};

/** The arrows, Home and End go from tab to tab, and the one reached opens. */
function walkTabs(e: KeyboardEvent<HTMLElement>) {
  const all = [...e.currentTarget.querySelectorAll<HTMLElement>('[role="tab"]')];
  const at = all.indexOf(e.target as HTMLElement);
  const last = all.length - 1;
  const to = { ArrowRight: at === last ? 0 : at + 1, ArrowLeft: at === 0 ? last : at - 1, Home: 0, End: last }[e.key];
  if (at < 0 || to === undefined) return;
  e.preventDefault();
  all[to]?.focus();
  all[to]?.click();
}

function TabButton({
  id,
  panel,
  on,
  icon,
  count,
  onClick,
  children,
}: {
  id: string;
  panel: string;
  on: boolean;
  icon: "comment" | "code" | "computer" | "computerLinux";
  count?: number;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      role="tab"
      id={id}
      aria-selected={on}
      aria-controls={on ? panel : undefined}
      tabIndex={on ? 0 : -1}
      className={cx("dev-tab", on && "is-on")}
      onClick={onClick}
    >
      <Icon name={icon} size={16} />
      {children}
      {Boolean(count) && <CountChip>{count}</CountChip>}
    </button>
  );
}
