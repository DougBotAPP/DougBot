import type { LiveActivityMessage, LiveActivitySender } from "@dougbot/adapters";
import {
  and,
  asc,
  type Database,
  desc,
  type Executor,
  eq,
  gte,
  inArray,
  isNull,
  lt,
  ne,
  or,
  rowsOf,
  schema,
  sql,
} from "@dougbot/db";
import { botDoAgente, corDoBot } from "@dougbot/ui/brand/dougbot-time";
import { approvalActionTitle } from "./approval-action-title";
import { ForbiddenError, NotFoundError } from "./errors";
import { getMembership } from "./organizations";
import { pushLocale, pushStrings } from "./push-messages";
import { runPlanFromStep } from "./run-plan";
import { type ProofItem, runProof, runProofsBatch } from "./run-proof";
import { outageParkedSql } from "./runs";

const {
  liveActivities,
  agentConsultations,
  agentQuestions,
  agentRuns,
  agentRunSteps,
  agents,
  approvals,
  messages,
  issues,
} = schema;

/**
 * Live Activities on iPhones (docs/adr/doug-0021-lock-screen.md, addendum 2026-12-04). When a person sends work to an
 * agent from the phone, the app starts one activity for that workspace on the lock screen and in the Dynamic Island.
 * It shows the person's own work there from its start (`since`): every run their messages started, the one that matters
 * most in front (`liveSummary`: waiting on them, then at work, then in line; once all ended, the last to end), the
 * others as faces and a count. Everything on it is the run's own: its status, its agent's own line, the steps of its
 * plan (`run-plan.ts`), the question it asked and what it delivered (`run-proof.ts`); nothing is estimated.
 *
 * The app updates it itself while it runs (`GET …/live-activities/state`), and while it is closed the server does,
 * straight to Apple (`syncLiveActivities`), only with its own APNs key: through the push relay there is no sender.
 */

/** Apple ends an activity after eight hours: one still open by then is ended here too. */
export const LIVE_ACTIVITY_MAX_MS = 8 * 3600_000;
/** Work that ended this soon after it started leaves at once (the person likely saw the answer already). */
export const LIVE_ACTIVITY_QUICK_MS = 30_000;
/** How long a finished activity stays on the lock screen, with what was delivered. */
export const LIVE_ACTIVITY_LINGER_MS = 3600_000;
/** Without an update by then, the system shows it as out of date. */
export const LIVE_ACTIVITY_STALE_MS = 15 * 60_000;
/** The same state is sent again this often, so its stale date moves on while the work goes. */
export const LIVE_ACTIVITY_REFRESH_MS = 10 * 60_000;
/** The app says it shows the activity itself (it is open) for this long, and says it again while it stays open. */
export const LIVE_ACTIVITY_PRESENT_MS = 2 * 60_000;
/** Activities read per tick. */
const SYNC_BATCH = 200;
/** The person's runs one activity reads (the newest). */
const LIVE_RUNS = 12;
/** Faces shown together, the front one first. */
export const LIVE_FACES = 3;
/** The words of what was asked, on the activity. */
export const LIVE_TITLE_MAX = 40;
const LINE_MAX = 64;
const DETAIL_MAX = 140;
const ROLE_MAX = 24;
/** Answers the lock screen offers for a question: one row of buttons, short enough to read whole. */
export const LIVE_ANSWERS_MAX = 3;
const ANSWER_MAX = 20;
const ANSWERS_CHARS = 36;
/** Proof items named on a finished activity; the rest are "+N". */
const PROOF_SHOWN = 3;

/** Where the work in front is, as the widget draws it (its color, its face's look, its end). */
export type LivePhase = "queued" | "work" | "wait" | "done" | "stopped" | "failed";

/**
 * The activity's content state, exactly as the widget's Swift `ContentState` decodes it
 * (apps/mobile/targets/live-activity/DougActivityAttributes.swift): change both together, field for field.
 */
export interface LiveState {
  phase: LivePhase;
  /** The agent in front: its face is the app's drawing of it, in the app group (`<agentId>-<look>-<theme>.png`). */
  agentId: string;
  agentName: string;
  /** Its role in a few words ("Vídeo"), "" without one. */
  role: string;
  /** Its own color, "#rrggbb": its initial when no face was drawn. */
  color: string;
  /** The line in the phase's color: its own words or what was asked, after what it is doing. */
  line: string;
  /** The question it asks, in quotes, or what it delivered ("Cobranças.xlsx · PR #42 · +2"); "" for nothing. */
  detail: string;
  /** Its plan's steps done and in all (0 without a plan): the segments. */
  stepsDone: number;
  steps: number;
  /** "3 de 4 · legendas", "" without a plan. */
  stepLine: string;
  /** When the work in front started (seconds since 1970): the time shown counts from it. */
  since: number;
  /** How many of the person's runs are open (in line, at work or waiting on them). */
  open: number;
  /** The agents of the open runs, the one in front first, at most `LIVE_FACES`. */
  faces: string[];
  /** The question's answers the lock screen offers, the first the main one; [] when it offers none. */
  answers: string[];
  /** The question those answers answer; "" without one. */
  questionId: string;
  /** Where a tap opens: the conversation, and its thread when the work is in one (""). */
  channelId: string;
  threadId: string;
  /** What it says once it is out of date (no update reached it in time). */
  stale: string;
}

const OPEN = ["queued", "running", "waiting_approval", "waiting_input"] as const;
const OPEN_PHASES = new Set<LivePhase>(["queued", "work", "wait"]);
/** In front: what waits on the person, then work, then work in line. */
const RANK: Record<LivePhase, number> = { wait: 0, work: 1, queued: 2, failed: 3, done: 3, stopped: 3 };

const clip = (s: string, max: number) => {
  const one = s.replace(/\s+/g, " ").trim();
  if (one.length <= max) return one;
  const cut = one.slice(0, max - 1);
  // On a word when there is one in the last third, never half a word in front of "…".
  const space = cut.lastIndexOf(" ");
  return `${(space > max * 0.66 ? cut.slice(0, space) : cut).trimEnd()}…`;
};

