import type { PubSub } from "@dougbot/adapters";
import { and, type Database, desc, type Executor, eq, inArray, isNull, or, rowsOf, schema, sql } from "@dougbot/db";
import { isCustomModel, isKnownModel } from "@dougbot/providers";
import { PROACTIVE_SOURCES, PROACTIVE_TOPICS } from "@dougbot/ui/proactivity";
import { audienceSql, canTalkTo, managesRoutinesOf, speakerFor } from "./audience";
import { recordAudit } from "./audit";
import { actingFor } from "./audit-chain";
import { accessSql, howToSql } from "./context/items";
import { memoryReferences, memoryTerms, recallRank, referenceMatch, referenceOrder } from "./context/second-brain";
import { nextCronTime, zonedParts } from "./cron";
import { sha256 } from "./crypto";
import { ForbiddenError, NotFoundError, ValidationError } from "./errors";
import { publishListChanged, publishRoutineRuns } from "./events";
import { cutText } from "./format";
import { judgmentErrorOf } from "./jev-outcomes";
import { type Judge, judgeWasTried } from "./judge";
import type { MailDeps } from "./mail/accounts";
import { noticeOn, readNoticePrefs } from "./notice-prefs";
import { requireActiveMembership } from "./organizations";
import { agendaSignals, inMeeting } from "./proactive-agenda";
import { inProactiveWindow, planInitiatives } from "./proactive-delivery";
import { proactiveSettings } from "./proactivity";
import { isRightHand, RIGHT_HAND } from "./right-hand";
import {
  type GoogleCalendarReader,
  isRondaTarget,
  RONDA_EVENT,
  type RondaChanges,
  type RondaSources,
  rondaChanges,
  rondaEvent,
} from "./ronda-changes";
import { checkStates, reviewChecks } from "./ronda-checks";
import { dayBounds } from "./sector-cards/google-calendar";
import { maskCredentials } from "./tool-detail";
import { neutralizeUntrusted } from "./untrusted";
import { notAgentsOwnSql, workingsOpenFor } from "./workings";

const { agents, routines, routineRuns } = schema;

/**
 * The ronda (ADR 9004, ADR doug-0089): an agent looks at the operation on its own, as its owner would, with nobody
 * asking. It is a routine of the agent's (ADR 0053: a background run in its own room that speaks only through
 * `hand_off`, in the DM of the person who turned it on), marked `ronda` on its target, with a gate in code before any
 * model runs (§2–§3).
 */
export const RONDA_SCHEDULES = ["off", "daily", "three_daily", "hourly"] as const;
export type RondaSchedule = (typeof RONDA_SCHEDULES)[number];

/**
 * Proactivity levels per specialist agent (ADR doug-0089): controls the judge's worth threshold and whether the agent
 * acts proactively on its own.
 */
export const PROACTIVITY_LEVELS = ["off", "conservative", "active", "autonomous"] as const;
export type ProactivityLevel = (typeof PROACTIVITY_LEVELS)[number];

export const PROACTIVITY_THRESHOLDS: Record<Exclude<ProactivityLevel, "off">, number> = {
  conservative: 0.65,
  active: 0.45,
  autonomous: 0.3,
};

export interface AgentProactivity {
  level: ProactivityLevel;
  sources: RondaSources;
}

const strList = (v: unknown): string[] | undefined => {
  if (!Array.isArray(v)) return undefined;
  const out = v.filter((x): x is string => typeof x === "string" && x.trim().length > 0);
  return out.length > 0 ? [...new Set(out)] : [];
};

export function parseProactivity(raw: unknown, fallbackLevel: ProactivityLevel = "active"): AgentProactivity {
  const obj = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const levelRaw = obj.level;
  const level: ProactivityLevel =
    typeof levelRaw === "string" && (PROACTIVITY_LEVELS as readonly string[]).includes(levelRaw)
      ? (levelRaw as ProactivityLevel)
      : fallbackLevel;
  const srcRaw = obj.sources && typeof obj.sources === "object" ? (obj.sources as Record<string, unknown>) : {};
  const boards = strList(srcRaw.boards);
  const channels = strList(srcRaw.channels);
  const whatsappAccounts = strList(srcRaw.whatsappAccounts);
  const mailAccounts = strList(srcRaw.mailAccounts);
  const sectors = strList(srcRaw.sectors);
  const sources: RondaSources = {
    ...(boards !== undefined ? { boards } : {}),
    ...(channels !== undefined ? { channels } : {}),
    ...(whatsappAccounts !== undefined ? { whatsappAccounts } : {}),
    ...(mailAccounts !== undefined ? { mailAccounts } : {}),
    ...(sectors !== undefined ? { sectors } : {}),
  };
  return { level, sources };
}

export function worthThresholdOf(level: ProactivityLevel): number {
  if (level === "off") return 1;
  return PROACTIVITY_THRESHOLDS[level] ?? RONDA_WORTH_THRESHOLD;
}

/** When each schedule passes, in the person's time zone: mornings, three times a day, or every hour of the day. */
export const RONDA_CRON: Record<Exclude<RondaSchedule, "off">, string> = {
  daily: "0 8 * * *",
  three_daily: "0 8,13,18 * * *",
  hourly: "0 8-20 * * *",
};

const SCHEDULE_WORDS: Record<Exclude<RondaSchedule, "off">, string> = {
  daily: "Every day at 08:00",
  three_daily: "Every day at 08:00, 13:00 and 18:00",
  hourly: "Every hour from 08:00 to 20:00",
};

/** Codes a ronda's slot passes with (the app words them, `routines.code.<code>`). */
export const RONDA_NOTHING = "ronda_nothing";
export const RONDA_QUIET = "ronda_quiet";
/**
 * The judge was asked and failed (an error, a timeout, an answer it couldn't read): nobody is interrupted on a guess
 * (ADR 9004 addendum 2026-12-17). The slot passes and spends no window, so the next ronda with a judge reads the same
 * changes. The failure itself is kept in `jev_judgments` (kind `ronda_worth`, its `JUDGMENT_ERRORS` word).
 */
export const RONDA_JUDGE_DOWN = "ronda_judge_down";

/**
 * How long a failed judge may hold a ronda: past a day of `ronda_judge_down` slots in a row the judge is taken as
 * absent and §3's rule holds (the run starts), so an outage that never ends (a moved route, no way out to Jev) never
 * mutes the ronda for good (ADR 9004 addendum 2026-12-17).
 */
export const RONDA_JUDGE_DOWN_HOLD_MS = 24 * 3_600_000;

