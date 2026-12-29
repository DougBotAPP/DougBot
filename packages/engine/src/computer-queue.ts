import type { PubSub } from "@dougbot/adapters";
import { and, type Database, type Executor, eq, inArray, isNull, or, rowsOf, type SQL, schema, sql } from "@dougbot/db";
import type * as AppApi from "@dougbot/ui/app-api";
import { managesAgentSql } from "./audience";
import { TtlCache } from "./cache";
import { agentsOnlySql } from "./dms";
import { NotFoundError } from "./errors";
import { publishOrgEvent } from "./events";
import { groupBy } from "./groups";
import { requirePermission } from "./organizations";
import { enqueue } from "./outbox";
import { replyThreadOf } from "./runs";

const { agentRuns, agents, channelMembers, channels, machines, messages } = schema;

/**
 * The line for a shared computer's room (ADR 0032, "Calm waits" and "Calm wakes"). The runner admits a turn only
 * while its memory floor holds and keeps no order, so the engine keeps it, in three ranks: runs a person is waiting
 * on, then agents' work a person asked for lately (`transcript.roomAsked`), then the rest; by when each started
 * waiting within a rank. Only the head of the line asks the runner again, and agents' turns start at most
 * `ROOM_ASK_BURST` per `ROOM_ASK_SPACING_MS`, so a burst of mentions reaches the computer a few at a time instead of
 * all refused at once.
 */
export const ROOM_ASK_SPACING_MS = 3_000;

/**
 * Agents' turns that may ask one computer within `ROOM_ASK_SPACING_MS`. More than one: the runner counts each turn
 * it admitted in the last `TURN_SETTLE_MS` against its memory floor before the reading shows it, so a few asking at
 * once can't overfill a small computer, and on a big one a group of agents called together starts together instead
 * of seconds apart (ADR 0032 addendum 2026-11-15).
 */
export const ROOM_ASK_BURST = 4;

/** How soon the next in line is asked after an agent's ask that left room in the burst. */
export const ROOM_BURST_KICK_MS = 300;

/**
 * When a run behind another in line looks again. The line moves by kicks (a turn ended, the spacing is over), so this
 * is only the fallback: polling at the spacing would triple the line's jobs for no earlier start.
 */
export const ROOM_BEHIND_RETRY_MS = 10_000;

/**
 * A run of the last rank waiting this long ranks with work a person asked for, so a steady stream of that work can't
 * keep it in line for good (a run asks for room until it runs).
 */
export const ROOM_RANK_AGE_MS = 10 * 60_000;

const inLine = and(
  eq(agentRuns.status, "waiting_input"),
  sql`${agentRuns.transcript}->'waitingForBrain'->>'code' = 'busy'`,
);
const waitingForRoom = (machineId: string) => and(eq(agentRuns.waitingMachineId, machineId), inLine);
/**
 * The line as people read it: also the run asking from it (`computerWaitOf`), which the computer may still refuse.
 * Read as gone, its row went away at every ask, and a person's message starts one the moment the apps read the line.
 */
const shownInLine = or(inLine, eq(agentRuns.status, "running"));
const waitIdSql = sql<string | null>`${agentRuns.transcript}->'waitingForBrain'->>'waitId'`;
const peopleSql = sql`coalesce((${agentRuns.transcript}->>'roomPeople')::boolean, false)`;
const askedSql = sql`coalesce((${agentRuns.transcript}->>'roomAsked')::boolean, false)`;
/**
 * Its place in the line: since it started waiting for room, or, a wake that waited outside any run first, since then
 * (`roomOrderSince`). The note after `COMPUTER_QUEUE_NOTE_MS` reads `roomWaitSince` alone.
 */
const sinceSql = sql`coalesce((${agentRuns.transcript}->>'roomOrderSince')::bigint, (${agentRuns.transcript}->>'roomWaitSince')::bigint, 0)`;
/** A run's rank in the line: 0 a person waits on it, 1 work a person asked for lately (or waiting long), 2 the rest. */
const rankSql = (now: number) =>
  sql<number>`(case when ${peopleSql} then 0 when ${askedSql} or ${sinceSql} < ${now - ROOM_RANK_AGE_MS}::bigint then 1 else 2 end)`;
export type RoomRank = 0 | 1 | 2;