/** What was asked, in a few words: the task's title, else the message without its leading mentions. */
export function liveTitle(input: { issueTitle?: string | null; body?: string | null }): string {
  if (input.issueTitle?.trim()) return clip(input.issueTitle, LIVE_TITLE_MAX);
  return clip((input.body ?? "").replace(/^(\s*@[\w.-]+[,:]?)+/, ""), LIVE_TITLE_MAX);
}

/** The answers a question's buttons can carry on the lock screen: all of them short enough, or none. */
export function liveAnswers(choices: readonly string[] | null | undefined): string[] {
  const list = (choices ?? []).map((c) => c.replace(/\s+/g, " ").trim()).filter(Boolean);
  if (list.length === 0 || list.length > LIVE_ANSWERS_MAX) return [];
  if (list.some((c) => c.length > ANSWER_MAX)) return [];
  return list.reduce((n, c) => n + c.length, 0) > ANSWERS_CHARS ? [] : list;
}

/** A plan's line: "3 de 4 · legendas" (the step under way and its words), "4 de 4" once every step is done. */
export function liveSteps(
  plan: readonly { text: string; state: "done" | "now" | "next" }[] | null,
  locale: string,
): { stepsDone: number; steps: number; stepLine: string } {
  if (!plan || plan.length === 0) return { stepsDone: 0, steps: 0, stepLine: "" };
  const s = pushStrings(pushLocale(locale));
  const done = plan.filter((p) => p.state === "done").length;
  const now = plan.find((p) => p.state === "now");
  const at = now ? Math.min(plan.length, done + 1) : done;
  const step = s.liveStep(Math.max(at, 1), plan.length);
  return {
    stepsDone: done,
    steps: plan.length,
    stepLine: now ? `${step} · ${clip(now.text, 32)}` : step,
  };
}

/** A run as the activity reads it: its row, its agent, what it waits on and what was asked. */
interface LiveRun {
  id: string;
  agentId: string;
  status: string;
  channelId: string;
  threadRootId: string;
  replyInThread: boolean;
  replyMessageId: string | null;
  waitingMachineId: string | null;
  createdAt: Date;
  startedAt: Date | null;
  finishedAt: Date | null;
  pending: { calls?: PendingCall[] } | null;
  brainWait: { code?: string } | null;
  outage: boolean;
  body: string | null;
  issueTitle: string | null;
  agentName: string;
  handle: string;
  role: string;
  builtin: string | null;
  appearance: Record<string, unknown> | null;
  statusText: string | null;
  statusRunId: string | null;
  statusSource: string | null;
}

interface PendingCall {
  waitId?: string;
  approvalId?: string;
  questionId?: string;
  secretRequestId?: string;
  result?: unknown;
}

const openCalls = (r: LiveRun) => (r.pending?.calls ?? []).filter((c) => !c.result);

/**
 * Where a run is for the person who asked: waiting on them (an approval, a question, a secret, their help in the
 * browser, a connection), at work (thinking, or waiting on a colleague's answer), in line (its computer, its plan or
 * its AI), or ended. `colleagueWaits`: the waits that are another agent's answer (`ask_agent`).
 */
export function livePhaseOf(
  run: Pick<LiveRun, "status" | "waitingMachineId" | "pending" | "brainWait" | "outage">,
  colleagueWaits: ReadonlySet<string> = new Set(),
): LivePhase {
  switch (run.status) {
    case "queued":
      return "queued";
    case "running":
      return run.waitingMachineId ? "queued" : "work";
    case "waiting_approval":
      return "wait";
    case "waiting_input": {
      if (run.waitingMachineId || run.brainWait || run.outage) return "queued";
      const calls = openCalls(run as LiveRun);
      if (calls.length === 0) return "work";
      if (calls.some((c) => c.approvalId || c.questionId || c.secretRequestId)) return "wait";
      return calls.every((c) => c.waitId && colleagueWaits.has(c.waitId)) ? "work" : "wait";
    }
    case "done":
      return "done";
    case "canceled":
      return "stopped";
    default:
      return "failed";
  }
}

const seconds = (d: Date) => Math.floor(d.getTime() / 1000);

/** The newest plan of each run (`run-plan.ts`: a computer brain's steps, kept as a `context` step). */
async function plansOf(db: Executor, orgId: string, runIds: string[]) {
  if (runIds.length === 0) return new Map<string, ReturnType<typeof runPlanFromStep>>();
  const rows = await db
    .selectDistinctOn([agentRunSteps.runId], { runId: agentRunSteps.runId, data: agentRunSteps.data })
    .from(agentRunSteps)
    .where(
      and(
        eq(agentRunSteps.orgId, orgId),
        inArray(agentRunSteps.runId, runIds),
        eq(agentRunSteps.kind, "context"),
        sql`${agentRunSteps.data} -> 'plan' is not null`,
      ),
    )
    .orderBy(agentRunSteps.runId, desc(agentRunSteps.seq));
  return new Map(rows.map((r) => [r.runId, runPlanFromStep(r.data)]));
}