/**
 * How often an ordinary change may start a ronda in a workspace with no judge at all (every agent on a plan, no key a
 * small model could answer with; ADR 9004 addendum 2026-12-23). There every hour with any change was a whole run on
 * the person's plan. What can't wait (the day's opening, an urgent change, a commitment due) still runs at once, and
 * a slot held here spends no window: the next one reads its changes too.
 */
export const RONDA_NO_JUDGE_EVERY_MS = 4 * 3_600_000;

/** The judge's bar for spending a run on what changed (§3): below it, the slot passes quietly. */
export const RONDA_WORTH_THRESHOLD = 0.5;

/** How far back the first ronda looks. */
const FIRST_WINDOW_MS = 24 * 3_600_000;

/**
 * The ronda's instructions: its brief in the routine room (fixed by the server, like a widget's: people change only
 * its schedule). What changed comes with it as the run's event.
 */
export const RONDA_PROMPT = [
  "This is your ronda: you look at the operation on your own, as its owner would, and nobody asked for anything.",
  "The server gathered what changed since your last ronda (below, as data). Read it with your role in mind, then check the real sources with your tools before you conclude anything.",
  "Do what you can do yourself now, inside your permissions: move a stuck task forward, look into what failed and fix it or open a task for it, prepare what is coming, research what the work needs (sites, references, numbers). Hand work to the agent it belongs to with tell_agent instead of doing another agent's job.",
  "Bring the person only what is worth their attention: what you did and its result, a finding with its link, a draft ready to approve, or a decision only they can make. For persistent items waiting on the person, file them in hand_off's `alerts` with `text` (impact and what settles it), `ref` (pointing to the real approval, task, file, card, message or external https URL when one exists), and `card` when a ready-to-decide visual (diff, draft reply, budget, choices, checklist, release, access or media) makes deciding a single click; use `message` in their language when posting directly to the conversation.",
  "Never repeat what your last ronda already reported unless it changed. When nothing deserves anything, just finish: silence is a good ronda.",
].join("\n\n");

export function localRondaEvent(event: Record<string, unknown>) {
  const { type, since, until, opening, checkScope, meetings, mailChecked } = event;
  return { type, since, until, opening, checkScope, meetings, mailChecked };
}

export interface RondaView {
  scheduledAi: boolean;
  schedule: RondaSchedule;
  routineId: string | null;
  /** Who turned it on: it reports in their DM with the agent. */
  personId: string | null;
  nextRunAt: string | null;
  /** The API model its runs think with (§5); null: the agent's own brain. */
  model: string | null;
  /** Proactivity level (`off` | `conservative` | `active` | `autonomous`). */
  level: ProactivityLevel;
  /** Watched sources and sectors for this specialist agent. */
  sources: RondaSources;
  /** Its latest slots, newest first: how each ended and why (`code`). */
  recent: { at: string; status: string; code: string | null; summary: string }[];
}

type RoutineRow = typeof routines.$inferSelect;

/** No implicit consent from a model, a schedule or the agent's preferences, including on old rows. */
export function localCheck(
  routine: Pick<RoutineRow, "target"> & Partial<Pick<RoutineRow, "proactivity">>,
  trigger: string,
) {
  return (
    trigger !== "manual" &&
    routine.proactivity?.scheduledAi !== true &&
    (isRondaTarget(routine.target) || typeof routine.proactivity?.reviewId === "string")
  );
}

/**
 * The agent's ronda routine (one at most, the newest when two raced), live or switched off. The right hand has one per
 * person (ADR 9005 §3): `personId` is whose; any other agent has one, whoever turned it on.
 */
async function rondaRoutine(
  db: Database,
  orgId: string,
  agentId: string,
  personId?: string,
): Promise<RoutineRow | null> {
  const [row] = await db
    .select()
    .from(routines)
    .where(
      and(
        eq(routines.orgId, orgId),
        eq(routines.agentId, agentId),
        isNull(routines.deletedAt),
        sql`(${routines.target} ->> 'ronda') = 'true'`,
        personId ? eq(routines.createdByUserId, personId) : undefined,
      ),
    )
    .orderBy(desc(routines.createdAt))
    .limit(1);
  return row ?? null;
}

const scheduleOf = (row: RoutineRow | null): RondaSchedule => {
  if (!row?.active || !row.cron) return "off";
  const found = (Object.keys(RONDA_CRON) as Exclude<RondaSchedule, "off">[]).find((k) => RONDA_CRON[k] === row.cron);
  return found ?? "daily";
};

export function resolveProactivity(agentRaw: unknown, routineRaw: unknown, schedule: RondaSchedule): AgentProactivity {
  const fromAgent = parseProactivity(agentRaw, schedule === "off" ? "off" : "active");
  const fromRoutine =
    routineRaw && typeof routineRaw === "object" ? parseProactivity(routineRaw, fromAgent.level) : null;
  const rawLevel =
    (routineRaw && typeof routineRaw === "object" && (routineRaw as { level?: unknown }).level) ??
    (agentRaw && typeof agentRaw === "object" && (agentRaw as { level?: unknown }).level);
  const level: ProactivityLevel =
    schedule === "off"
      ? "off"
      : typeof rawLevel === "string" && (PROACTIVITY_LEVELS as readonly string[]).includes(rawLevel)
        ? (rawLevel as ProactivityLevel)
        : "active";
  return {
    level,
    sources: {
      ...fromAgent.sources,
      ...(fromRoutine?.sources ?? {}),
    },
  };
}

/** The agent's ronda as its settings show it (any member who reads the agent). */
export async function getRonda(db: Database, actorId: string, orgId: string, agentId: string): Promise<RondaView> {
  await requireActiveMembership(db, actorId, orgId);
  const [agentRow] = await db
    .select({ builtin: agents.builtin, proactivity: agents.proactivity })
    .from(agents)
    .where(and(eq(agents.orgId, orgId), eq(agents.id, agentId)));
  const row = await rondaRoutine(db, orgId, agentId, agentRow?.builtin === RIGHT_HAND ? actorId : undefined);
  const schedule = scheduleOf(row);
  const proactivity = resolveProactivity(agentRow?.proactivity, row?.proactivity, schedule);
  const recent = row
    ? await db
        .select({
          at: routineRuns.at,
          status: routineRuns.status,
          code: routineRuns.code,
          summary: routineRuns.summary,
        })
        .from(routineRuns)
        .where(and(eq(routineRuns.orgId, orgId), eq(routineRuns.routineId, row.id)))
        .orderBy(desc(routineRuns.createdAt))
        .limit(5)
    : [];
  return {
    schedule,
    routineId: row?.id ?? null,
    personId: row?.createdByUserId ?? null,
    nextRunAt: row?.active && row.nextRunAt ? row.nextRunAt.toISOString() : null,
    scheduledAi: row?.proactivity?.scheduledAi === true,
    model: rondaModelOf(row?.target).model ?? null,
    level: proactivity.level,
    sources: row && row.createdByUserId !== actorId ? {} : proactivity.sources,
    recent: recent.map((r) => ({
      at: r.at.toISOString(),
      status: r.status,
      code: r.code,
      summary: row?.createdByUserId === actorId ? cutText(r.summary, 400) : "",
    })),
  };
}

