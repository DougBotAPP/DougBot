import type { Agent, MissionTeammate, TeammateJob } from "@dougbot/client";
import { DEV_TEAM_MAX } from "@dougbot/client/dev";
import { canTalk } from "@dougbot/client/lib/audience";
import { shownName } from "@dougbot/client/lib/shown-name";
import { Button, GroupHeading, Icon, InfoHint, Input, Segmented, Select } from "@dougbot/ui";
import { Link } from "@tanstack/react-router";
import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { AgentAvatar } from "@/components/AgentAvatar";
import { useOrg } from "@/components/org-context";
import { useDirectory } from "@/hooks/useDirectory";

const JOBS: readonly TeammateJob[] = ["reproduce", "build", "test", "review", "risks", "design"];
/** The colleague a role speaks of, in the languages people name their agents in. */
const ROLE: Partial<Record<TeammateJob, RegExp>> = {
  reproduce: /\b(qa|test|quali|bug|repro)/i,
  test: /\b(qa|test|quali)/i,
  review: /\b(revis|review|code|cód|dev|eng|arquit)/i,
  risks: /\b(segur|secur|risc|risk|sre|infra)/i,
};
const deliversOf = (job: TeammateJob): MissionTeammate["delivers"] => (job === "build" ? "code" : "advice");

/** The first free agent whose role says it does this, else the first free one. */
export const agentForJob = (free: readonly Pick<Agent, "id" | "name" | "role">[], job: TeammateJob) =>
  free.find((a) => ROLE[job]?.test(`${a.role ?? ""} ${a.name}`)) ?? free[0];

/**
 * "Equipe" (docs/adr/doug-0217-dev-area.md): who helps the one who leads, at what, and what each hands back, an opinion
 * or code. One tap brings an agent in with its job chosen; the rest is there to change.
 */
export function DevTeam({
  leadId,
  team,
  hasRecording = false,
  onChange,
}: {
  leadId: string | undefined;
  team: MissionTeammate[];
  /** A screen recording or video is attached: offer sending it to a test agent to reproduce first. */
  hasRecording?: boolean;
  onChange: (team: MissionTeammate[]) => void;
}) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const dir = useDirectory(org.id);
  const others = useMemo(() => dir.agents.filter((a) => a.id !== leadId && canTalk(a)), [dir.agents, leadId]);
  const agentById = useMemo(() => new Map(others.map((a) => [a.id, a])), [others]);
  const { teamIds, asked } = useMemo(() => {
    const ids = new Set<string>();
    const jobs = new Set<TeammateJob>();
    for (const m of team) {
      ids.add(m.agentId);
      jobs.add(m.job);
    }
    return { teamIds: ids, asked: jobs };
  }, [team]);
  const free = useMemo(() => others.filter((a) => !teamIds.has(a.id)), [others, teamIds]);
  const jobOptions = useMemo(() => JOBS.map((job) => ({ value: job, label: t(`devArea.team.jobs.${job}`) })), [t]);
  const deliversOptions = useMemo(
    () => [
      { value: "advice" as const, label: t("devArea.team.advice") },
      { value: "code" as const, label: t("devArea.team.code") },
    ],
    [t],
  );
  const full = team.length >= DEV_TEAM_MAX;
  const add = (job: TeammateJob) => {
    const agent = agentForJob(free, job);
    if (agent) onChange([...team, { agentId: agent.id, job, delivers: deliversOf(job) }]);
  };
  return (
    <section className="dev-home__part">
      <div className="ac-hintline">
        <GroupHeading title={t("devArea.team.title")} />
        <InfoHint name={t("common.about", { label: t("devArea.team.title") })}>{t("devArea.team.hint")}</InfoHint>
      </div>
      {team.length > 0 && (
        <ul className="dev-team">
          {team.map((m, i) => {
            const current = agentById.get(m.agentId);
            return (
              <Mate
                key={m.agentId}
                mate={m}
                agent={current}
                choices={current ? [current, ...free] : free}
                jobOptions={jobOptions}
                deliversOptions={deliversOptions}
                onChange={(next) => onChange(team.map((x, at) => (at === i ? next : x)))}
                onRemove={() => onChange(team.filter((_, at) => at !== i))}
              />
            );
          })}
        </ul>
      )}
      {free.length > 0 && !full ? (
        <div className="dev-home__adds">
          {!asked.has("reproduce") && (
            <Button
              key="reproduce"
              size="sm"
              variant={hasRecording ? "primary" : undefined}
              icon="plus"
              onClick={() => add("reproduce")}
            >
              {t(hasRecording ? "devArea.team.addReproduceRecording" : "devArea.team.addReproduce")}
            </Button>
          )}
          {(["test", "review", "risks"] as const)
            .filter((job) => !asked.has(job))
            .map((job) => (
              <Button key={job} size="sm" icon="plus" onClick={() => add(job)}>
                {t(`devArea.team.${ADD[job]}`)}
              </Button>
            ))}
          <Button size="sm" icon="plus" onClick={() => add("build")}>
            {t("devArea.team.addOther")}
          </Button>
        </div>
      ) : (
        others.length === 0 && (
          <Link className="ac-link ac-iconline dev-home__link" to="/org/$orgId/agents/new" params={{ orgId: org.id }}>
            <Icon name="plus" size={14} />
            {t("devArea.team.newAgent")}
          </Link>
        )
      )}
    </section>
  );
}