/** The run first in line for room on this computer, with the wait its job must carry. */
export async function roomHead(
  db: Database,
  machineId: string,
): Promise<{ id: string; orgId: string; waitId: string | null } | null> {
  const [head] = await db
    .select({
      id: agentRuns.id,
      orgId: agentRuns.orgId,
      waitId: waitIdSql,
    })
    .from(agentRuns)
    .where(waitingForRoom(machineId))
    .orderBy(rankSql(Date.now()), sinceSql, agentRuns.id)
    .limit(1);
  return head ?? null;
}

/**
 * A person's message went into this run waiting in line: a person waits on it now, so it goes to the front and looks
 * again at once (the same job as a steered message's). The job tells the line's viewers (`line`), after this commits.
 */
export async function frontOfLine(db: Executor, run: { id: string; orgId: string }, messageId: string) {
  const [row] = await db
    .update(agentRuns)
    .set({ transcript: sql`jsonb_set(${agentRuns.transcript}, '{roomPeople}', 'true'::jsonb)` })
    .where(and(eq(agentRuns.id, run.id), inLine))
    .returning({ waitId: waitIdSql, machineId: agentRuns.waitingMachineId });
  if (!row) return;
  await enqueue(db, {
    orgId: run.orgId,
    kind: "agent_run.execute",
    payload: {
      runId: run.id,
      ...(row.waitId ? { wait: row.waitId } : {}),
      ...(row.machineId ? { line: row.machineId } : {}),
    },
    dedupeKey: `agent_run.execute:${run.id}:steer:${messageId}`,
    maxAttempts: 4,
  });
}

/**
 * Asks the head of the line to look again: now (a turn there ended), or `at` (the spacing is over, or `burst`: the
 * last ask left room for another). One job of each per wait.
 */
export async function kickRoomQueue(db: Database, machineId: string, at?: Date, why: "spaced" | "burst" = "spaced") {
  const head = await roomHead(db, machineId);
  if (!head?.waitId) return;
  await enqueue(db, {
    orgId: head.orgId,
    kind: "agent_run.execute",
    payload: { runId: head.id, wait: head.waitId },
    dedupeKey: `agent_run.execute:${head.id}:room-kick:${head.waitId}:${at ? why : "freed"}`,
    maxAttempts: 4,
    ...(at ? { runAt: at } : {}),
  });
}

/**
 * Whether this run may send its computer turn now. Null: go (its ask is recorded, and the next in line is asked
 * once the spacing is over). Otherwise it is behind: `retryAt` is when it may look again. Behind when a run waiting
 * for room ranks ahead of it (by rank, then the longest wait), or, for agents' work, when `ROOM_ASK_BURST` runs
 * asked this computer in the last `ROOM_ASK_SPACING_MS`. A person's turn never waits for the spacing; the runner's
 * memory floor still decides whether it fits.
 */
