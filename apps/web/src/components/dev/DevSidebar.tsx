import { type Mission, useSetChatPrefs } from "@dougbot/client";
import {
  applyDevProjectQueue,
  DEV_FOR_ME,
  type DevProject,
  type DevQueuedProject,
  type DevWord,
  devForMe,
  devProjects,
  devWord,
  moveQueueMission,
  projectOf,
  toggleQueueMission,
} from "@dougbot/client/dev";
import { Button, cx, Icon, type IconName, Skeleton } from "@dougbot/ui";
import { Link } from "@tanstack/react-router";
import { type KeyboardEvent, type ReactNode, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { AgentAvatar } from "@/components/AgentAvatar";
import { useNavDrawer } from "@/components/nav-id";
import { useOrg } from "@/components/org-context";
import { useSidebarCollapsed } from "@/components/shell-events";
import { useDirectory } from "@/hooks/useDirectory";
import { useCustomLayout } from "../lab/custom-layout";
import { RAIL_KEYS, RailLabel } from "../lab/RailLabel";
import { startDevDraft } from "./draft";
import { useDevPlace } from "./place";
import "./dev-sidebar.css";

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
  const { active, ended, id, mission, opens, pending } = useDevPlace();
  const setChatPrefs = useSetChatPrefs(org.id);
  const devQueue = org.chatPrefs?.devQueue;
  const [allMine, setAllMine] = useState(false);
  const [q, setQ] = useState("");
  const words = q.trim().toLowerCase();
  const found = (list: Mission[]) =>
    words ? list.filter((m) => `${m.title} ${m.branch ?? ""} ${m.repo ?? ""}`.toLowerCase().includes(words)) : list;
  const shown = found(active);
  const over = found(ended);
  const mine = words ? [] : devForMe(active);
  const all = [...active, ...ended];
  const queuedProjects = applyDevProjectQueue(devProjects(shown), devQueue);
  const saveQueue = (next: Record<string, string[]>) => {
    setChatPrefs.mutate({ devQueue: next });
  };
  /** The first screen, on the project being looked at. */
  const begin = {
    to: "/org/$orgId/dev" as const,
    params: { orgId: org.id },
    search: {},
    "aria-current": id === null ? ("page" as const) : undefined,
    onClick: () => mission && startDevDraft(org.id, { projectId: projectOf(mission).id, agentId: mission.agentId }),
  };
  if (collapsed && !drawer?.compact) {
    return (
      <Rail missions={active} chosen={id} onExpand={toggleCollapsed}>
        {opens && (
          <Button
            asChild
            variant="ghost"
            iconOnly
            className="lab-side__new lab-side__rail-new"
            aria-label={t("devArea.new")}
            data-rail-label={t("devArea.new")}
            data-no-tip=""
          >
            <Link {...begin}>
              <Icon name="plus" />
            </Link>
          </Button>
        )}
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
      {opens && (
        <div className="dev-side__new">
          <Button asChild>
            <Link {...begin}>
              <Icon name="plus" />
              {t("devArea.new")}
            </Link>
          </Button>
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
            {queuedProjects.map((p) => (
              <Project
                key={p.id}
                project={p}
                chosen={id}
                onToggleQueue={
                  p.id ? (missionId) => saveQueue(toggleQueueMission(devQueue, p.id, missionId)) : undefined
                }
                onMoveQueue={
                  p.id
                    ? (missionId, delta) => saveQueue(moveQueueMission(devQueue, p.id, missionId, delta, p.queuedIds))
                    : undefined
                }
              />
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
  const custom = useCustomLayout();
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
      <RailLabel rail={nav} side={custom?.layout.chatSide === "right" ? "left" : "right"} />
    </nav>
  );
}

function Project({
  project,
  chosen,
  closed,
  onToggleQueue,
  onMoveQueue,
}: {
  project: DevProject | DevQueuedProject;
  chosen: string | null;
  closed?: boolean;
  onToggleQueue?: (missionId: string) => void;
  onMoveQueue?: (missionId: string, delta: -1 | 1) => void;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(!closed);
  const body = useId();
  const queuedIds = "queuedIds" in project ? project.queuedIds : [];
  const positions = "positions" in project ? project.positions : {};
  const queueCount = queuedIds.length;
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
        {queueCount > 0 && (
          <span className="dev-side__queue-pill">{t("devArea.queue.count", { count: queueCount })}</span>
        )}
        <small>{project.missions.length}</small>
      </button>
      {open && (
        <ul id={body}>
          {project.missions.map((m) => {
            const pos = positions[m.id];
            return (
              <Row
                key={m.id}
                mission={m}
                chosen={m.id === chosen}
                queuePosition={pos}
                queueLength={queueCount}
                onToggleQueue={onToggleQueue ? () => onToggleQueue(m.id) : undefined}
                onMoveUp={onMoveQueue && pos && pos > 1 ? () => onMoveQueue(m.id, -1) : undefined}
                onMoveDown={onMoveQueue && pos && pos < queueCount ? () => onMoveQueue(m.id, 1) : undefined}
              />
            );
          })}
        </ul>
      )}
    </div>
  );
}

function Row({
  mission: m,
  chosen,
  queuePosition,
  queueLength = 0,
  onToggleQueue,
  onMoveUp,
  onMoveDown,
}: {
  mission: Mission;
  chosen: boolean;
  queuePosition?: number;
  queueLength?: number;
  onToggleQueue?: () => void;
  onMoveUp?: () => void;
  onMoveDown?: () => void;
}) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const dir = useDirectory(org.id);
  const word = devWord(m);
  const isQueued = queuePosition !== undefined;
  return (
    <li className={cx("dev-side__item", isQueued && "is-queued")}>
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
          <b>
            {isQueued && (
              <span className="dev-side__qbadge">{t("devArea.queue.position", { position: queuePosition })}</span>
            )}
            {m.title}
          </b>
          <small>
            <em className={cx(LIT.includes(word) && "is-lit", BAD.includes(word) && "is-bad")}>
              {t(`devArea.word.${word}`)}
            </em>
            {m.branch && <code>{m.branch.split("/").at(-1)}</code>}
          </small>
        </span>
      </Link>
      {onToggleQueue && (
        <fieldset className="dev-side__qactions" aria-label={t("devArea.queue.label")}>
          {isQueued && queueLength > 1 && (
            <>
              <button
                type="button"
                className="dev-side__qbtn"
                aria-label={t("devArea.queue.moveUp")}
                title={t("devArea.queue.moveUp")}
                disabled={!onMoveUp}
                onClick={() => onMoveUp?.()}
              >
                <Icon name="chevronUp" size={14} />
              </button>
              <button
                type="button"
                className="dev-side__qbtn"
                aria-label={t("devArea.queue.moveDown")}
                title={t("devArea.queue.moveDown")}
                disabled={!onMoveDown}
                onClick={() => onMoveDown?.()}
              >
                <Icon name="chevronDown" size={14} />
              </button>
            </>
          )}
          <button
            type="button"
            className="dev-side__qbtn"
            aria-label={isQueued ? t("devArea.queue.remove") : t("devArea.queue.add")}
            title={isQueued ? t("devArea.queue.remove") : t("devArea.queue.add")}
            aria-pressed={isQueued}
            onClick={onToggleQueue}
          >
            <Icon name={isQueued ? "close" : "list"} size={14} />
          </button>
        </fieldset>
      )}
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