const ADD = { test: "addTest", review: "addReview", risks: "addRisks" } as const;

function Mate({
  mate,
  agent,
  choices,
  jobOptions,
  deliversOptions,
  onChange,
  onRemove,
}: {
  mate: MissionTeammate;
  agent: Agent | undefined;
  choices: Agent[];
  jobOptions: { value: TeammateJob; label: string }[];
  deliversOptions: { value: MissionTeammate["delivers"]; label: string }[];
  onChange: (mate: MissionTeammate) => void;
  onRemove: () => void;
}) {
  const { t } = useTranslation();
  const [noting, setNoting] = useState(Boolean(mate.note));
  const name = shownName(agent?.name ?? "");
  return (
    <li className="dev-mate">
      <div className="dev-mate__agent">
        <Select
          size="sm"
          aria-label={t("devArea.team.agent")}
          value={mate.agentId}
          onValueChange={(agentId) => onChange({ ...mate, agentId })}
          options={choices.map((a) => ({
            value: a.id,
            label: shownName(a.name),
            leading: <AgentAvatar agentId={a.id} name={a.name} size="xs" />,
          }))}
        />
      </div>
      <div className="dev-mate__job">
        <Select<TeammateJob>
          size="sm"
          aria-label={t("devArea.team.job")}
          value={mate.job}
          onValueChange={(job) => onChange({ ...mate, job, delivers: deliversOf(job) })}
          options={jobOptions}
        />
      </div>
      <Segmented<MissionTeammate["delivers"]>
        size="sm"
        label={t("devArea.team.delivers")}
        value={mate.delivers}
        onValueChange={(delivers) => onChange({ ...mate, delivers })}
        options={deliversOptions}
      />
      <div className="dev-mate__end">
        <Button
          size="sm"
          variant="ghost"
          iconOnly
          icon="pen"
          aria-label={t("devArea.team.note", { name })}
          aria-expanded={noting}
          onClick={() => {
            if (noting) onChange({ ...mate, note: undefined });
            setNoting(!noting);
          }}
        />
        <Button
          size="sm"
          variant="ghost"
          iconOnly
          icon="close"
          aria-label={t("devArea.team.remove", { name })}
          onClick={onRemove}
        />
      </div>
      {noting && (
        <Input
          className="dev-mate__note"
          maxLength={300}
          value={mate.note ?? ""}
          aria-label={t("devArea.team.note", { name })}
          placeholder={t("devArea.team.notePlaceholder")}
          onChange={(e) => onChange({ ...mate, note: e.target.value })}
        />
      )}
    </li>
  );
}