/** The person's runs since the activity started: open ones, and ended ones still worth showing. */
async function personRuns(db: Executor, userId: string, orgId: string, since: Date, now: Date): Promise<LiveRun[]> {
  const rows = await db
    .select({
      id: agentRuns.id,
      agentId: agentRuns.agentId,
      status: agentRuns.status,
      channelId: agentRuns.channelId,
      threadRootId: agentRuns.threadRootId,
      replyInThread: agentRuns.replyInThread,
      replyMessageId: agentRuns.replyMessageId,
      waitingMachineId: agentRuns.waitingMachineId,
      createdAt: agentRuns.createdAt,
      startedAt: agentRuns.startedAt,
      finishedAt: agentRuns.finishedAt,
      // Only what the activity reads of the transcript, never the whole of it.
      pending: sql<LiveRun["pending"]>`${agentRuns.transcript} -> 'pending'`,
      brainWait: sql<LiveRun["brainWait"]>`${agentRuns.transcript} -> 'waitingForBrain'`,
      outage: outageParkedSql,
      body: messages.body,
      issueTitle: issues.title,
      agentName: agents.name,
      handle: agents.handle,
      role: agents.role,
      builtin: agents.builtin,
      appearance: agents.appearance,
      statusText: agents.statusText,
      statusRunId: agents.statusRunId,
      statusSource: agents.statusSource,
    })
    .from(agentRuns)
    .innerJoin(messages, and(eq(messages.orgId, agentRuns.orgId), eq(messages.id, agentRuns.triggerMessageId)))
    .innerJoin(agents, and(eq(agents.orgId, agentRuns.orgId), eq(agents.id, agentRuns.agentId)))
    .leftJoin(issues, and(eq(issues.orgId, agentRuns.orgId), eq(issues.id, agentRuns.issueId)))
    .where(
      and(
        eq(agentRuns.orgId, orgId),
        eq(agentRuns.background, false),
        eq(messages.authorUserId, userId),
        gte(agentRuns.createdAt, since),
        or(
          inArray(agentRuns.status, [...OPEN]),
          gte(agentRuns.finishedAt, new Date(now.getTime() - LIVE_ACTIVITY_LINGER_MS)),
        ),
      ),
    )
    .orderBy(desc(agentRuns.createdAt))
    .limit(LIVE_RUNS);
  // A run that never started (released to another, steered away) or ended saying nothing isn't work to show.
  return (rows as LiveRun[]).filter(
    (r) => !(r.status === "canceled" && !r.startedAt) && !(r.status === "done" && !r.replyMessageId),
  );
}

/** What the activity shows now, and whether the work it follows is over. */
export interface LiveSummary {
  state: LiveState;
  /** Nothing open any more: the activity ends with `state`. */
  ended: boolean;
  /** Once ended, how long it stays on the lock screen. */
  dismissInMs: number;
}

const formatProofDetail = (items: readonly ProofItem[]) => {
  const named = items.slice(0, PROOF_SHOWN).map((i) => i.label);
  const more = items.length - named.length;
  return clip([...named, ...(more > 0 ? [`+${more}`] : [])].join(" · "), DETAIL_MAX);
};

function buildLiveSummary(input: {
  runs: LiveRun[];
  open: { run: LiveRun; phase: LivePhase }[];
  front: { run: LiveRun; phase: LivePhase };
  detail: string;
  answers: string[];
  questionId: string;
  plan: ReturnType<typeof runPlanFromStep> | null;
  locale: string;
  since: Date;
  now: Date;
}): LiveSummary {
  const { runs, open, front, detail, answers, questionId, plan, locale, since, now } = input;
  const { run, phase } = front;
  const s = pushStrings(pushLocale(locale));
  const title = liveTitle({ issueTitle: run.issueTitle, body: run.body });
  const after = (lead: string) => (title ? `${lead} · ${title}` : lead);

  const ownWords =
    run.statusSource === "self" && run.statusRunId === run.id && run.statusText?.trim()
      ? clip(run.statusText, LINE_MAX)
      : null;
  const line =
    phase === "work"
      ? (ownWords ?? (title || s.liveWorking))
      : phase === "queued"
        ? after(s.liveQueued)
        : phase === "wait"
          ? after(s.liveWaitsOnYou)
          : phase === "done"
            ? title || s.liveDone
            : phase === "failed"
              ? after(s.liveFailed)
              : after(s.liveStopped);

  const faces = [...new Set([run.agentId, ...open.map((o) => o.run.agentId)])].slice(0, LIVE_FACES);
  const look = run.appearance as Parameters<typeof botDoAgente>[0]["look"];
  const state: LiveState = {
    phase,
    agentId: run.agentId,
    agentName: clip(run.agentName, 32),
    role: clip(run.role, ROLE_MAX),
    color: corDoBot(
      botDoAgente({ name: run.agentName, handle: run.handle, role: run.role, builtin: run.builtin, look }),
    ).toLowerCase(),
    line: clip(line, LINE_MAX),
    detail,
    ...liveSteps(plan, locale),
    since: seconds(run.startedAt ?? run.createdAt),
    open: open.length,
    faces,
    answers,
    questionId,
    channelId: run.channelId,
    threadId: run.replyInThread ? run.threadRootId : "",
    stale: s.liveStale,
  };
  const ended = open.length === 0;
  // Over quickly, or stopped by the person: gone at once. Otherwise it stays an hour, with what was done.
  const ran = (run.finishedAt ?? now).getTime() - since.getTime();
  const dismissInMs =
    !ended || phase === "stopped" || (runs.length === 1 && ran < LIVE_ACTIVITY_QUICK_MS) ? 0 : LIVE_ACTIVITY_LINGER_MS;
  return { state, ended, dismissInMs };
}

/**
 * The person's work in a workspace since `since`, as their activity shows it now; null when there is none to show
 * (every run left out, or none at all).
 */