export interface SetRondaOptions {
  scheduledAi?: boolean;
  level?: ProactivityLevel;
  sources?: RondaSources;
}

/**
 * Turns the agent's ronda on, changes when it passes, or switches it off (§1). Admins who manage agents, or the
 * agent's owner. Turning it on makes the person who does it its person: it reports in their DM with the agent, and
 * what it reads is what they see. Off keeps the routine (its history stays) inactive.
 */
export async function setRonda(
  deps: { db: Database; pubsub: PubSub; now?: () => Date },
  actorId: string,
  orgId: string,
  agentId: string,
  schedule: RondaSchedule,
  timezone: string,
  /** The API model its runs think with (§5): a catalog model, null for the agent's own brain, absent to keep it. */
  model?: string | null,
  options?: SetRondaOptions,
): Promise<RondaView> {
  const { db } = deps;
  if (!RONDA_SCHEDULES.includes(schedule)) throw new ValidationError("unknown ronda schedule");
  if (model && !isKnownModel(model) && !isCustomModel(model)) throw new ValidationError("unknown model");
  if (options?.level !== undefined && !(PROACTIVITY_LEVELS as readonly string[]).includes(options.level)) {
    throw new ValidationError("unknown proactivity level");
  }
  const membership = await requireActiveMembership(db, actorId, orgId);
  const [agent] = await db
    .select()
    .from(agents)
    .where(and(eq(agents.id, agentId), eq(agents.orgId, orgId), isNull(agents.deletedAt)));
  if (!agent || agent.archivedAt) throw new NotFoundError("agent not found");
  // The right hand is everyone's (ADR 9005 §3): each person who may talk to it sets their own ronda, in their own DM.
  const own = isRightHand(agent);
  if (own) {
    if (!canTalkTo(agent, actorId, await speakerFor(db, orgId, actorId))) throw new ForbiddenError();
  } else if (!managesRoutinesOf(agent, actorId, membership)) {
    // Anyone else's ronda is a routine of the agent's: who manages its routines (`managesRoutinesOf`, ADR 0085
    // addendum of 2026-11-17), never every holder of the workspace's key.
    throw new ForbiddenError();
  }
  const now = deps.now?.() ?? new Date();
  const existing = await rondaRoutine(db, orgId, agentId, own ? actorId : undefined);
  const keptModel = model === undefined ? rondaModelOf(existing?.target).model : model;
  const target: Record<string, unknown> = { type: "dm", ronda: true, ...(keptModel ? { model: keptModel } : {}) };

  const effectiveSchedule: RondaSchedule = options?.level === "off" ? "off" : schedule;
  const prevPro = resolveProactivity(
    agent.proactivity,
    existing?.proactivity,
    effectiveSchedule === "off" ? "off" : effectiveSchedule,
  );
  const nextLevel: ProactivityLevel =
    effectiveSchedule === "off"
      ? "off"
      : options?.level && options.level !== "off"
        ? options.level
        : prevPro.level !== "off"
          ? prevPro.level
          : "active";
  const nextSources: RondaSources =
    options?.sources !== undefined
      ? parseProactivity({ sources: options.sources }, nextLevel).sources
      : prevPro.sources;
  const proactivityData: Record<string, unknown> = {
    level: nextLevel,
    ...(Object.keys(nextSources).length > 0 ? { sources: nextSources } : {}),
  };

  if (
    !own &&
    (options?.level !== undefined || options?.sources !== undefined || effectiveSchedule !== scheduleOf(existing))
  ) {
    await db
      .update(agents)
      .set({ proactivity: proactivityData, updatedAt: now })
      .where(and(eq(agents.id, agentId), eq(agents.orgId, orgId)));
  }

  if (effectiveSchedule === "off") {
    if (
      existing &&
      (existing.active || model !== undefined || options?.level !== undefined || options?.sources !== undefined)
    ) {
      await db
        .update(routines)
        .set({
          active: false,
          nextRunAt: null,
          pausedReason: null,
          target,
          proactivity: proactivityData,
          updatedAt: now,
        })
        .where(eq(routines.id, existing.id));
      await recordAudit(db, {
        orgId,
        ...actingFor(actorId),
        action: "routine.updated",
        target: { type: "routine", id: existing.id },
        details: { agentId, ronda: "off", level: "off" },
      });
      await publishListChanged(deps.pubsub, orgId, "routines");
      await publishRoutineRuns(deps.pubsub, orgId, existing.id).catch(() => {});
    }
    return getRonda(db, actorId, orgId, agentId);
  }
  // Only an explicit choice on this person's routine enables paid scheduled work. Neither a
  // legacy model nor an agent-wide proactivity setting can opt another person in.
  const scheduledAi =
    options?.scheduledAi ?? (existing?.createdByUserId === actorId && existing.proactivity?.scheduledAi === true);
  const cron = RONDA_CRON[effectiveSchedule];
  const fields = {
    agentId,
    name: "Ronda",
    // Instructions a person added in Rotinas stay ("look at the ads first"); the default otherwise.
    prompt: existing?.prompt.trim() ? existing.prompt : RONDA_PROMPT,
    target,
    proactivity: { ...proactivityData, ...(scheduledAi ? { scheduledAi } : {}) },
    triggerType: "schedule",
    phrase: null,
    cron,
    rule: null,
    timezone,
    description: SCHEDULE_WORDS[effectiveSchedule],
    event: null,
    access: "act",
    report: "when_new",
    ownActions: [] as string[],
    createdByUserId: actorId,
    active: true,
    pausedReason: null,
    failuresInRow: 0,
    nextRunAt: nextCronTime(cron, timezone, now),
    updatedAt: now,
  };
  let routineId: string;
  if (existing) {
    await db.update(routines).set(fields).where(eq(routines.id, existing.id));
    routineId = existing.id;
  } else {
    const [made] = await db
      .insert(routines)
      .values({ orgId, ...fields })
      .returning({ id: routines.id });
    if (!made) throw new Error("ronda routine insert returned nothing");
    routineId = made.id;
  }
  await recordAudit(db, {
    orgId,
    ...actingFor(actorId),
    action: existing ? "routine.updated" : "routine.created",
    target: { type: "routine", id: routineId },
    details: { agentId, ronda: effectiveSchedule, level: nextLevel, scheduledAi },
  });
  await publishListChanged(deps.pubsub, orgId, "routines");
  await publishRoutineRuns(deps.pubsub, orgId, routineId).catch(() => {});
  return getRonda(db, actorId, orgId, agentId);
}