export async function roomGate(
  db: Database,
  run: { id: string; orgId: string },
  machineId: string,
  place: { rank: RoomRank; since: number },
): Promise<{ retryAt: number } | null> {
  const now = Date.now();
  const rank = place.rank === 2 && place.since < now - ROOM_RANK_AGE_MS ? 1 : place.rank;
  const behind = await db.transaction(
    async (tx): Promise<{ retryAt: number } | { asked: number; anyWaiting: boolean }> => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`room:${machineId}`}))`);
      const [waiting] = await tx
        .select({
          ahead: sql<boolean>`(${rankSql(now)}, ${sinceSql}, ${agentRuns.id}) < (${rank}::int, ${place.since}::bigint, ${run.id}::uuid)`,
        })
        .from(agentRuns)
        .where(and(waitingForRoom(machineId), sql`${agentRuns.id} <> ${run.id}`))
        .orderBy(rankSql(now), sinceSql, agentRuns.id)
        .limit(1);
      if (waiting?.ahead) return { retryAt: now + ROOM_BEHIND_RETRY_MS };
      let asked = 0;
      if (rank > 0) {
        const askAt = sql`(${agentRuns.transcript}->'roomAsk'->>'at')::bigint`;
        const recent = await tx
          .select({ at: sql<string>`${askAt}` })
          .from(agentRuns)
          .where(
            and(
              eq(agentRuns.orgId, run.orgId),
              eq(agentRuns.status, "running"),
              sql`${agentRuns.id} <> ${run.id}`,
              sql`${agentRuns.transcript}->'roomAsk'->>'machineId' = ${machineId}`,
              sql`${askAt} > ${now - ROOM_ASK_SPACING_MS}::bigint`,
            ),
          )
          .orderBy(sql`${askAt} desc`)
          .limit(ROOM_ASK_BURST);
        // The window frees when the oldest of the burst leaves it.
        if (recent.length >= ROOM_ASK_BURST) {
          return { retryAt: Number((recent[ROOM_ASK_BURST - 1] as { at: string }).at) + ROOM_ASK_SPACING_MS };
        }
        asked = recent.length + 1;
      }
      await tx
        .update(agentRuns)
        .set({
          transcript: sql`jsonb_set(coalesce(${agentRuns.transcript}, '{}'::jsonb), '{roomAsk}', ${JSON.stringify({ machineId, at: now })}::jsonb)`,
        })
        .where(eq(agentRuns.id, run.id));
      return { asked, anyWaiting: Boolean(waiting) };
    },
  );
  if ("retryAt" in behind) return behind;
  // Nothing waiting in line on this computer: skip post-gate queue wakeups.
  if (!behind.anyWaiting) return null;
  // Room left in the burst: the next in line asks right after this one; otherwise once the spacing is over.
  if (behind.asked > 0 && behind.asked < ROOM_ASK_BURST) {
    await kickRoomQueue(db, machineId, new Date(now + ROOM_BURST_KICK_MS), "burst");
  }
  await kickRoomQueue(db, machineId, new Date(now + ROOM_ASK_SPACING_MS));
  return null;
}

/** The computer whose line shows this run: the one it is working on, or the one it waits in line for. */
export function lineMachineOf(run: { transcript: unknown; waitingMachineId: string | null }): string | null {
  const t = run.transcript as { roomAsk?: { machineId?: string }; waitingForBrain?: { code?: string } } | null;
  if (t?.waitingForBrain?.code === "busy" && run.waitingMachineId) return run.waitingMachineId;
  return t?.roomAsk?.machineId ?? null;
}

/** Tells every open app of the workspace that this computer's line changed, so whoever shows it reads it again. */
export async function publishQueueChanged(pubsub: PubSub | undefined, orgId: string, machineId: string) {
  await publishOrgEvent(pubsub, { type: "org.broadcast", orgId, event: { type: "computer.queue", machineId } });
}

/**
 * What a turn on the computer is for, in structured words and never its content: answering a person, asked by
 * another agent, a routine's run, or long work (ADR 0121). The ids are null when the author is gone.
 */
export type QueuePurpose = AppApi.QueuePurpose;

export type QueueWhere = AppApi.QueueWhere;

/** What the caller may do with a row of the line: everyone reads the line, these depend on who reads it. */
export type QueueAccess = AppApi.QueueAccess;

export type QueueWorking = AppApi.QueueWorking;

export type QueueWaiting = AppApi.QueueWaiting;

export type ComputerQueue = AppApi.ComputerQueue;

/**
 * Who sees a run's work, for a select naming its columns: the members of its conversation and, for work no person is
 * a member of (a routine's background run, two agents' private conversation), who manages the agent (`manages`: a
 * value, or SQL per run such as `managesAgentSql`, ADR 0085 addendum of 2026-11-17) and the agent's owner. Other
 * people's DMs stay theirs. The task manager, a task's steps and the rows of the line read it. Never NULL: an agent
 * with no owner would make it so, and `not` of that drops the run from the hidden counts too.
 */
export const seesRunSql = (
  run: { channelId: SQL; kind: SQL; dmKey: SQL; background: SQL; ownerUserId: SQL },
  userId: string,
  orgId: string,
  manages: boolean | SQL<boolean>,
) => sql<boolean>`coalesce(exists (select 1 from ${channelMembers} cm
    where cm.org_id = ${orgId}::uuid and cm.channel_id = ${run.channelId} and cm.user_id = ${userId})
  or ((${run.background} or ${agentsOnlySql(run.kind, run.dmKey)}) and (${manages} or ${run.ownerUserId} = ${userId})), false)`;

/** A running turn's estimated end is never sooner than this from now: an estimate never reads as "any second". */
export const QUEUE_END_FLOOR_MS = 30_000;
/** How many of an agent's latest finished computer turns its typical duration is read from. */
const TYPICAL_TURNS = 20;

/** Median computer-turn durations (ms): per agent, and the org's as the fallback. */
export interface TypicalTurns {
  byAgent: Record<string, number>;
  org: number | null;
}

/**
 * When each running turn should end and each waiting one start, by simulating the computer's slots: each running
 * turn frees one at its expected end, the line takes them in order (the soonest free slot first), and an agent's turn
 * starts at least `ROOM_ASK_SPACING_MS` after the previous ask. A turn past its typical length (`overdue`) has no end
 * to give, and neither has one with no basis (an agent with no history in an org with none): its slot frees at an
 * unknown time, and so does every turn after it. Pure, for a fixed clock.
 */
export function estimateQueue(
  now: number,
  working: readonly { agentId: string; startedAt: number }[],
  waiting: readonly { agentId: string; people: boolean }[],
  typical: TypicalTurns,
  includePredecessors = true,
): { ends: (number | null)[]; overdue: boolean[]; starts: (number | null)[]; after: string[][] } {
  const typicalOf = (agentId: string) => typical.byAgent[agentId] ?? typical.org;
  const expected = working.map((w) => {
    const d = typicalOf(w.agentId);
    return d === null ? null : w.startedAt + d;
  });
  const overdue = expected.map((end) => end !== null && end <= now);
  const ends = expected.map((end, i) => (end === null || overdue[i] ? null : Math.max(end, now + QUEUE_END_FLOOR_MS)));
  // Only the first assignment exposes which running agent freed the slot. Thereafter only the times matter.
  const order = working
    .map((w, i) => ({ ...w, end: ends[i] ?? Infinity }))
    .sort((a, b) => a.end - b.end || a.startedAt - b.startedAt);
  const slots = order.map((w) => w.end);
  let lastAsk = working.reduce((max, w) => Math.max(max, w.startedAt), -Infinity);
  const ahead = new Set<string>();
  const after: string[][] = [];
  const starts = waiting.map((w, i) => {
    if (includePredecessors) {
      after.push(i === 0 && order[0] ? [order[0].agentId] : [...ahead]);
      ahead.add(w.agentId);
    }
    const free = slots[0];
    if (free === undefined || !Number.isFinite(free)) return null;
    const start = Math.max(free, now, w.people ? -Infinity : lastAsk + ROOM_ASK_SPACING_MS);
    lastAsk = start;
    const duration = typicalOf(w.agentId);
    // Replacing the earliest end in a min-heap only requires moving the new value down.
    const end = duration === null ? Infinity : start + duration;
    let at = 0;
    while (at * 2 + 1 < slots.length) {
      const left = at * 2 + 1;
      const child = (slots[left + 1] ?? Infinity) < (slots[left] ?? Infinity) ? left + 1 : left;
      const earlier = slots[child] ?? Infinity;
      if (end <= earlier) break;
      slots[at] = earlier;
      at = child;
    }
    slots[at] = end;
    return start;
  });
  return { ends, overdue, starts, after };
}

// A median of up to 20 turns over 14 days moves little in 10 minutes, and its read decompresses up to 300 finished
// runs' transcripts (about half a second on a busy workspace).
// ponytail: per-process cache; a duration column written when the run ends would spare the transcripts.
const typicalCache = new TtlCache<TypicalTurns>(10 * 60_000, 1000);

/**
 * The median of each agent's latest `TYPICAL_TURNS` finished computer turns, from its ask (`roomAsk.at`) to the
 * run's end, and the org's median over those, from the last 14 days.
 */
export async function typicalTurns(db: Database, orgId: string): Promise<TypicalTurns> {
  return typicalCache.getOrLoad(orgId, async () => {
    const rows = rowsOf<{ agent_id: string | null; ms: string | number | null }>(
      await db.execute(sql`
        with recent as (
          select agent_id, finished_at, transcript from agent_runs
          where org_id = ${orgId}::uuid and status = 'done' and brain is not null and brain <> 'model'
            and finished_at > now() - interval '14 days'
          order by finished_at desc
          limit 300
        ), turns as (
          select agent_id,
            extract(epoch from finished_at) * 1000 - (transcript->'roomAsk'->>'at')::bigint as ms,
            row_number() over (partition by agent_id order by finished_at desc) as n
          from recent
          where transcript ? 'roomAsk'
        )
        select agent_id, percentile_cont(0.5) within group (order by ms) as ms
        from turns where n <= ${TYPICAL_TURNS} and ms > 0
        group by rollup(agent_id)`),
    );
    const out: TypicalTurns = { byAgent: {}, org: null };
    for (const r of rows) {
      if (r.ms === null) continue;
      if (r.agent_id === null) out.org = Number(r.ms);
      else out.byAgent[r.agent_id] = Number(r.ms);
    }
    return out;
  });
}

const purposeOf = (r: {
  workId: string | null;
  background: boolean;
  authorType: string | null;
  authorUserId: string | null;
  authorAgentId: string | null;
  viaRoutine: unknown;
}): QueuePurpose =>
  r.workId
    ? { kind: "work" }
    : r.background || (r.authorType === "person" && r.viaRoutine)
      ? { kind: "routine" }
      : r.authorType === "agent"
        ? { kind: "agent", agentId: r.authorAgentId }
        : { kind: "person", userId: r.authorUserId };

/**
 * A computer's line as every member of the workspace sees it: the turns working on it now and the runs waiting for
 * room, in the order the engine admits them (`roomHead`), with estimates. Only the org's own computers.
 */
export async function computerQueue(
  db: Database,
  actorId: string,
  orgId: string,
  machineId: string,
  now = Date.now(),
): Promise<ComputerQueue> {
  await requirePermission(db, actorId, orgId, "read");
  const [queue] = await computerQueues(db, actorId, orgId, [machineId], now, true);
  if (!queue) throw new NotFoundError("Computer not found", "machine.not_found");
  return queue;
}

/** One read of the turns across all requested lines, so a moving run cannot appear as both working and waiting. */
async function computerQueues(
  db: Database,
  actorId: string,
  orgId: string,
  machineIds: string[],
  now: number,
  includePredecessors: boolean,
): Promise<ComputerQueue[]> {
  const found = await db
    .select({ id: machines.id, name: machines.name })
    .from(machines)
    .where(and(eq(machines.orgId, orgId), inArray(machines.id, machineIds), isNull(machines.deletedAt)));
  if (!found.length) return [];
  const ids = found.map((m) => m.id);
  const manages = managesAgentSql("agents", sql`${actorId}::text`);
  const on = sql<string>`${agentRuns.transcript}->'roomAsk'->>'machineId'`;
  const working = isNull(agentRuns.waitingMachineId);
  const askAt = sql<string | null>`case when ${working} then (${agentRuns.transcript}->'roomAsk'->>'at')::bigint end`;
  const rows = await db
    .select({
      runId: agentRuns.id,
      agentId: agentRuns.agentId,
      channelId: agentRuns.channelId,
      threadRootId: agentRuns.threadRootId,
      triggerMessageId: agentRuns.triggerMessageId,
      replyInThread: agentRuns.replyInThread,
      workId: agentRuns.workId,
      background: agentRuns.background,
      authorType: messages.authorType,
      authorUserId: messages.authorUserId,
      authorAgentId: messages.authorAgentId,
      viaRoutine: sql<unknown>`${messages.meta}->'routine'`,
      ownerUserId: agents.ownerUserId,
      manages,
      sees: seesRunSql(
        {
          channelId: sql`${agentRuns.channelId}`,
          kind: sql`${channels.kind}`,
          dmKey: sql`${channels.dmKey}`,
          background: sql`${agentRuns.background}`,
          ownerUserId: sql`${agents.ownerUserId}`,
        },
        actorId,
        orgId,
        manages,
      ),
      agentsOnly: agentsOnlySql(sql`${channels.kind}`, sql`${channels.dmKey}`),
      machine: sql<string>`coalesce(${agentRuns.waitingMachineId}::text, ${on})`,
      working: sql<boolean>`${working}`,
      askAt,
      people: sql<boolean>`case when ${working} then false else ${peopleSql} end`,
      refused: sql<boolean>`case when ${working} then false else coalesce((${agentRuns.transcript}->>'roomRefused')::boolean, false) end`,
    })
    .from(agentRuns)
    .innerJoin(agents, eq(agents.id, agentRuns.agentId))
    .leftJoin(channels, eq(channels.id, agentRuns.channelId))
    .leftJoin(messages, and(eq(messages.orgId, agentRuns.orgId), eq(messages.id, agentRuns.triggerMessageId)))
    .where(
      and(
        eq(agentRuns.orgId, orgId),
        or(
          and(eq(agentRuns.status, "running"), working, inArray(on, ids)),
          and(shownInLine, inArray(agentRuns.waitingMachineId, ids)),
        ),
      ),
    )
    .orderBy(
      askAt,
      sql`case when not ${working} then ${rankSql(now)} end`,
      sql`case when not ${working} then ${sinceSql} end`,
      agentRuns.id,
    );
  const typical = rows.some((r) => r.working) ? await typicalTurns(db, orgId) : { byAgent: {}, org: null };
  const lines = groupBy(rows, (r) => r.machine);
  const iso = (ms: number | null | undefined) => (ms == null ? null : new Date(ms).toISOString());
  type Turn = (typeof rows)[number];
  const info = (r: Turn) => ({
    runId: r.runId,
    agentId: r.agentId,
    purpose: purposeOf(r),
    where: { channelId: r.channelId, threadId: replyThreadOf(r), agents: r.sees && r.agentsOnly },
    canOpen: r.sees,
    canStop: r.manages === true || r.ownerUserId === actorId || r.authorUserId === actorId,
  });
  return found.map(({ id: machineId, name }) => {
    const turns = lines.get(machineId) ?? [];
    const working = turns.filter((r) => r.working).map((r) => ({ ...r, startedAt: Number(r.askAt) }));
    const waitingRows = turns.filter((r) => !r.working);
    const full = waitingRows.some((r) => r.refused);
    const est = estimateQueue(now, working, full ? waitingRows : [], typical, includePredecessors);
    return {
      machineId,
      name,
      working: working.map((r, i) => ({
        ...info(r),
        startedAt: new Date(r.startedAt).toISOString(),
        estimatedEndAt: iso(est.ends[i]),
        overdue: est.overdue[i] ?? false,
      })),
      waiting: waitingRows.map((r, i) => ({
        ...info(r),
        people: Boolean(r.people),
        position: i + 1,
        estimatedStartAt: full ? iso(est.starts[i]) : null,
        after: full ? (est.after[i] ?? []) : [],
      })),
      full,
    };
  });
}

export type QueuePosition = AppApi.QueuePosition;

/**
 * Each task's place in its computer's line, from the line's own view (`computerQueue`, ADR 0032
 * "Calm waits"): the same order and estimates the line shows, keyed by run id. Only the computers a task waits on.
 */
export async function computerLines(db: Database, userId: string, orgId: string, machineIds: string[]) {
  const places = new Map<string, QueuePosition>();
  if (!machineIds.length || !(await requirePermission(db, userId, orgId, "read").catch(() => null))) return places;
  const now = Date.now();
  const load = (ids: string[]) => computerQueues(db, userId, orgId, ids, now, false);
  // Keep a damaged line from suppressing the others if one computer has unreadable turn data.
  const queues = await load(machineIds).catch(async () =>
    (await Promise.all(machineIds.map((id) => load([id]).catch(() => [])))).flat(),
  );
  for (const queue of queues) {
    for (const w of queue.waiting) {
      places.set(w.runId, {
        machineId: queue.machineId,
        position: w.position,
        of: queue.waiting.length,
        people: w.people,
        estimatedStartAt: w.estimatedStartAt,
      });
    }
  }
  return places;
}

/** The best rank among this agent's runs in a computer's line, null when none is in line. */
export async function agentLineRank(db: Executor, orgId: string, agentId: string): Promise<RoomRank | null> {
  const [row] = await db
    .select({ rank: sql<number | null>`min(${rankSql(Date.now())})` })
    .from(agentRuns)
    .where(and(eq(agentRuns.orgId, orgId), eq(agentRuns.agentId, agentId), inLine));
  return row?.rank == null ? null : (Number(row.rank) as RoomRank);
}

/** For a select naming an agent: its computer has runs waiting for room (it is full, and work queues on it). */
export const computerCrowdedSql = (agentId: SQL) => sql<boolean>`exists (select 1 from ${agentRuns} w
  join ${agents} ca on ca.machine_id = w.waiting_machine_id
  where ca.id = ${agentId} and w.status = 'waiting_input' and w.transcript->'waitingForBrain'->>'code' = 'busy')`;

/** Of these agents, the ones whose computer has runs waiting for room. */
export async function crowdedAgents(db: Executor, orgId: string, agentIds: string[]): Promise<Set<string>> {
  if (agentIds.length === 0) return new Set();
  const rows = await db
    .select({ id: agents.id })
    .from(agents)
    .where(and(eq(agents.orgId, orgId), inArray(agents.id, agentIds), computerCrowdedSql(sql`${agents}.id`)));
  return new Set(rows.map((r) => r.id));
}