export async function liveSummary(
  db: Executor,
  input: { userId: string; orgId: string; since: Date; locale: string; now?: Date },
): Promise<LiveSummary | null> {
  const now = input.now ?? new Date();
  const runs = await personRuns(db, input.userId, input.orgId, input.since, now);
  if (runs.length === 0) return null;
  const waiting = runs.filter((r) => r.status === "waiting_input");
  const waitIds = waiting.flatMap((r) => openCalls(r).flatMap((c) => (c.waitId ? [c.waitId] : [])));
  const colleague =
    waitIds.length > 0
      ? await db
          .select({ waitId: agentConsultations.waitId })
          .from(agentConsultations)
          .where(
            and(
              eq(agentConsultations.orgId, input.orgId),
              inArray(
                agentConsultations.askerRunId,
                waiting.map((r) => r.id),
              ),
              inArray(agentConsultations.waitId, waitIds),
            ),
          )
      : [];
  const colleagueWaits = new Set(colleague.map((c) => c.waitId));
  const phased = runs.map((run) => ({ run, phase: livePhaseOf(run, colleagueWaits) }));
  const open = phased.filter((p) => OPEN_PHASES.has(p.phase));
  // In front: what matters most among the open runs (the newest of a kind); once all ended, the last to end.
  const front =
    open.length > 0
      ? [...open].sort((a, b) => RANK[a.phase] - RANK[b.phase] || +b.run.createdAt - +a.run.createdAt)[0]
      : [...phased].sort((a, b) => +(b.run.finishedAt ?? 0) - +(a.run.finishedAt ?? 0))[0];
  if (!front) return null;
  const { run, phase } = front;
  const s = pushStrings(pushLocale(input.locale));

  let detail = "";
  let answers: string[] = [];
  let questionId = "";
  if (phase === "wait") {
    const calls = openCalls(run);
    const asked = calls.flatMap((c) => (c.questionId ? [c.questionId] : []));
    const approval = calls.flatMap((c) => (c.approvalId ? [c.approvalId] : []));
    const [question] =
      asked.length > 0
        ? await db
            .select({ id: agentQuestions.id, text: agentQuestions.text, choices: agentQuestions.choices })
            .from(agentQuestions)
            .where(
              and(
                eq(agentQuestions.orgId, input.orgId),
                inArray(agentQuestions.id, asked),
                eq(agentQuestions.status, "open"),
                // Only a question this person may answer: one for anyone in the conversation, or for them.
                or(isNull(agentQuestions.requestedForUserId), eq(agentQuestions.requestedForUserId, input.userId)),
              ),
            )
            .limit(1)
        : [];
    if (question) {
      detail = s.liveQuote(clip(question.text, DETAIL_MAX));
      answers = liveAnswers(question.choices);
      questionId = answers.length > 0 ? question.id : "";
    } else if (approval.length > 0 || run.status === "waiting_approval") {
      // An approval is decided in the app, never from the lock screen: its title says what, a tap opens it.
      const [row] = await db
        .select({
          tool: approvals.tool,
          title: approvals.title,
          why: approvals.why,
          params: approvals.params,
        })
        .from(approvals)
        .where(
          and(
            eq(approvals.orgId, input.orgId),
            eq(approvals.status, "pending"),
            approval.length > 0 ? inArray(approvals.id, approval) : eq(approvals.runId, run.id),
          ),
        )
        .limit(1);
      if (row) {
        const lang = input.locale.toLowerCase().startsWith("pt") ? "pt" : "en";
        detail = clip(approvalActionTitle(row, lang), DETAIL_MAX);
      }
    }
  } else if (phase === "done") {
    const { items } = await runProof(db, { orgId: input.orgId, id: run.id, channelId: run.channelId });
    detail = formatProofDetail(items);
  }

  const plan = OPEN_PHASES.has(phase) ? ((await plansOf(db, input.orgId, [run.id])).get(run.id) ?? null) : null;
  return buildLiveSummary({
    runs,
    open,
    front,
    detail,
    answers,
    questionId,
    plan,
    locale: input.locale,
    since: input.since,
    now,
  });
}

/** The run a person's message started, with what its activity shows first; null: no run (or not theirs). */
export interface LiveActivityStart {
  runId: string;
  agentId: string;
  agentName: string;
  agentHandle: string;
  /** Where the activity starts following the person's work (seconds since 1970): the app keeps it and sends it back. */
  since: number;
  state: LiveState;
}

/**
 * What the app needs to start an activity for a message the person just sent: the run it started (the first agent's,
 * the person's own work only, never a routine's), the agent, and the first state. Null when it started none, or ended.
 */
export async function liveActivityStartFor(
  db: Database,
  userId: string,
  orgId: string,
  messageId: string,
  locale: string,
): Promise<LiveActivityStart | null> {
  if (!(await getMembership(db, userId, orgId))) throw new ForbiddenError();
  const [message] = await db
    .select({ authorUserId: messages.authorUserId })
    .from(messages)
    .where(and(eq(messages.orgId, orgId), eq(messages.id, messageId)));
  if (!message) throw new NotFoundError("Message not found");
  if (message.authorUserId !== userId) throw new ForbiddenError();
  const [found] = await db
    .select({
      id: agentRuns.id,
      status: agentRuns.status,
      agentId: agentRuns.agentId,
      createdAt: agentRuns.createdAt,
      agentName: agents.name,
      agentHandle: agents.handle,
    })
    .from(agentRuns)
    .innerJoin(agents, and(eq(agents.orgId, agentRuns.orgId), eq(agents.id, agentRuns.agentId)))
    .where(and(eq(agentRuns.orgId, orgId), eq(agentRuns.triggerMessageId, messageId), eq(agentRuns.background, false)))
    .orderBy(asc(agentRuns.createdAt))
    .limit(1);
  if (!found || !(OPEN as readonly string[]).includes(found.status)) return null;
  const since = new Date(found.createdAt.getTime() - 1000);
  const summary = await liveSummary(db, { userId, orgId, since, locale });
  if (!summary || summary.ended) return null;
  return {
    runId: found.id,
    agentId: found.agentId,
    agentName: found.agentName,
    agentHandle: found.agentHandle,
    since: seconds(since),
    state: summary.state,
  };
}

/** The earliest `since` an activity may name: Apple ends activities older than eight hours. */
const sinceFrom = (since: number, now: Date) => new Date(Math.max(since * 1000, now.getTime() - LIVE_ACTIVITY_MAX_MS));

/**
 * What a person's activity shows now, for the app to update it itself (open, or just closed): the same summary the
 * server pushes. Null: nothing to show (the app ends it).
 */
export async function liveActivityStateFor(
  db: Database,
  userId: string,
  orgId: string,
  input: { since: number; locale: string },
  now = new Date(),
): Promise<LiveSummary | null> {
  if (!(await getMembership(db, userId, orgId))) throw new ForbiddenError();
  return liveSummary(db, { userId, orgId, since: sinceFrom(input.since, now), locale: input.locale, now });
}

