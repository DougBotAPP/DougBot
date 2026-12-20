import type { Mission } from "@dougbot/client";
import { type DevProject, type DevWord, devForMe, devProjects, devWord } from "@dougbot/client/dev";
import { can } from "@dougbot/client/lib/permissions";
import { Button, cx, Icon, Skeleton } from "@dougbot/ui";
import { Link } from "@tanstack/react-router";
import { lazy, Suspense, useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { AgentAvatar } from "@/components/AgentAvatar";
import { useNavDrawer } from "@/components/nav-id";
import { useOrg } from "@/components/org-context";
import { useDirectory } from "@/hooks/useDirectory";
import { NewMissionDialog } from "../missions/MissionDialogs";
import { useDevPlace } from "./place";
import "./dev-sidebar.css";

const DevIssues = lazy(() => import("./DevIssues").then((m) => ({ default: m.DevIssues })));

/** The words that ask for someone, lit; a check that failed, in the danger ink. */
const LIT: readonly DevWord[] = ["ready", "needsYou", "plan"];
const SEARCH_FROM = 8;

/**
 * DEV's list (docs/adr/doug-0217-dev-area.md), in the conversations' place while the page is open: what waits for me,
 * then every mission under its project with its agent, its branch and one word on where it stands.
 */
export function DevSidebar() {
  const { t } = useTranslation();
  const { org } = useOrg();
  const drawer = useNavDrawer();
  const { active, ended, id, pending } = useDevPlace();
  const [creating, setCreating] = useState<{ goal: string; agentId?: string } | null>(null);
  const [issues, setIssues] = useState(false);
  const [q, setQ] = useState("");
  const opens = can(org, "post") && can(org, "assign_work");
  const words = q.trim().toLowerCase();
  const found = (list: Mission[]) =>
    words ? list.filter((m) => `${m.title} ${m.branch ?? ""} ${m.repo ?? ""}`.toLowerCase().includes(words)) : list;
  const shown = found(active);
  const over = found(ended);
  const mine = words ? [] : devForMe(active);
  const repos = [...active, ...ended].some((m) => m.repo);
  return (
    <nav className="sidebar lab-side dev-side" aria-label={t("devArea.list")} {...drawer?.navProps}>
      <div className="dev-side__top">
        <h2 className="dev-side__title">{t("devArea.title")}</h2>
        {drawer?.compact && (
          <Button
            size="sm"
            variant="ghost"
            iconOnly
            icon="close"
            aria-label={t("shell.closeNav")}
            onClick={() => drawer.close({ restoreFocus: true })}
          />
        )}
      </div>
      {opens && (
        <div className="dev-side__new">
          <Button icon="plus" onClick={() => setCreating({ goal: "" })}>
            {t("devArea.new")}
          </Button>
          {repos && (
            <Button
              iconOnly
              icon="issue"
              aria-label={t("devArea.issues")}
              title={t("devArea.issues")}
              onClick={() => setIssues(true)}
            />
          )}
        </div>
      )}
      {active.length + ended.length >= SEARCH_FROM && (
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
              {mine.map(({ mission, word }) => (
                <li key={mission.id}>
                  <Link
                    to="/org/$orgId/dev"
                    params={{ orgId: org.id }}
                    search={{ m: mission.id }}
                    className="dev-side__row dev-side__row--mine"
                  >
                    <Icon name={word === "ready" ? "gitPull" : word === "failed" ? "alert" : "waiting"} size={16} />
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
      {creating && (
        <NewMissionDialog
          open
          onOpenChange={(o) => !o && setCreating(null)}
          initialGoal={creating.goal}
          initialAgentId={creating.agentId}
          inDev
        />
      )}
      {issues && (
        <Suspense fallback={null}>
          <DevIssues
            missions={[...active, ...ended]}
            onClose={() => setIssues(false)}
            onPick={(goal, agentId) => {
              setIssues(false);
              setCreating({ goal, agentId });
            }}
          />
        </Suspense>
      )}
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
        className="dev-side__row"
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
            <em className={cx(LIT.includes(word) && "is-lit", word === "failed" && "is-bad")}>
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
