import type { Mission } from "@dougbot/client";
import {
  DEV_FOR_ME,
  type DevProject,
  type DevWord,
  devForMe,
  devProjects,
  devWord,
  projectOf,
} from "@dougbot/client/dev";
import { can } from "@dougbot/client/lib/permissions";
import { Button, cx, Icon, type IconName, Skeleton } from "@dougbot/ui";
import { Link } from "@tanstack/react-router";
import { type KeyboardEvent, lazy, type ReactNode, Suspense, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { AgentAvatar } from "@/components/AgentAvatar";
import { useNavDrawer } from "@/components/nav-id";
import { useOrg } from "@/components/org-context";
import { useSidebarCollapsed } from "@/components/shell-events";
import { useDirectory } from "@/hooks/useDirectory";
import { RAIL_KEYS, RailLabel } from "../lab/RailLabel";
import { NewMissionDialog } from "../missions/MissionDialogs";
import { useDevPlace } from "./place";
import "./dev-sidebar.css";

const DevIssues = lazy(() => import("./DevIssues").then((m) => ({ default: m.DevIssues })));

/** The words that ask for someone, lit; a check that failed, in the danger ink. */
const LIT: readonly DevWord[] = ["ready", "needsYou", "plan"];
const BAD: readonly DevWord[] = ["failed", "conflict"];
const ICON: Partial<Record<DevWord, IconName>> = {
  ready: "gitPull",
  failed: "alert",
  conflict: "alert",
  behind: "refresh",
};
const SEARCH_FROM = 8;
/** What waits for me stops here until asked for: the projects under it are never pushed off the list. */
const MINE_SHOWN = 5;

/**
 * DEV's list (docs/adr/doug-0217-dev-area.md), in the conversations' place while the page is open: what waits for me,
 * then every mission under its project with its agent, its branch and one word on where it stands.
 */
export function DevSidebar() {
  const { t } = useTranslation();
  const { org } = useOrg();
  const drawer = useNavDrawer();
  const [collapsed, toggleCollapsed] = useSidebarCollapsed();
  const { active, ended, id, mission, pending } = useDevPlace();
  const [creating, setCreating] = useState<{ goal: string; agentId?: string; repo?: string } | null>(null);
  const [allMine, setAllMine] = useState(false);
  const [issues, setIssues] = useState(false);
  const [q, setQ] = useState("");
  const opens = can(org, "post") && can(org, "assign_work");
  const words = q.trim().toLowerCase();
  const found = (list: Mission[]) =>
    words ? list.filter((m) => `${m.title} ${m.branch ?? ""} ${m.repo ?? ""}`.toLowerCase().includes(words)) : list;
  const shown = found(active);
  const over = found(ended);
  const mine = words ? [] : devForMe(active);
  const all = [...active, ...ended];
  const repos = all.some((m) => m.repo);
  // Where the issue is, else the project on screen.
  const from = creating?.repo ? { repo: creating.repo, repoDir: "" } : mission;
  const dialog = creating && (
    <NewMissionDialog
      open
      onOpenChange={(o) => !o && setCreating(null)}
      initialGoal={creating.goal}
      initialAgentId={creating.agentId ?? mission?.agentId}
      inDev={{ missions: all, project: from ? projectOf(from).id : undefined }}
    />
  );
  if (collapsed && !drawer?.compact) {
    return (
      <Rail missions={active} chosen={id} onExpand={toggleCollapsed}>
        {opens && all.length > 0 && (
          <Button
            variant="ghost"
            iconOnly
            icon="plus"
            className="lab-side__new lab-side__rail-new"
            aria-label={t("devArea.new")}
            data-rail-label={t("devArea.new")}
            data-no-tip=""
            onClick={() => setCreating({ goal: "" })}
          />
        )}
        {dialog}
      </Rail>
    );
  }
  return (
    <nav className="sidebar lab-side dev-side" aria-label={t("devArea.list")} {...drawer?.navProps}>
      <div className="dev-side__top">
        <h2 className="dev-side__title">{t("devArea.title")}</h2>
        {drawer?.compact ? (
          <Button
            size="sm"
            variant="ghost"
            iconOnly
            icon="close"
            aria-label={t("shell.closeNav")}
            onClick={() => drawer.close({ restoreFocus: true })}
          />
        ) : (
          <Button
            size="sm"
            variant="ghost"
            iconOnly
            icon="sidebar"
            data-sidebar-toggle=""
            aria-label={t("shell.collapseNav")}
            title={t("shell.collapseNav")}
            onClick={toggleCollapsed}
          />
        )}
      </div>
      {/* With nothing asked yet, the page beside it holds the one button. */}
      {opens && all.length > 0 && (
        <div className="dev-side__new">
          <Button icon="plus" onClick={() => setCreating({ goal: "" })}>
            {t("devArea.new")}
          </Button>
          {repos && (
            <Button icon="issue" title={t("devArea.issues")} onClick={() => setIssues(true)}>
              {t("devArea.issuesShort")}
            </Button>
          )}
        </div>
      )}
      {all.length >= SEARCH_FROM && (
        <label className="dev-side__search">
          <Icon name="search" size={16} />
          <input
            type="search"
            value={q}
            placeholder={t("devArea.search")}
            aria-label={t("devArea.search")}
            onChange={(e) => setQ(e.target.value)}
          />
        </label>
      )}
      <div className="dev-side__scroll">
        {pending && active.length === 0 && <Ghosts />}
        {mine.length > 0 && (
          <section>
            <h3 className="dev-side__heading">
              {t("devArea.forMe")}
              <span className="dev-side__count">{mine.length}</span>
            </h3>
            <ul>
              {(allMine ? mine : mine.slice(0, MINE_SHOWN)).map(({ mission, word }) => (
                <li key={mission.id}>
                  <Link
                    to="/org/$orgId/dev"
                    params={{ orgId: org.id }}
                    search={{ m: mission.id }}
                    className="dev-side__row dev-side__row--mine ac-iconline"
                  >
                    <Icon name={ICON[word] ?? "waiting"} size={16} className={cx(BAD.includes(word) && "is-bad")} />
                    <span className="dev-side__text">
                      <b>
                        {word === "ready" && mission.pull
                          ? t("devArea.merge", { number: mission.pull.number })
                          : t(`devArea.word.${word}`)}
                      </b>
                      <small>{mission.title}</small>
                    </span>
                  </Link>
                </li>
              ))}
            </ul>
            {mine.length > MINE_SHOWN && (
              <Button size="sm" className="dev-side__more" onClick={() => setAllMine((on) => !on)}>
                {allMine ? t("devArea.seeLess") : t("devArea.seeAll", { count: mine.length })}
              </Button>
            )}
          </section>
        )}
        {shown.length > 0 && (
          <section>
            <h3 className="dev-side__heading">{t("devArea.projects")}</h3>
            {devProjects(shown).map((p) => (
              <Project key={p.id} project={p} chosen={id} />
            ))}
          </section>
        )}
        {over.length > 0 && (
          <Project
            project={{ id: "ended", name: t("devArea.ended"), missions: over }}
            chosen={id}
            closed={!words && !over.some((m) => m.id === id)}
            key={`ended-${Boolean(words)}`}
          />
        )}
        {words && shown.length + over.length === 0 && <p className="dev-side__none">{t("devArea.noMatch")}</p>}
      </div>
      {dialog}
      {issues && (
        <Suspense fallback={null}>
          <DevIssues
            missions={all}
            onClose={() => setIssues(false)}
            onPick={(picked) => {
              setIssues(false);
              setCreating(picked);
            }}
          />
        </Suspense>
      )}
    </nav>
  );
}

/**
 * The list collapsed, as the conversations' rail is: each open mission's agent, its name beside it on hover, a mark on
 * the ones that wait for me.
 */
function Rail({
  missions,
  chosen,
  onExpand,
  children,
}: {
  missions: Mission[];
  chosen: string | null;
  onExpand: () => void;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const dir = useDirectory(org.id);
  const nav = useRef<HTMLElement>(null);
  const move = (e: KeyboardEvent<HTMLUListElement>) => {
    const faces = [...e.currentTarget.querySelectorAll<HTMLElement>(".lab-side__rail-face")];
    const at = faces.indexOf(document.activeElement as HTMLElement);
    const to = RAIL_KEYS[e.key]?.(at, faces.length);
    if (to === undefined || at < 0) return;
    e.preventDefault();
    faces[Math.max(0, Math.min(faces.length - 1, to))]?.focus();
  };
  return (
    <nav ref={nav} className="sidebar lab-side lab-side--rail dev-side" aria-label={t("devArea.list")}>
      <Button
        variant="ghost"
        iconOnly
        icon="sidebar"
        className="lab-side__rail-toggle"
        data-sidebar-toggle=""
        aria-label={t("shell.expandNav")}
        data-rail-label={t("shell.expandNav")}
        data-no-tip=""
        onClick={onExpand}
      />
      <ul className="lab-side__rail-list" onKeyDown={move}>
        {missions.map((m) => {
          const word = devWord(m);
          const label = `${m.title}: ${t(`devArea.word.${word}`)}`;
          return (
            <li key={m.id}>
              <Link
                to="/org/$orgId/dev"
                params={{ orgId: org.id }}
                search={{ m: m.id }}
                className="lab-side__rail-face dev-side__face"
                data-status={m.id === chosen ? "active" : undefined}
                aria-current={m.id === chosen ? "page" : undefined}
                aria-label={label}
                data-rail-label={label}
                data-no-tip=""
              >
                <AgentAvatar
                  agentId={m.agentId}
                  name={dir.agentById.get(m.agentId)?.name ?? ""}
                  size="md"
                  running={word === "working"}
                />
                {m.canAct && DEV_FOR_ME.includes(word) && (
                  <i className={cx("dev-side__mark", BAD.includes(word) && "is-bad")} aria-hidden="true" />
                )}
              </Link>
            </li>
          );
        })}
      </ul>
      {children}
      <RailLabel rail={nav} side="right" />
    </nav>
  );
}

function Project({ project, chosen, closed }: { project: DevProject; chosen: string | null; closed?: boolean }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(!closed);
  const body = useId();
  return (
    <div className="dev-side__project">
      <button
        type="button"
        className="dev-side__fold"
        aria-expanded={open}
        aria-controls={body}
        onClick={() => setOpen((o) => !o)}
      >
        <Icon name="chevronRight" size={14} />
        <span>{project.name ?? t("devArea.noProject")}</span>
        <small>{project.missions.length}</small>
      </button>
      {open && (
        <ul id={body}>
          {project.missions.map((m) => (
            <Row key={m.id} mission={m} chosen={m.id === chosen} />
          ))}
        </ul>
      )}
    </div>
  );
}

function Row({ mission: m, chosen }: { mission: Mission; chosen: boolean }) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const dir = useDirectory(org.id);
  const word = devWord(m);
  return (
    <li>
      <Link
        to="/org/$orgId/dev"
        params={{ orgId: org.id }}
        search={{ m: m.id }}
        className="dev-side__row ac-iconline"
        data-chosen={chosen || undefined}
        aria-current={chosen ? "page" : undefined}
      >
        <AgentAvatar
          agentId={m.agentId}
          name={dir.agentById.get(m.agentId)?.name ?? ""}
          size="sm"
          running={word === "working"}
        />
        <span className="dev-side__text">
          <b>{m.title}</b>
          <small>
            <em className={cx(LIT.includes(word) && "is-lit", BAD.includes(word) && "is-bad")}>
              {t(`devArea.word.${word}`)}
            </em>
            {m.branch && <code>{m.branch.split("/").at(-1)}</code>}
          </small>
        </span>
      </Link>
    </li>
  );
}

const Ghosts = () => (
  <ul aria-hidden="true">
    {[70, 55, 80, 60].map((w) => (
      <li key={w} className="dev-side__row">
        <Skeleton shape="circle" width={24} height={24} />
        <Skeleton width={`${w}%`} height={14} />
      </li>
    ))}
  </ul>
);