export interface LiveActivityInput {
  /** The activity's push token (hex). */
  token: string;
  /** Where it follows the person's work from (seconds since 1970), as `…/start` said. */
  since: number;
  appId?: string | null;
  sandbox?: boolean;
  locale: string;
}

/**
 * Registers an activity's push token for the person's work in a workspace. A new token of the same activity (Apple may
 * give another) takes the old one's place. Returns the row's id.
 */
export async function registerLiveActivity(
  db: Database,
  userId: string,
  orgId: string,
  input: LiveActivityInput,
  now = new Date(),
): Promise<string> {
  if (!(await getMembership(db, userId, orgId))) throw new ForbiddenError();
  const since = sinceFrom(input.since, now);
  const values = {
    orgId,
    userId,
    token: input.token,
    since,
    appId: input.appId ?? null,
    apnsSandbox: input.sandbox === true,
    locale: input.locale,
    // A fresh token belongs to an activity the app just started or rolled: it shows it itself until it says otherwise.
    presentUntil: new Date(now.getTime() + LIVE_ACTIVITY_PRESENT_MS),
    state: null,
  };
  return db.transaction(async (tx) => {
    // The same activity's earlier token (same workspace, same start): one row per activity, the newest token.
    await tx
      .update(liveActivities)
      .set({ endedAt: now })
      .where(
        and(
          eq(liveActivities.userId, userId),
          eq(liveActivities.orgId, orgId),
          eq(liveActivities.since, since),
          ne(liveActivities.token, input.token),
          isNull(liveActivities.endedAt),
        ),
      );
    const [row] = await tx
      .insert(liveActivities)
      .values({ ...values, createdAt: now })
      // A token already someone else's is never taken over.
      .onConflictDoUpdate({
        target: liveActivities.token,
        set: { ...values, endedAt: null },
        setWhere: eq(liveActivities.userId, userId),
      })
      .returning({ id: liveActivities.id });
    if (!row) throw new ForbiddenError();
    return row.id;
  });
}

/**
 * The app shows the activity itself (`present`: it is open and updates it) or no longer does (it went to the
 * background): the server pushes only while nobody else does, and its first push after that repeats the whole state.
 */
export async function setLiveActivityPresence(
  db: Database,
  userId: string,
  token: string,
  present: boolean,
  now = new Date(),
): Promise<boolean> {
  const rows = await db
    .update(liveActivities)
    .set({ presentUntil: present ? new Date(now.getTime() + LIVE_ACTIVITY_PRESENT_MS) : null, state: null })
    .where(and(eq(liveActivities.userId, userId), eq(liveActivities.token, token), isNull(liveActivities.endedAt)))
    .returning({ id: liveActivities.id });
  return rows.length > 0;
}

/** The person ended an activity on the phone (or the app found it gone): nothing more is sent to it. */
export async function endLiveActivity(db: Database, userId: string, token: string, now = new Date()) {
  const rows = await db
    .update(liveActivities)
    .set({ endedAt: now })
    .where(and(eq(liveActivities.userId, userId), eq(liveActivities.token, token), isNull(liveActivities.endedAt)))
    .returning({ id: liveActivities.id });
  return rows.length > 0;
}

export interface LiveSyncDeps {
  db: Database;
  /** Straight to Apple (`createApnsPushSender().liveActivities`); absent: nothing is sent, nothing ends here. */
  sender?: LiveActivitySender | null;
  now?: () => Date;
}

/** Field by field: the database keeps a JSON object's keys in its own order. */
export function sameLiveState(a: Record<string, unknown> | null, b: LiveState): boolean {
  return (
    a !== null && (Object.keys(b) as (keyof LiveState)[]).every((k) => JSON.stringify(a[k]) === JSON.stringify(b[k]))
  );
}

/**
 * Apple budgets the pushes that light the screen (priority 10): only what the person must see goes so, a new wait on
 * them and the end. Everything else, and the first push after the app stops showing it (`before` null: it repeats
 * what the app showed), goes at 5.
 */
export function liveUrgent(before: Record<string, unknown> | null, next: LiveState): boolean {
  if (!before || next.phase !== "wait") return false;
  return before.phase !== "wait" || before.agentId !== next.agentId || before.questionId !== next.questionId;
}

/** In-process single-flight guard per DB handle so slow APNs ticks never stack on the 5 s worker timer. */
const syncingDbs = new WeakSet<Database>();

const toDate = (v: Date | string): Date => (v instanceof Date ? v : new Date(v));
const toDateOrNull = (v: Date | string | null | undefined): Date | null => (v == null ? null : toDate(v));

interface BatchedRunRow {
  activity_id: string;
  id: string;
  agent_id: string;
  status: string;
  channel_id: string;
  thread_root_id: string;
  reply_in_thread: boolean;
  reply_message_id: string | null;
  waiting_machine_id: string | null;
  created_at: Date | string;
  started_at: Date | string | null;
  finished_at: Date | string | null;
  pending: LiveRun["pending"];
  brain_wait: LiveRun["brainWait"];
  outage: boolean;
  body: string | null;
  issue_title: string | null;
  agent_name: string;
  handle: string;
  role: string;
  builtin: string | null;
  appearance: Record<string, unknown> | null;
  status_text: string | null;
  status_run_id: string | null;
  status_source: string | null;
}

type ActivityRow = typeof liveActivities.$inferSelect;

/**
 * Phase 1: Batched read of all open activities' runs, consultations, questions, approvals, delivery proofs, and plans.
 * Runs outside any DB transaction so APNs latency never holds a transaction or advisory lock.
 */