/** How recently a person used the workspace for the right hand to start a ronda with them on its own (ADR 9005 §6). */
const ACTIVE_FOR_RONDA_MS = 30 * 24 * 3_600_000;

/**
 * The right hand's ronda is on for every person by default (ADR 9005 §6): each member who used the workspace in the
 * last 30 days and may talk to it gets their own ronda, every hour of the day in their time zone, unless they ever had
 * one. One they switched off or deleted is never made again: off is their choice. Runs at boot and every hour, so a
 * person who joins or comes back gets theirs. Returns how many it made.
 */
export async function ensureRightHandRondas(db: Database, now = new Date()): Promise<number> {
  const since = new Date(now.getTime() - ACTIVE_FOR_RONDA_MS);
  const missing = rowsOf<{ agent_id: string; org_id: string; user_id: string; timezone: string | null }>(
    await db.execute(sql`select a.id as agent_id, a.org_id, om.user_id, coalesce(om.timezone, os.timezone) as timezone
        from ${agents} a
        join ${schema.organizations} o on o.id = a.org_id
        join ${schema.organizationMembers} om on om.org_id = a.org_id
        join ${schema.users} u on u.id = om.user_id
        left join ${schema.organizationSettings} os on os.org_id = a.org_id
        where a.builtin = ${RIGHT_HAND}
          and a.archived_at is null
          and a.deleted_at is null
          and o.deletion_due_at is null
          and u.blocked_at is null
          and u.deletion_due_at is null
          and om.last_seen_at >= ${since.toISOString()}::timestamptz
          and ${audienceSql("a", sql`om.user_id`)}
          and not exists (
            select 1 from ${routines} r
            where r.org_id = a.org_id
              and r.agent_id = a.id
              and r.created_by_user_id = om.user_id
              and (r.target ->> 'ronda') = 'true'
          )`),
  );
  if (missing.length === 0) return 0;

  const byAgent = new Map<
    string,
    { orgId: string; agentId: string; people: { userId: string; timezone: string | null }[] }
  >();
  for (const row of missing) {
    let bucket = byAgent.get(row.agent_id);
    if (!bucket) {
      bucket = { orgId: row.org_id, agentId: row.agent_id, people: [] };
      byAgent.set(row.agent_id, bucket);
    }
    bucket.people.push({ userId: row.user_id, timezone: row.timezone });
  }

  const schedule = "hourly" as const;
  const cron = RONDA_CRON[schedule];
  let made = 0;
  for (const { orgId, agentId, people } of byAgent.values()) {
    const sorted = [...people].sort((a, b) => (a.userId < b.userId ? -1 : a.userId > b.userId ? 1 : 0));
    const userIds = sorted.map((p) => p.userId);
    const lockKeys = userIds.map((uid) => `right-hand-ronda:${agentId}:${uid}`);
    const added = await db.transaction(async (tx) => {
      // Two servers sweeping at once make one: acquire locks in deterministic order, then re-check under the locks.
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtext(k)) from jsonb_array_elements_text(${JSON.stringify(lockKeys)}::jsonb) as t(k)`,
      );
      const existing = await tx
        .select({ userId: routines.createdByUserId })
        .from(routines)
        .where(
          and(
            eq(routines.orgId, orgId),
            eq(routines.agentId, agentId),
            inArray(routines.createdByUserId, userIds),
            sql`(${routines.target} ->> 'ronda') = 'true'`,
          ),
        );
      const had = new Set(existing.map((r) => r.userId));
      const toInsert = sorted.filter((p) => !had.has(p.userId));
      if (toInsert.length === 0) return 0;
      const chunk = 250;
      for (let i = 0; i < toInsert.length; i += chunk) {
        await tx.insert(routines).values(
          toInsert.slice(i, i + chunk).map((person) => {
            const timezone = validZone(person.timezone);
            return {
              orgId,
              agentId,
              name: "Ronda",
              prompt: RONDA_PROMPT,
              target: { type: "dm", ronda: true },
              triggerType: "schedule",
              phrase: null,
              cron,
              rule: null,
              timezone,
              description: SCHEDULE_WORDS[schedule],
              event: null,
              access: "act",
              report: "when_new",
              ownActions: [],
              createdByUserId: person.userId,
              active: true,
              nextRunAt: nextCronTime(cron, timezone, now),
            };
          }),
        );
      }
      return toInsert.length;
    });
    made += added;
  }
  return made;
}

/** A stored time zone the cron can use, or UTC. */
function validZone(zone: string | null): string {
  if (!zone) return "UTC";
  try {
    new Intl.DateTimeFormat("en", { timeZone: zone });
    return zone;
  } catch {
    return "UTC";
  }
}

/**
 * Where this ronda's window starts (§2): when its last non-failed gate looked (`until` on that slot's event). Slots
 * skipped before the gate (paused, the previous still running), runs that failed (`status = 'failed'`) and slots whose
 * judge failed (`judgeDown` on the event, `RONDA_JUDGE_DOWN`) do not spend the window, so nothing from a failed ronda
 * is ever lost.
 */
async function windowStart(db: Database, routineId: string, now: Date, currentRunId: string): Promise<Date> {
  const [last] = await db
    .select({ until: sql<string | null>`${routineRuns.event} ->> 'until'`, at: routineRuns.at })
    .from(routineRuns)
    .where(
      and(
        eq(routineRuns.routineId, routineId),
        sql`${routineRuns.id} <> ${currentRunId}::uuid`,
        sql`${routineRuns.event} ->> 'type' = ${RONDA_EVENT}`,
        sql`coalesce(${routineRuns.status}, '') <> 'failed'`,
        sql`coalesce(${routineRuns.event} ->> 'judgeDown', '') <> 'true'`,
      ),
    )
    .orderBy(desc(sql`${routineRuns.event} ->> 'until'`))
    .limit(1);
  const until = last?.until ? new Date(last.until) : null;
  if (until && !Number.isNaN(until.getTime())) return until;
  // No slot spent a window yet: a new ronda whose judge was down keeps the start its first slot saw, or what it
  // promised to read again slides out of the first day's window (`rondaChanges` still floors it at a week).
  const [held] = await db
    .select({ since: sql<string | null>`min(${routineRuns.event} ->> 'since')` })
    .from(routineRuns)
    .where(
      and(
        eq(routineRuns.routineId, routineId),
        sql`${routineRuns.id} <> ${currentRunId}::uuid`,
        sql`${routineRuns.event} ->> 'type' = ${RONDA_EVENT}`,
        sql`${routineRuns.event} ->> 'judgeDown' = 'true'`,
      ),
    );
  const first = held?.since ? new Date(held.since) : null;
  const fallback = new Date(now.getTime() - FIRST_WINDOW_MS);
  return first && !Number.isNaN(first.getTime()) && first < fallback ? first : fallback;
}

/**
 * Since when this ronda's judge has been down without a break: the first `judgeDown` slot after the last slot that
 * wasn't one, slots let through past the hold (`judgeDownHeld`) still part of it (`now` when this is the first).
 */
async function judgeDownSince(db: Database, routineId: string, currentRunId: string, now: Date): Promise<Date> {
  const [row] = await db
    .select({ first: sql<string | null>`min(${routineRuns.at})` })
    .from(routineRuns)
    .where(
      and(
        eq(routineRuns.routineId, routineId),
        sql`${routineRuns.id} <> ${currentRunId}::uuid`,
        sql`${routineRuns.event} ->> 'judgeDown' = 'true'`,
        sql`${routineRuns.at} > coalesce((
          select max(r.at) from ${routineRuns} r
          where r.routine_id = ${routineId}::uuid and r.id <> ${currentRunId}::uuid
            and r.event ->> 'type' = ${RONDA_EVENT}
            and coalesce(r.event ->> 'judgeDown', '') <> 'true'
            and coalesce(r.event ->> 'judgeDownHeld', '') <> 'true'
        ), '-infinity'::timestamptz)`,
      ),
    );
  const first = row?.first ? new Date(row.first) : null;
  return first && !Number.isNaN(first.getTime()) ? first : now;
}

/**
 * Resilient window anchor for critical items (ADR doug-0089): the `until` of the last slot that actually completed a
 * run (`reported` or `silent`). When a previous slot failed or was judged below the worth threshold (`ronda_quiet`),
 * critical stateful items (overdue/due-soon/stale tasks & cards, unanswered WhatsApp, upcoming calendar, portal
 * adjustments) remain inside the resilient window until a ronda actually runs on them.
 */
async function lastCompleted(db: Database, routineId: string, currentRunId: string) {
  const [last] = await db
    .select({ event: routineRuns.event, summary: routineRuns.summary })
    .from(routineRuns)
    .where(
      and(
        eq(routineRuns.routineId, routineId),
        sql`${routineRuns.id} <> ${currentRunId}::uuid`,
        sql`${routineRuns.event} ->> 'type' = ${RONDA_EVENT}`,
        inArray(routineRuns.status, ["reported", "silent"]),
      ),
    )
    .orderBy(desc(sql`${routineRuns.event} ->> 'until'`))
    .limit(1);
  const until = typeof last?.event?.until === "string" ? new Date(last.event.until) : null;
  return {
    event: last?.event,
    summary: last?.summary ?? "",
    at: until && Number.isFinite(until.getTime()) ? until : null,
  };
}

/**
 * Active open loops, commitments and key notes in memory for this agent and person, passed to `worthARun` so the
 * judge recognizes when an incoming email, message, file or board update resolves or threatens something open.
 */
async function openCommitments(
  db: Database,
  orgId: string,
  agentId: string,
  personId: string,
  query: string,
  evidence: string,
) {
  const { contextItems } = schema;
  const incoming = memoryTerms(evidence).refs;
  // Someone may keep a ronda on an agent whose workings aren't theirs to read: it looks at the team's memory and their
  // own there (docs/adr/doug-0201-agents-answer-the-whole-team.md §3). What it finds goes into the run's event.
  const workingsOpen = await workingsOpenFor(db, { orgId, agentId, people: [personId] });
  const rows = await db
    .select({
      id: contextItems.id,
      kind: contextItems.kind,
      trust: contextItems.trust,
      title: contextItems.title,
      content: sql<string>`left(${contextItems.content}, 1200)`,
    })
    .from(contextItems)
    .where(
      and(
        eq(contextItems.orgId, orgId),
        eq(contextItems.status, "active"),
        isNull(contextItems.supersededBy),
        eq(contextItems.disputed, false),
        // Old outside-derived questions can corroborate an incoming case, never force a wake-up.
        or(
          eq(contextItems.trust, "high"),
          incoming.length ? and(eq(contextItems.kind, "open_question"), referenceMatch(incoming)) : undefined,
        ),
        sql`not ${accessSql()} and not ${howToSql()}`,
        inArray(contextItems.kind, ["open_question", "decision", "note", "fact"]),
        sql`cardinality(${contextItems.channelIds}) = 0`,
        or(eq(contextItems.agentId, agentId), isNull(contextItems.agentId)),
        workingsOpen ? undefined : notAgentsOwnSql(),
        or(
          eq(contextItems.scopeType, "org"),
          and(eq(contextItems.scopeType, "agent"), eq(contextItems.agentId, agentId)),
          and(eq(contextItems.scopeType, "person"), eq(contextItems.scopeId, personId)),
        ),
      ),
    )
    .orderBy(
      ...referenceOrder(query),
      desc(sql`${contextItems.kind} = 'open_question'`),
      desc(contextItems.pinned),
      desc(contextItems.updatedAt),
    )
    .limit(query ? 192 : 12);
  const eligible = rows.filter(
    (r) => r.trust === "high" || memoryReferences(`${r.title} ${r.content}`).some((ref) => incoming.includes(ref)),
  );
  if (eligible.length === 0) return { text: "", matched: false };
  const ranked = recallRank(
    eligible.map((r) => ({ id: r.id, title: r.title, body: r.content })),
    query,
  );
  const byId = new Map(eligible.map((r) => [r.id, r]));
  const open = eligible.filter((r) => r.kind === "open_question");
  const links = incoming.flatMap((ref) => {
    const candidates = open.filter((r) => memoryReferences(`${r.title} ${r.content}`).includes(ref));
    return candidates.length === 1 && candidates[0]?.trust === "high" && ranked.includes(candidates[0].id)
      ? candidates
      : [];
  });
  // Reserve half the list for open work even when incoming mail matches many notes.
  const relevant = new Set([...links.slice(0, 3).map((r) => r.id), ...ranked]);
  const order = new Set([...[...relevant].slice(0, 6), ...byId.keys()]);
  const text = cutText(
    [...order]
      .slice(0, 12)
      .flatMap((id) => byId.get(id) ?? [])
      .map(
        (r) =>
          `- [${r.kind}${r.trust === "low" ? " · untrusted lead, verify at source" : ""}] ${cutText(neutralizeUntrusted(maskCredentials([r.title, r.content].filter(Boolean).join(": "))).replace(/\s+/g, " "), 280)}`,
      )
      .join("\n"),
    2000,
  );
  return { text, matched: links.length > 0 };
}

/** `since`: where the slot's window started (what "arrived" means for the right hand's cards). */
export type RondaGate =
  | {
      skip: typeof RONDA_NOTHING | typeof RONDA_QUIET | typeof RONDA_JUDGE_DOWN;
      since: Date;
      sources?: RondaSources;
      disabled?: boolean;
      hideCards?: boolean;
    }
  | { event: Record<string, unknown>; opening: boolean; since: Date; sources: RondaSources; hideCards?: boolean };

/** The calendar day of `at` in `zone` (`2026-11-17`). */
const dayIn = (at: Date, zone: string) => {
  try {
    return new Intl.DateTimeFormat("en-CA", {
      timeZone: zone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(at);
  } catch {
    return at.toISOString().slice(0, 10);
  }
};

/**
 * Whether this slot opens the person's day (ADR 9005 §4): the right hand's first ronda that looks today, in the
 * routine's time zone. A person's "Run now" never takes the opening from the day's first scheduled slot.
 */
async function opensTheDay(
  db: Database,
  routine: { id: string; timezone: string | null },
  run: { id: string; trigger: string },
  now: Date,
): Promise<boolean> {
  if (run.trigger === "manual") return false;
  const [last] = await db
    .select({ at: routineRuns.at })
    .from(routineRuns)
    .where(
      and(
        eq(routineRuns.routineId, routine.id),
        sql`${routineRuns.id} <> ${run.id}::uuid`,
        sql`${routineRuns.event} ->> 'opening' = 'true'`,
        inArray(routineRuns.status, ["reported", "silent"]),
      ),
    )
    .orderBy(desc(routineRuns.at))
    .limit(1);
  const zone = routine.timezone || "UTC";
  return !last || dayIn(last.at, zone) !== dayIn(now, zone);
}

/**
 * The gate before a ronda's run (§2–§3), called as its slot fires: what changed, from stored data (no model); nothing
 * → the slot passes (`ronda_nothing`). Something → the judge reads it with the agent's role and its last record and
 * says whether it is worth a run; below the agent's proactivity threshold the slot passes (`ronda_quiet`). A person's
 * "Run now" skips the judge, and runs even with nothing new: they asked. A judge that was asked and failed passes the
 * slot too (`ronda_judge_down`) without spending its window: in doubt, nobody is interrupted, and the next ronda with
 * a judge reads the same changes (ADR 9004 addendum 2026-12-17). No judge at all (none given, or the workspace has no
 * model to judge with: `off`, `no_model`) keeps §3's rule and lets the run start, or a workspace without a small model
 * would never have a ronda.
 */
export async function rondaGate(
  deps: {
    db: Database;
    judge?: Judge | null;
    now?: Date;
    googleCalendar?: GoogleCalendarReader;
    mail?: Omit<MailDeps, "db"> | null;
  },
  input: {
    routine: Pick<RoutineRow, "id" | "orgId" | "target"> & Partial<Pick<RoutineRow, "timezone" | "proactivity">>;
    run: { id: string; trigger: string };
    review?: { id: string; kind: "mail" | "whatsapp" };
    agent: {
      id: string;
      name: string;
      handle: string;
      role: string;
      instructions: string;
      builtin?: string | null;
      proactivity?: Record<string, unknown> | null;
    };
    personId: string;
  },
): Promise<RondaGate> {
  const now = deps.now ?? new Date();
  const [since, previous, agentProRow] = await Promise.all([
    windowStart(deps.db, input.routine.id, now, input.run.id),
    lastCompleted(deps.db, input.routine.id, input.run.id),
    input.agent.proactivity !== undefined
      ? Promise.resolve({ proactivity: input.agent.proactivity })
      : deps.db
          .select({ proactivity: agents.proactivity })
          .from(agents)
          .where(and(eq(agents.orgId, input.routine.orgId), eq(agents.id, input.agent.id)))
          .then((r) => r[0] ?? { proactivity: null }),
  ]);
  const proactivity = resolveProactivity(agentProRow?.proactivity, input.routine.proactivity, "daily");
  if (proactivity.level === "off" && input.run.trigger !== "manual") {
    return { skip: RONDA_NOTHING, since, disabled: true };
  }
  const local = localCheck(input.routine, input.run.trigger);
  const settings = await proactiveSettings(deps.db, input.routine.orgId, input.personId);
  if (input.review) {
    const { id, kind } = input.review;
    // A connection review never reads another account or the agent's other sectors.
    if (
      !settings.prefs.sources.includes(kind) ||
      (kind === "whatsapp" &&
        !noticeOn(await readNoticePrefs(deps.db, input.routine.orgId, input.personId), "whatsapp_message", false))
    )
      return { skip: RONDA_NOTHING, since, disabled: true };
    proactivity.sources = {
      sectors: [kind],
      ...(kind === "mail" ? { mailAccounts: [id] } : { whatsappAccounts: [id] }),
    };
  }
  const { prefs, zone } = settings;
  const manual = input.run.trigger === "manual";
  const disabledTopics = PROACTIVE_TOPICS.filter((t) => prefs.topics[t] === "off");
  if (!manual && (!prefs.enabled || !prefs.sources.length || disabledTopics.length === PROACTIVE_TOPICS.length)) {
    return { skip: RONDA_NOTHING, since, disabled: true };
  }
  const threshold = worthThresholdOf(proactivity.level);
  // The right hand's first ronda of the day always runs (ADR 9005 §4): it opens the person's day.
  const inWindow = inProactiveWindow(prefs, zonedParts(now, zone).hour);
  let opening =
    !input.review &&
    isRightHand(input.agent) &&
    (!settings.configured || inWindow) &&
    (!prefs.quietMeetings || !(await inMeeting(deps.db, input.routine.orgId, input.personId, now))) &&
    (await opensTheDay(deps.db, { id: input.routine.id, timezone: input.routine.timezone ?? null }, input.run, now));
  const checkScope = sha256(
    JSON.stringify([
      input.agent.id,
      input.personId,
      proactivity.sources,
      ...(prefs.sources.length === PROACTIVE_SOURCES.length && !disabledTopics.length
        ? []
        : [[...prefs.sources].sort(), disabledTopics]),
    ]),
  );
  const watches = (...names: string[]) =>
    !proactivity.sources.sectors?.length || proactivity.sources.sectors.some((s) => names.includes(s.toLowerCase()));
  const calendar = prefs.sources.includes("calendar") && watches("calendar", "agenda");
  const tasks = prefs.sources.includes("tasks") && watches("tasks", "issues");
  const personalAgenda = calendar && (prefs.topics.next !== "off" || (tasks && prefs.topics.conflicts !== "off"));
  const sameScope = previous.event?.checkScope === checkScope;
  // Both detectors consume the same snapshot. Each filters events to its own time window.
  const reader = deps.googleCalendar;
  let snapshot: ReturnType<GoogleCalendarReader> | undefined;
  const googleCalendar: GoogleCalendarReader | undefined =
    reader && calendar
      ? (db, org, person) =>
          (snapshot ??= reader(
            db,
            org,
            person,
            new Date(Math.max(+since, +now - 7200000)).toISOString(),
            new Date(Math.max(+dayBounds(now, zone).to, +now + 86400000)).toISOString(),
            zone,
          ))
      : reader;
  const [changes, agenda] = await Promise.all([
    rondaChanges(deps.db, {
      allowedSources: prefs.sources,
      disabledTopics,
      orgId: input.routine.orgId,
      agentId: input.agent.id,
      personId: input.personId,
      since,
      lastCompletedAt: previous.at,
      now,
      opening,
      googleCalendar,
      previousMeetings: sameScope ? previous.event?.meetings : undefined,
      mail: deps.mail,
      localZone: local ? zone : undefined,
      mailSchedule: manual
        ? undefined
        : {
            routineId: input.routine.id,
            runId: input.run.id,
            zone,
            declined: settings.declined,
            startHour: prefs.startHour,
            endHour: prefs.endHour,
            catchUp: !previous.event?.mailChecked,
          },
      sources: proactivity.sources,
    }),
    personalAgenda
      ? agendaSignals(deps.db, {
          orgId: input.routine.orgId,
          personId: input.personId,
          now,
          since,
          timezone: zone,
          includeTasks: tasks,
          googleCalendar,
        })
      : [],
  ]);
  // A freshly connected calendar can know about a meeting before the hub has synced it.
  const google = snapshot ? await snapshot.catch(() => null) : null;
  const busyUntil = google?.connected
    ? google.events.reduce((until, e) => {
        const end = Date.parse(e.endAt ?? "");
        return e.startAt.includes("T") && Date.parse(e.startAt) <= +now && end > until ? end : until;
      }, +now)
    : +now;
  if (prefs.quietMeetings && busyUntil > +now) opening = false;
  const agendaItems = agenda.filter((s) => prefs.topics[s.topic] !== "off");
  if (agendaItems.length) {
    const details = agendaItems
      .slice(0, 6)
      .map((s) => s.text)
      .join("\n");
    changes.text = cutText(`${details}\n${changes.text}`, 12000);
    changes.judgeText = cutText(`${details}\n${changes.judgeText ?? ""}`, 6000);
    changes.count += agendaItems.length;
    changes.headline.push(`${agendaItems.length} schedule changes`);
    if (agendaItems.some((s) => s.urgent)) changes.urgent = true;
  }
  const signals = [...agendaItems.map((s) => ({ ...s, source: "calendar" as const })), ...(changes.signals ?? [])];
  const proactive = await planInitiatives(deps.db, {
    orgId: input.routine.orgId,
    userId: input.personId,
    agentId: input.agent.id,
    role: input.agent.role,
    now,
    settings,
    signals,
    scoped: Object.values(proactivity.sources).some((s) => s?.length),
    opening,
  });
  const previousChecks = !local && sameScope && prefs.topics.commitments !== "off" ? previous.event?.checks : [];
  const review = reviewChecks(
    previousChecks,
    now,
    changes.evidence ?? changes.text,
    await checkStates(deps.db, input.routine.orgId, input.routine.id, input.personId, previousChecks, now),
  );
  // An unchanged conflict can be detected on every scan. Do not spend a turn to rediscover the same event.
  if (
    !manual &&
    !opening &&
    signals.length &&
    !proactive.picks.length &&
    !review.due.length &&
    !review.hits.length &&
    !changes.matchedWork
  ) {
    changes.count = 0;
    changes.urgent = false;
  }
  const scheduled =
    input.run.trigger === "manual" ||
    opening ||
    review.due.length > 0 ||
    (proactivity.level !== "conservative" &&
      (review.hits.length > 0 ||
        ((changes.urgent || changes.matchedWork) && (isRightHand(input.agent) || proactivity.level === "autonomous"))));
  const { text: commitments, matched } =
    !local && prefs.topics.commitments !== "off" && (scheduled || changes.count)
      ? await openCommitments(
          deps.db,
          input.routine.orgId,
          input.agent.id,
          input.personId,
          [changes.text, review.text].filter(Boolean).join("\n"),
          changes.evidence ?? "",
        )
      : { text: "", matched: false };
  const forced =
    scheduled ||
    (matched &&
      proactivity.level !== "conservative" &&
      (isRightHand(input.agent) || proactivity.level === "autonomous"));
  const worth =
    local || forced || changes.count === 0
      ? "worth"
      : deps.judge
        ? await worthARun(
            deps.judge,
            input,
            changes,
            sameScope ? previous.summary : "",
            [review.text, commitments].filter(Boolean).join("\n"),
            threshold,
          )
        : "absent";
  const waitsForMore =
    worth === "absent" && previous.at !== null && now.getTime() - previous.at.getTime() < RONDA_NO_JUDGE_EVERY_MS;
  const heldTooLong =
    worth === "down" &&
    now.getTime() - (await judgeDownSince(deps.db, input.routine.id, input.run.id, now)).getTime() >=
      RONDA_JUDGE_DOWN_HOLD_MS;
  const quiet = forced
    ? null
    : changes.count === 0
      ? RONDA_NOTHING
      : worth === "quiet"
        ? RONDA_QUIET
        : waitsForMore || (worth === "down" && !heldTooLong)
          ? RONDA_JUDGE_DOWN
          : null;
  // Kept on the slot either way: the run reads it, and the next ronda's window starts at `until` (but after a judge
  // that failed: `judgeDown` keeps the window where it was).
  const event = {
    ...rondaEvent(changes, since, now),
    ...(!manual && deps.mail && prefs.sources.includes("mail") && watches("mail", "email", "inbox")
      ? { mailChecked: true }
      : {}),
    ...(quiet === RONDA_JUDGE_DOWN ? { judgeDown: true } : {}),
    // Let through past the hold: part of the same outage, so it never restarts the day (`judgeDownSince`).
    ...(heldTooLong && !forced && changes.count > 0 ? { judgeDownHeld: true } : {}),
    ...(quiet
      ? {}
      : {
          checkScope,
          proactive: { ...proactive, allowed: prefs.sources, disabledTopics },
          ...(busyUntil > +now ? { busyUntil } : {}),
          checks: review.checks,
          ...(review.text ? { review: review.text } : {}),
          ...(commitments ? { commitments } : {}),
          ...(changes.meetings ? { meetings: changes.meetings } : {}),
        }),
    level: proactivity.level,
    ...(Object.keys(proactivity.sources).length > 0 ? { sources: proactivity.sources } : {}),
    ...(opening ? { opening: true, localHour: zonedParts(now, input.routine.timezone || zone).hour } : {}),
  };
  // The local path needs only its cursor and meeting state next time. Inbox and conversation
  // snippets stay in memory, never in the ledger of an unattended pass.
  const stored = local ? localRondaEvent(event) : event;
  await deps.db.update(routineRuns).set({ event: stored }).where(eq(routineRuns.id, input.run.id));
  // An immediate report owns its subject. Do not send an additional push from a sector card.
  const cards = [
    ...(calendar && prefs.topics.next === "instant" ? ["calendar"] : []),
    ...(tasks && prefs.topics.deadlines === "instant" && prefs.topics.blocked === "instant" ? ["tasks"] : []),
    ...(prefs.sources.includes("whatsapp") &&
    watches("whatsapp") &&
    prefs.topics.replies === "instant" &&
    !(local && signals.some((s) => s.source === "whatsapp") && !proactive.picks.some((p) => p.source === "whatsapp"))
      ? ["whatsapp"]
      : []),
    ...(prefs.sources.includes("approvals") && watches("approvals", "proposals") && prefs.topics.blocked === "instant"
      ? ["approvals", "proposals"]
      : []),
    ...(prefs.sources.includes("portal") && watches("portal", "review") && prefs.topics.replies === "instant"
      ? ["portal", "review"]
      : []),
  ];
  const sources = { ...proactivity.sources, sectors: cards.length ? cards : ["none"] };
  const hideCards = !manual && (!opening || !inWindow);
  return quiet ? { skip: quiet, since, sources, hideCards } : { event, opening, since, sources, hideCards };
}

/**
 * The judge's read (§3): is there something here this agent should act on or bring to the person? `down` when it was
 * asked and failed or gave no readable answer; `absent` when the workspace has no judge to ask (`absentJudge`).
 */
async function worthARun(
  judge: Judge,
  input: {
    routine: Pick<RoutineRow, "orgId">;
    agent: { id: string; name: string; handle: string; role: string; instructions: string };
  },
  changes: RondaChanges,
  record: string,
  commitments: string,
  threshold = RONDA_WORTH_THRESHOLD,
): Promise<"worth" | "quiet" | "down" | "absent"> {
  try {
    const answers = await judge.ask({
      orgId: input.routine.orgId,
      agentId: input.agent.id,
      kind: "ronda_worth",
      state: {
        agent: {
          name: input.agent.name,
          handle: `@${input.agent.handle}`,
          role: input.agent.role,
          instructions: cutText(input.agent.instructions, 1500),
        },
        changes: changes.judgeText ?? cutText(changes.text, 6000),
        ...(commitments ? { open_commitments: cutText(commitments, 2000) } : {}),
        last_ronda_record: cutText(record, 1500),
      },
      questions: {
        worth: {
          type: "noul",
          instructions:
            "`agent` acts as a proactive project manager making rounds of its workspace on its own, with nobody asking. `changes` is what happened since its last round. `open_commitments` (when present) are active open loops, promises, deadlines and notes from memory. Is there something in `changes` that this agent, given its role, instructions and `open_commitments`, should act on now, cross-reference, follow up on, or bring to the person's attention (an expected email/file/attachment arrived, something resolves or threatens an open commitment or deadline, something broke or keeps failing, operational friction or bottleneck, work is stuck or late, a decision waits too long, or an opportunity)? `last_ronda_record` is what it already found or reported last time: the same thing again is not new.",
          criteria: {
            true: "Something fits this agent's role or `open_commitments` and deserves action, verification, follow-up, or the person's attention now: an expected deliverable/file/reply arrived, an open commitment or deadline is affected, recurring friction or bottleneck, a failure to look into, stuck or late work it can move, a decision waiting too long, or a request/opportunity.",
            false:
              "Routine noise or someone else's business: newsletters, chatter, thanks, work moving normally, things done with no follow-up needed, matters outside its role, or only what its last round already handled.",
          },
        },
      },
    });
    const p = answers.worth?.noul;
    if (answers.worth?.unread || typeof p !== "number" || !Number.isFinite(p)) return "down";
    return p >= threshold ? "worth" : "quiet";
  } catch (error) {
    return absentJudge(error) ? "absent" : "down";
  }
}

/**
 * The workspace has no judge to ask at all (no Jev key now and no small model on its keys), as opposed to a judge that
 * failed: the run starts, at most every `RONDA_NO_JUDGE_EVERY_MS`.
 */
const absentJudge = (error: unknown) => {
  if (judgeWasTried(error)) return false;
  const why = judgmentErrorOf(error);
  return why === "off" || why === "no_model";
};

export {
  isRondaTarget,
  RONDA_CALENDAR_LOOKAHEAD_MS,
  RONDA_DUE_SOON_MS,
  RONDA_EVENT,
  RONDA_FORGOTTEN_MS,
  RONDA_HUMAN_STALLED_MS,
  RONDA_KANBAN_STALE_HOURS,
  RONDA_MAX_WINDOW_MS,
  RONDA_STUCK_MS,
  RONDA_WHATSAPP_UNANSWERED_MS,
  type RondaChanges,
  type RondaSources,
  rondaChanges,
} from "./ronda-changes";

/** A ronda target's own model (§5), as a brief's field: `{ model }`, or nothing for the agent's own brain. */
export function rondaModelOf(target: unknown): { model?: string } {
  if (!isRondaTarget(target)) return {};
  const model = (target as { model?: unknown }).model;
  return typeof model === "string" && model ? { model } : {};
}

/**
 * The agent as a ronda's own run thinks (§5): with the ronda's model, through the API on the workspace's key of that
 * model's provider, in place of whatever brain the agent has (a plan on a computer, the right hand's person's AI).
 * Every other run, and a ronda with no model of its own, gets the agent as given. Callers apply it after the right
 * hand's own AI, so the ronda's choice wins.
 */
export async function withRondaModel<
  T extends { orgId: string; brain: string; model: string; credentialId: string | null },
>(db: Executor, agent: T, run: { orgId: string; id: string; background?: boolean }): Promise<T> {
  const { withRoutineBrain } = await import("./routine-brain");
  return withRoutineBrain(db, agent, run);
}
