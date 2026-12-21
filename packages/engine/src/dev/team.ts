import { and, type Database, eq, inArray, isNull, schema } from "@dougbot/db";
import { canTalkTo, speakerFor } from "../audience";
import { callableAgents } from "../brakes";
import { ConflictError, ValidationError } from "../errors";

/**
 * The colleagues a request brings in (docs/adr/doug-0217-dev-area.md): the person says who helps the lead, at what, and
 * what each hands back. Nobody new decides or writes in the mission's folder: the lead asks each one with `ask_agent`
 * and applies what it takes.
 */
type Teammate = schema.MissionTeammate;

export const DEV_TEAM_MAX = 5;
export const DEV_JOBS = [
  "reproduce",
  "build",
  "test",
  "review",
  "risks",
  "design",
] as const satisfies readonly Teammate["job"][];
export const DEV_DELIVERIES = ["advice", "code"] as const satisfies readonly Teammate["delivers"][];
const NOTE_MAX = 300;

/** The team as asked, checked: real agents the person may talk to and the lead may call, never the lead itself. */
export async function devTeamOf(
  db: Database,
  userId: string,
  orgId: string,
  leadId: string,
  asked: readonly Teammate[] | null | undefined,
): Promise<Teammate[]> {
  if (!asked?.length) return [];
  if (asked.length > DEV_TEAM_MAX) {
    throw new ValidationError(`At most ${DEV_TEAM_MAX} agents help the lead`, "dev.team_too_big", {
      max: DEV_TEAM_MAX,
    });
  }
  const ids = asked.map((m) => m.agentId);
  if (new Set(ids).size !== ids.length || ids.includes(leadId)) {
    throw new ValidationError("Each agent is on the team once, and the lead isn't", "dev.team_repeated");
  }
  const { agents } = schema;
  const [found, person, callable] = await Promise.all([
    db
      .select({ id: agents.id, name: agents.name, ownerUserId: agents.ownerUserId })
      .from(agents)
      .where(and(eq(agents.orgId, orgId), inArray(agents.id, ids), isNull(agents.archivedAt))),
    speakerFor(db, orgId, userId),
    callableAgents(db, orgId, leadId, ids),
  ]);
  const byId = new Map(found.map((a) => [a.id, a]));
  return asked.map((m) => {
    const agent = byId.get(m.agentId);
    if (!agent || !canTalkTo(agent, userId, person)) {
      throw new ValidationError("An agent of the team isn't here anymore", "dev.team_agent_gone");
    }
    if (!callable.has(agent.id)) {
      throw new ConflictError(`The lead may not call ${agent.name}`, "dev.team_not_callable", { name: agent.name });
    }
    if (!DEV_JOBS.includes(m.job) || !DEV_DELIVERIES.includes(m.delivers)) {
      throw new ValidationError("Choose what each agent does and delivers", "dev.team_invalid");
    }
    const note = (m.note ?? "").replace(/\s+/g, " ").trim().slice(0, NOTE_MAX);
    return { agentId: m.agentId, job: m.job, delivers: m.delivers, ...(note ? { note } : {}) };
  });
}

const JOB: Record<Teammate["job"], string> = {
  reproduce: "reproduces the bug from the attached recording or files before anyone changes code",
  build: "builds a part of it",
  test: "tests it",
  review: "reviews the code",
  risks: "looks for risks (security, data loss, what else may break)",
  design: "looks after the screens",
};
const DELIVERS: Record<Teammate["delivers"], string> = {
  advice: "its written opinion: it changes no file",
  code: "code for you to review: a patch or a branch, never applied by itself",
};

/** What the lead reads about its team, in the plan's prompt and in every brief; null without one. */
export async function devTeamLines(
  db: Database,
  mission: { orgId: string; team: readonly Teammate[] },
): Promise<string | null> {
  if (mission.team.length === 0) return null;
  const { agents } = schema;
  const found = await db
    .select({ id: agents.id, name: agents.name, handle: agents.handle })
    .from(agents)
    .where(
      and(
        eq(agents.orgId, mission.orgId),
        inArray(
          agents.id,
          mission.team.map((m) => m.agentId),
        ),
        isNull(agents.archivedAt),
      ),
    );
  const byId = new Map(found.map((a) => [a.id, a]));
  const lines = mission.team.flatMap((m) => {
    const a = byId.get(m.agentId);
    if (!a) return [];
    return `- @${a.handle} (${a.name}) ${JOB[m.job]} and hands back ${DELIVERS[m.delivers]}.${
      m.note ? ` The person asked of it: "${m.note.replaceAll('"', "'")}"` : ""
    }`;
  });
  if (lines.length === 0) return null;
  const hasReproduce = mission.team.some((m) => m.job === "reproduce");
  return [
    "Your team, chosen by the person who asked. You lead: you alone write in the mission's folder and answer for the result.",
    ...lines,
    ...(hasReproduce
      ? [
          "REPRODUCE FIRST: before editing any code or starting build tasks, ask whoever reproduces the bug with ask_agent and pass every attached screen recording, video, screenshot or file id so they open them with read_artifact and confirm the exact reproduction steps and root cause (or a failing test if they deliver code). Wait for their reproduction before touching the code.",
        ]
      : []),
    "Give each one its part with ask_agent when there is something for it to do: who reproduces first before any code changes, who builds as soon as the plan is approved, who tests, reviews or looks for risks once the code is there. They don't see your folder: send what they need in the question (the goal, the pushed branch or the diff, the files' ids). Read what each hands back, apply what you agree with, test it and say in your report what each one found. Ask each at least once before you conclude, unless it can't answer: then say so.",
  ].join("\n");
}