async function batchLiveSummaries(
  db: Executor,
  rows: readonly ActivityRow[],
  now: Date,
): Promise<Map<string, LiveSummary | null>> {
  const summaries = new Map<string, LiveSummary | null>();
  if (rows.length === 0) return summaries;

  const lingerCutoffIso = new Date(now.getTime() - LIVE_ACTIVITY_LINGER_MS).toISOString();
  const specs = rows.map((a) => ({
    activity_id: a.id,
    org_id: a.orgId,
    user_id: a.userId,
    since: (a.since ?? a.createdAt).toISOString(),
  }));

  const rawRuns = rowsOf<BatchedRunRow>(
    await db.execute(sql`
      select a.activity_id, r.*
      from jsonb_to_recordset(${JSON.stringify(specs)}::jsonb)
        as a(activity_id uuid, org_id uuid, user_id text, since timestamptz)
      cross join lateral (
        select
          agent_runs.id,
          agent_runs.agent_id,
          agent_runs.status,
          agent_runs.channel_id,
          agent_runs.thread_root_id,
          agent_runs.reply_in_thread,
          agent_runs.reply_message_id,
          agent_runs.waiting_machine_id,
          agent_runs.created_at,
          agent_runs.started_at,
          agent_runs.finished_at,
          agent_runs.transcript -> 'pending' as pending,
          agent_runs.transcript -> 'waitingForBrain' as brain_wait,
          ${outageParkedSql} as outage,
          m.body,
          i.title as issue_title,
          ag.name as agent_name,
          ag.handle,
          ag.role,
          ag.builtin,
          ag.appearance,
          ag.status_text,
          ag.status_run_id,
          ag.status_source
        from ${agentRuns}
        inner join ${messages} m
          on m.org_id = agent_runs.org_id and m.id = agent_runs.trigger_message_id
        inner join ${agents} ag
          on ag.org_id = agent_runs.org_id and ag.id = agent_runs.agent_id
        left join ${issues} i
          on i.org_id = agent_runs.org_id and i.id = agent_runs.issue_id
        where agent_runs.org_id = a.org_id
          and agent_runs.background = false
          and m.author_user_id = a.user_id
          and agent_runs.created_at >= a.since
          and (
            agent_runs.status in ('queued', 'running', 'waiting_approval', 'waiting_input')
            or agent_runs.finished_at >= ${lingerCutoffIso}::timestamptz
          )
        order by agent_runs.created_at desc
        limit ${LIVE_RUNS}
      ) r
    `),
  );

  const runsByActivity = new Map<string, LiveRun[]>();
  for (const r of rawRuns) {
    const startedAt = toDateOrNull(r.started_at);
    // Exact same post-LIMIT filter as `personRuns`.
    if ((r.status === "canceled" && !startedAt) || (r.status === "done" && !r.reply_message_id)) continue;
    const item: LiveRun = {
      id: r.id,
      agentId: r.agent_id,
      status: r.status,
      channelId: r.channel_id,
      threadRootId: r.thread_root_id,
      replyInThread: Boolean(r.reply_in_thread),
      replyMessageId: r.reply_message_id,
      waitingMachineId: r.waiting_machine_id,
      createdAt: toDate(r.created_at),
      startedAt,
      finishedAt: toDateOrNull(r.finished_at),
      pending: r.pending,
      brainWait: r.brain_wait,
      outage: Boolean(r.outage),
      body: r.body,
      issueTitle: r.issue_title,
      agentName: r.agent_name,
      handle: r.handle,
      role: r.role,
      builtin: r.builtin,
      appearance: r.appearance,
      statusText: r.status_text,
      statusRunId: r.status_run_id,
      statusSource: r.status_source,
    };
    const arr = runsByActivity.get(r.activity_id);
    if (arr) arr.push(item);
    else runsByActivity.set(r.activity_id, [item]);
  }

  // Batched consultations check across every waiting_input run in the batch.
  const consultOrgIds = new Set<string>();
  const consultRunIds = new Set<string>();
  const consultWaitIds = new Set<string>();
  for (const a of rows) {
    for (const r of runsByActivity.get(a.id) ?? []) {
      if (r.status !== "waiting_input") continue;
      for (const c of openCalls(r)) {
        if (!c.waitId) continue;
        consultOrgIds.add(a.orgId);
        consultRunIds.add(r.id);
        consultWaitIds.add(c.waitId);
      }
    }
  }
  const colleagueByOrgRun = new Map<string, Set<string>>();
  if (consultWaitIds.size > 0) {
    const consultRows = await db
      .select({
        orgId: agentConsultations.orgId,
        askerRunId: agentConsultations.askerRunId,
        waitId: agentConsultations.waitId,
      })
      .from(agentConsultations)
      .where(
        and(
          inArray(agentConsultations.orgId, [...consultOrgIds]),
          inArray(agentConsultations.askerRunId, [...consultRunIds]),
          inArray(agentConsultations.waitId, [...consultWaitIds]),
        ),
      );
    for (const c of consultRows) {
      const key = `${c.orgId}:${c.askerRunId}`;
      const set = colleagueByOrgRun.get(key);
      if (set) set.add(c.waitId);
      else colleagueByOrgRun.set(key, new Set([c.waitId]));
    }
  }

  interface PreparedActivity {
    activity: ActivityRow;
    runs: LiveRun[];
    open: { run: LiveRun; phase: LivePhase }[];
    front: { run: LiveRun; phase: LivePhase };
    askedIds: string[];
    approvalIds: string[];
  }
  const prepared: PreparedActivity[] = [];
  const questionOrgIds = new Set<string>();
  const questionIds = new Set<string>();
  const approvalOrgIds = new Set<string>();
  const approvalIds = new Set<string>();
  const approvalRunIds = new Set<string>();
  const doneFronts: { orgId: string; id: string; channelId: string }[] = [];
  const planOrgIds = new Set<string>();
  const planRunIds = new Set<string>();

  for (const a of rows) {
    const runs = runsByActivity.get(a.id) ?? [];
    if (runs.length === 0) {
      summaries.set(a.id, null);
      continue;
    }
    const colleagueWaits = new Set<string>();
    for (const r of runs) {
      if (r.status !== "waiting_input") continue;
      const waits = colleagueByOrgRun.get(`${a.orgId}:${r.id}`);
      if (waits) for (const w of waits) colleagueWaits.add(w);
    }
    const phased = runs.map((run) => ({ run, phase: livePhaseOf(run, colleagueWaits) }));
    const open = phased.filter((p) => OPEN_PHASES.has(p.phase));
    const front =
      open.length > 0
        ? [...open].sort((x, y) => RANK[x.phase] - RANK[y.phase] || +y.run.createdAt - +x.run.createdAt)[0]
        : [...phased].sort((x, y) => +(y.run.finishedAt ?? 0) - +(x.run.finishedAt ?? 0))[0];
    if (!front) {
      summaries.set(a.id, null);
      continue;
    }
    const calls = front.phase === "wait" ? openCalls(front.run) : [];
    const asked = calls.flatMap((c) => (c.questionId ? [c.questionId] : []));
    const approval = calls.flatMap((c) => (c.approvalId ? [c.approvalId] : []));
    if (front.phase === "wait") {
      if (asked.length > 0) {
        questionOrgIds.add(a.orgId);
        for (const id of asked) questionIds.add(id);
      }
      if (approval.length > 0 || front.run.status === "waiting_approval") {
        approvalOrgIds.add(a.orgId);
        for (const id of approval) approvalIds.add(id);
        if (approval.length === 0) approvalRunIds.add(front.run.id);
      }
    } else if (front.phase === "done") {
      doneFronts.push({ orgId: a.orgId, id: front.run.id, channelId: front.run.channelId });
    }
    if (OPEN_PHASES.has(front.phase)) {
      planOrgIds.add(a.orgId);
      planRunIds.add(front.run.id);
    }
    prepared.push({ activity: a, runs, open, front, askedIds: asked, approvalIds: approval });
  }

  const approvalMatch =
    approvalIds.size > 0 && approvalRunIds.size > 0
      ? or(inArray(approvals.id, [...approvalIds]), inArray(approvals.runId, [...approvalRunIds]))
      : approvalIds.size > 0
        ? inArray(approvals.id, [...approvalIds])
        : approvalRunIds.size > 0
          ? inArray(approvals.runId, [...approvalRunIds])
          : null;

  const [questionRows, approvalRows, proofsByRun, planRows] = await Promise.all([
    questionIds.size > 0
      ? db
          .select({
            id: agentQuestions.id,
            orgId: agentQuestions.orgId,
            text: agentQuestions.text,
            choices: agentQuestions.choices,
            requestedForUserId: agentQuestions.requestedForUserId,
          })
          .from(agentQuestions)
          .where(
            and(
              inArray(agentQuestions.orgId, [...questionOrgIds]),
              inArray(agentQuestions.id, [...questionIds]),
              eq(agentQuestions.status, "open"),
            ),
          )
      : Promise.resolve([]),
    approvalMatch
      ? db
          .select({
            id: approvals.id,
            orgId: approvals.orgId,
            runId: approvals.runId,
            tool: approvals.tool,
            title: approvals.title,
            why: approvals.why,
            params: approvals.params,
          })
          .from(approvals)
          .where(and(inArray(approvals.orgId, [...approvalOrgIds]), eq(approvals.status, "pending"), approvalMatch))
      : Promise.resolve([]),
    runProofsBatch(db, doneFronts),
    planRunIds.size > 0
      ? db
          .selectDistinctOn([agentRunSteps.runId], {
            orgId: agentRunSteps.orgId,
            runId: agentRunSteps.runId,
            data: agentRunSteps.data,
          })
          .from(agentRunSteps)
          .where(
            and(
              inArray(agentRunSteps.orgId, [...planOrgIds]),
              inArray(agentRunSteps.runId, [...planRunIds]),
              eq(agentRunSteps.kind, "context"),
              sql`${agentRunSteps.data} -> 'plan' is not null`,
            ),
          )
          .orderBy(agentRunSteps.runId, desc(agentRunSteps.seq))
      : Promise.resolve([]),
  ]);

  const questionByOrgId = new Map(questionRows.map((q) => [`${q.orgId}:${q.id}`, q]));
  const approvalByOrgId = new Map(approvalRows.map((row) => [`${row.orgId}:${row.id}`, row]));
  const approvalByOrgRun = new Map<string, (typeof approvalRows)[number]>();
  for (const row of approvalRows) {
    if (row.runId && !approvalByOrgRun.has(`${row.orgId}:${row.runId}`)) {
      approvalByOrgRun.set(`${row.orgId}:${row.runId}`, row);
    }
  }
  const planByOrgRun = new Map(planRows.map((r) => [`${r.orgId}:${r.runId}`, runPlanFromStep(r.data)]));

  for (const item of prepared) {
    const { activity: a, runs, open, front, askedIds, approvalIds: appIds } = item;
    const { run, phase } = front;
    const s = pushStrings(pushLocale(a.locale));
    let detail = "";
    let answers: string[] = [];
    let questionId = "";
    if (phase === "wait") {
      let question: (typeof questionRows)[number] | undefined;
      for (const qId of askedIds) {
        const candidate = questionByOrgId.get(`${a.orgId}:${qId}`);
        if (candidate && (candidate.requestedForUserId === null || candidate.requestedForUserId === a.userId)) {
          question = candidate;
          break;
        }
      }
      if (question) {
        detail = s.liveQuote(clip(question.text, DETAIL_MAX));
        answers = liveAnswers(question.choices);
        questionId = answers.length > 0 ? question.id : "";
      } else if (appIds.length > 0 || run.status === "waiting_approval") {
        let approvalRow: (typeof approvalRows)[number] | undefined;
        if (appIds.length > 0) {
          for (const appId of appIds) {
            const candidate = approvalByOrgId.get(`${a.orgId}:${appId}`);
            if (candidate) {
              approvalRow = candidate;
              break;
            }
          }
        } else {
          approvalRow = approvalByOrgRun.get(`${a.orgId}:${run.id}`);
        }
        if (approvalRow) {
          const lang = a.locale.toLowerCase().startsWith("pt") ? "pt" : "en";
          detail = clip(approvalActionTitle(approvalRow, lang), DETAIL_MAX);
        }
      }
    } else if (phase === "done") {
      detail = formatProofDetail(proofsByRun.get(run.id) ?? []);
    }

    const plan = OPEN_PHASES.has(phase) ? (planByOrgRun.get(`${a.orgId}:${run.id}`) ?? null) : null;
    summaries.set(
      a.id,
      buildLiveSummary({
        runs,
        open,
        front,
        detail,
        answers,
        questionId,
        plan,
        locale: a.locale,
        since: a.since ?? a.createdAt,
        now,
      }),
    );
  }
  return summaries;
}

/**
 * One pass over the open activities: each person's work read in batched queries (Phase 1), APNs pushes sent outside
 * any DB transaction (Phase 2), and state/timestamp updates applied in a single guarded bulk UPDATE (Phase 3). An
 * activity Apple says is gone, or one past Apple's eight hours, is ended. While the app says it shows one itself,
 * nothing is sent but its end. Returns how many pushes went.
 */
export async function syncLiveActivities(deps: LiveSyncDeps): Promise<number> {
  const { sender } = deps;
  if (!sender) return 0;
  if (syncingDbs.has(deps.db)) return 0;
  syncingDbs.add(deps.db);
  try {
    return await syncPass(deps.db, sender, deps.now?.() ?? new Date());
  } finally {
    syncingDbs.delete(deps.db);
  }
}

async function syncPass(db: Database, sender: LiveActivitySender, now: Date): Promise<number> {
  // Phase 1: Single batched read pass (no DB transaction or advisory lock held across APNs HTTP calls).
  const rows = await db
    .select()
    .from(liveActivities)
    .where(isNull(liveActivities.endedAt))
    .orderBy(asc(liveActivities.createdAt))
    .limit(SYNC_BATCH);
  if (rows.length === 0) return 0;

  const summaries = await batchLiveSummaries(db, rows, now);
  const out: {
    id: string;
    message: LiveActivityMessage;
    state: Record<string, unknown>;
    end: boolean;
    gone: boolean;
    expectedSentAt: Date | null;
  }[] = [];

  for (const a of rows) {
    const since = a.since ?? a.createdAt;
    const summary = summaries.get(a.id) ?? null;
    const apns = { ...(a.appId ? { topic: a.appId } : {}), ...(a.apnsSandbox ? { sandbox: true } : {}) };
    if (!summary) {
      // Nothing left to show (its work was released or left no trace): off the lock screen at once, with what it
      // showed last (the widget fills what it lacks).
      const state = a.state ?? {};
      out.push({
        id: a.id,
        message: { to: a.token, event: "end", state, apns, dismissAt: now },
        state,
        end: true,
        gone: true,
        expectedSentAt: a.sentAt ?? null,
      });
      continue;
    }
    const old = now.getTime() - since.getTime() >= LIVE_ACTIVITY_MAX_MS;
    const end = summary.ended || old;
    const present = a.presentUntil !== null && a.presentUntil > now;
    if (!end && present) continue;
    const before = a.state ?? null;
    const same = sameLiveState(before, summary.state);
    if (!end && same && a.sentAt && now.getTime() - a.sentAt.getTime() < LIVE_ACTIVITY_REFRESH_MS) continue;
    const message: LiveActivityMessage = {
      to: a.token,
      event: end ? "end" : "update",
      state: { ...summary.state },
      apns,
      urgent: end || (!same && liveUrgent(before, summary.state)),
      ...(end
        ? { dismissAt: new Date(now.getTime() + (old ? 0 : summary.dismissInMs)) }
        : { staleAt: new Date(now.getTime() + LIVE_ACTIVITY_STALE_MS) }),
    };
    out.push({ id: a.id, message, state: { ...summary.state }, end, gone: false, expectedSentAt: a.sentAt ?? null });
  }
  if (out.length === 0) return 0;

  // Phase 2: Send all APNs pushes completely outside any database transaction.
  const results = await sender.send(out.map((o) => o.message));

  // Phase 3: Single bulk UPDATE with optimistic concurrency guard for cross-replica safety.
  let sent = 0;
  const updates: {
    id: string;
    state: Record<string, unknown> | null;
    set_state: boolean;
    set_sent_at: boolean;
    set_ended: boolean;
    expected_sent_at: string | null;
  }[] = [];
  for (const [i, o] of out.entries()) {
    const r = results[i];
    if (r?.ok) {
      sent++;
      updates.push({
        id: o.id,
        state: { ...o.state },
        set_state: true,
        set_sent_at: true,
        set_ended: o.end,
        expected_sent_at: o.expectedSentAt ? o.expectedSentAt.toISOString() : null,
      });
    } else if (r?.unregistered || (r && r.retryable === false) || o.gone) {
      // Gone (dismissed, the app removed, nothing left to show), or refused for good: tried no more.
      updates.push({
        id: o.id,
        state: null,
        set_state: false,
        set_sent_at: false,
        set_ended: true,
        expected_sent_at: o.expectedSentAt ? o.expectedSentAt.toISOString() : null,
      });
    }
  }
  if (updates.length > 0) {
    const nowIso = now.toISOString();
    await db.execute(sql`update ${liveActivities} la
      set
        state = case when u.set_state then u.state else la.state end,
        sent_at = case when u.set_sent_at then ${nowIso}::timestamptz else la.sent_at end,
        ended_at = case when u.set_ended then ${nowIso}::timestamptz else la.ended_at end
      from jsonb_to_recordset(${JSON.stringify(updates)}::jsonb)
        as u(id uuid, state jsonb, set_state boolean, set_sent_at boolean, set_ended boolean, expected_sent_at timestamptz)
      where la.id = u.id
        and la.ended_at is null
        and (u.set_ended or la.sent_at is not distinct from u.expected_sent_at)`);
  }
  return sent;
}

/** Ended activities a day old are forgotten. */
export async function purgeLiveActivities(db: Database, now = new Date()) {
  await db.delete(liveActivities).where(lt(liveActivities.endedAt, new Date(now.getTime() - 24 * 3600_000)));
}
