import type { PubSub } from "@dougbot/adapters";
import { and, type Database, eq, isNull, schema, sql } from "@dougbot/db";
import { runBrainOf } from "./brains/select";
import { DEFAULT_BUSY_MESSAGE_MODE, isBusyMessageMode } from "./busy-mode";
import { preparedFor } from "./cache";
import { cancelRun, interruptRun } from "./cancel";
import { frontOfLine } from "./computer-queue";
import { publishChannelEvent } from "./events";
import { isMessageForSomeoneElse, type Judge } from "./judge";
import { deliverLiveResult } from "./live-steer";
import type { Message } from "./messages";
import { wakeParkedOnMessage } from "./outage-wake";
import { enqueue } from "./outbox";
import { deliveryColumns, moveToSibling, quotedRunId } from "./parallel-work";
import { holdsMessages } from "./run-hold";
import { handOnMessages, markTriage, queueAfterRun, releaseFromRun } from "./run-inbox";
import { type AgentRun, computerWaitOf, outageParkedOf, replyThreadOf, usageWaitOf } from "./runs";
import { taskText } from "./steer-framing";
import { onMessageWhileWaiting } from "./waits";
import { sharesWorkings } from "./workings";

const { agentRuns, channels, messages, agents, organizationSettings, missions } = schema;

/**
 * Routes a message that went into an agent's task but was for someone else (`isMessageForSomeoneElse`,
 * docs/adr/doug-0091-steer-like-lab.md): the router decides who answers it, as for any message nobody mentioned
 * (`jobs.ts`).
 */
export const ROUTE_RELEASED_JOB = "message.route_released";

/**
 * Deterministic delivery policy for a person's message that landed on an agent's active run
 * (docs/adr/doug-0091-steer-like-lab.md). The message is already queued on the run (`pending_message_ids`, or
 * `after_message_ids` when running in `"queue"` mode without `steer: "now"`). In order:
 *
 * 1. Publish `agent.run.steered` while the message is still in `pending_message_ids` or `after_message_ids`.
 * 2. Deterministic quote-to-sibling routing (`moveToSibling`, docs/adr/doug-0038-parallel-work.md): a reply quoting
 *    another active run of the same agent in this conversation moves to that run's inbox.
 * 3. In a shared multi-person channel without an `@mention` or quote of the agent (`sharedConversation`), run the
 *    narrow binary check `isMessageForSomeoneElse` (`kind: "steer_elsewhere"`). If sure (>= `ELSEWHERE_SURE`), release
 *    the message from the run (`releaseFromRun`) and hand it to `ROUTE_RELEASED_JOB`. No small-model triage runs for
 *    DMs, `@mentions`, quotes, or `steer: "now"`.
 * 4. Deliver directly:
 *    - Held wait (`holdsMessages`): hand on to a new run (`handOnMessages`) so the open card stays untouched. For a
 *      person's message that doesn't quote the run, every card holds (docs/adr/doug-0152-task-scoped-cards.md).
 *    - Wait (`waits.ts`: a quoted browser handoff, device or connection card; a consultation): classify intent
 *      (`onMessageWhileWaiting`).
 *    - Computer/brain wait (not usage wait): bump `frontOfLine` or re-enqueue `agent_run.execute`.
 *    - Running turn:
 *      - `now` ("Parar e mandar"): deliver live `urgent: true` on computer brains (only falling back to `stopToSend`
 *        when neither `delivered` nor `starting`, so a starting turn flushes on `turn_started`); `interruptRun` on
 *        model brains.
 *      - `busyMessageMode === "steer"`: deliver live immediately on computer brains (the runner decides tool
 *        preemption vs `personRequests`); model brains read `pending_message_ids` at the next step.
 *      - `busyMessageMode === "queue"`: kept in `after_message_ids` until the run finishes; never delivered live.
 *
 * Nothing here ever grants anything.
 */
export interface SteeringDeps {
  db: Database;
  pubsub: PubSub;
  /** Narrow shared-channel check (`isMessageForSomeoneElse`) and wait-reply intent (`handoffReplyIntent`). */
  judge?: Judge;
}

export interface SteeredInput {
  orgId: string;
  userId: string;
  channelId: string;
  message: Message;
  /** The runs it was queued on. */
  runIds: string[];
  /** "Parar e mandar". */
  now: boolean;
}

const steeredRuns = preparedFor((db) =>
  db
    .select({
      run: deliveryColumns(),
      agent: { name: agents.name, brain: agents.brain, busyMessageMode: agents.busyMessageMode },
      defaultMode: organizationSettings.busyMessageMode,
    })
    .from(agentRuns)
    .leftJoin(
      agents,
      and(eq(agents.orgId, agentRuns.orgId), eq(agents.id, agentRuns.agentId), isNull(agents.deletedAt)),
    )
    .leftJoin(organizationSettings, eq(organizationSettings.orgId, agentRuns.orgId))
    .where(
      and(
        eq(agentRuns.orgId, sql.placeholder("orgId")),
        eq(agentRuns.channelId, sql.placeholder("channelId")),
        sql`${agentRuns.id}=any((select ${sql.placeholder("ids")}::uuid[])::uuid[])`,
      ),
    )
    .prepare("steered_runs"),
);

export async function afterSteered(deps: SteeringDeps, input: SteeredInput) {
  const { orgId, userId, channelId, message, now } = input;
  const ids = [...new Set(input.runIds)];
  if (!ids.length || message.orgId !== orgId || message.channelId !== channelId) return;
  const rows = await steeredRuns(deps.db).execute({ orgId, channelId, ids: `{${ids.join(",")}}` });
  const runs = new Map(rows.map((r) => [r.run.id, r]));
  const quotedRun = await quotedRunId(deps.db, message).catch(() => null);
  for (const id of ids) {
    const row = runs.get(id);
    if (!row) continue;
    const { run, agent, defaultMode } = row;
    // A late steer must neither rewind a read receipt nor interrupt a later turn.
    if (!run.pendingMessageIds.includes(message.id) && !run.afterMessageIds.includes(message.id)) continue;
    const first = await receipt(deps, input, run);
    const sibling =
      !now &&
      quotedRun &&
      quotedRun !== id &&
      (!message.authorUserId || (await sharesWorkings(deps.db, orgId, quotedRun, message.authorUserId)))
        ? await moveToSibling(deps.db, deps.pubsub, run, quotedRun, message).catch(() => null)
        : null;
    const active = sibling ?? run;
    const runId = active.id;
    const threadId = replyThreadOf(active);
    const parked = sibling ? await receipt(deps, input, sibling) : first;
    // Long work paused near a limit is no wait a message moves (`holdsMessages`): it isn't woken for it.
    const brainWait = parked?.code === "usage_pause" ? null : parked;
    // A conversation's catch-up on its plan or budget takes the message and stays in its place in line: a look now
    // would only ask the plan again, early and out of order.
    const usageWait = brainWait?.code === "plan_limit" || brainWait?.code === "budget";
    const mode =
      message.meta?.queueAfter === true
        ? "queue"
        : isBusyMessageMode(agent?.busyMessageMode)
          ? agent.busyMessageMode
          : isBusyMessageMode(defaultMode)
            ? defaultMode
            : DEFAULT_BUSY_MESSAGE_MODE;
    const computer = active.status === "running" && !!agent && runBrainOf(active, agent) !== "model";
    const waiting =
      !active.waitingMachineId &&
      !brainWait &&
      (active.status === "waiting_input" || active.status === "waiting_approval");
    // A card holds its task, never the conversation (docs/adr/doug-0152-task-scoped-cards.md): a message that doesn't
    // quote this run is another request, in a run of its own.
    const holds = waiting && (await holdsMessages(deps.db, active, userId, quotedRun === active.id));
    const shared = !sibling && deps.judge ? await sharedConversation(deps.db, input, active).catch(() => null) : null;

    // The task stops for the message to be read when a computer brain cannot accept an urgent live steer.
    // Re-check status and inbox before canceling so a run that already read the message or parked is untouched.
    const stopToSend = async () => {
      const [fresh] = await deps.db
        .select({ status: agentRuns.status, pending: agentRuns.pendingMessageIds })
        .from(agentRuns)
        .where(eq(agentRuns.id, runId));
      if (fresh?.status !== "running" || !fresh.pending.includes(message.id)) return;
      await cancelRun(deps, userId, orgId, runId, { sendMessageId: message.id }).catch(() => undefined);
    };

    const deliver = async () => {
      if (holds) {
        await handOnMessages(deps.db, deps.pubsub, active, [message.id]).catch(() => null);
        return;
      }
      // Parked on its provider being out: a person's message asks it again now (docs/adr/doug-0122).
      if (outageParkedOf(active)) {
        await wakeParkedOnMessage(deps.db, active, message.id).catch(() => false);
        return;
      }
      if (waiting) {
        await toWaitingRun(deps, active, message);
        return;
      }
      // Parked waiting for its computer: look again now. Back (or never really away): the run resumes and reads this
      // message with the rest; still away: it parks again quietly (one answer later).
      if (active.status === "waiting_input" && (active.waitingMachineId || brainWait) && !usageWait) {
        const wait = brainWait?.waitId;
        if (brainWait?.code === "busy") await frontOfLine(deps.db, active, message.id).catch(() => undefined);
        else
          await enqueue(deps.db, {
            orgId,
            kind: "agent_run.execute",
            payload: { runId, ...(wait ? { wait } : {}) },
            dedupeKey: `agent_run.execute:${runId}:steer:${message.id}`,
            maxAttempts: 4,
          }).catch(() => undefined);
        return;
      }
      if (active.status !== "running") return;
      if (now) {
        if (computer) {
          const res = await deliverLiveResult(deps, active, { messageId: message.id, urgent: true }).catch(() => ({
            delivered: false,
            starting: false,
          }));
          // Never kill a turn that is still starting: `turn_started` will flush the steer with `urgent: true`.
          if (!res.delivered && !res.starting) await stopToSend();
        } else {
          await interruptRun(deps.pubsub, runId, message.id);
        }
        return;
      }
      if (mode === "steer") {
        if (computer) {
          await deliverLiveResult(deps, active, { messageId: message.id, urgent: false }).catch(() => undefined);
        }
        return;
      }
      // `queue` mode: atomic insert already placed it in `after_message_ids`; guard against a race where the run
      // transitioned from `queued` to `running` right between insert and `afterSteered`.
      if (active.pendingMessageIds.includes(message.id)) {
        await queueAfterRun(deps.db, runId, message.id).catch(() => false);
      }
    };

    const judge = deps.judge;
    if (!shared || !judge) {
      if (message.meta.triage) await markTriage(deps.db, message, false);
      if (!sibling && waiting && !holds) trackStopCheck(deliver());
      else await deliver();
      continue;
    }

    // In a shared channel without an `@mention` or quote, hold the inbox briefly (`TRIAGE_GRACE_MS`) while the narrow
    // binary judge checks whether the message is clearly for someone else.
    if (!message.meta.triage) await markTriage(deps.db, message, true).catch(() => undefined);
    trackStopCheck(
      (async () => {
        try {
          const elsewhere = await isMessageForSomeoneElse(judge, {
            orgId,
            text: message.body,
            agentName: agent?.name ?? "the agent",
            task: shared.task,
            fromAsker: shared.fromAsker,
            agentId: active.agentId,
            runId: active.id,
          }).catch(() => false);
          if (elsewhere) {
            if (await releaseFromRun(deps.db, active, message).catch(() => false))
              await released(deps, active, message, threadId);
            return;
          }
        } finally {
          await markTriage(deps.db, message, false).catch(() => undefined);
        }
        await deliver();
      })(),
    );
  }
}

async function receipt(deps: SteeringDeps, { channelId, message, now }: SteeredInput, active: AgentRun) {
  /** Parked waiting for its computer brain, its plan or its budget (`waitingForBrain`). */
  const parked =
    active.status === "waiting_input"
      ? ((active.transcript as { waitingForBrain?: { waitId?: string; code?: string } } | null)?.waitingForBrain ??
        null)
      : null;
  const computerWait = computerWaitOf(active);
  const usage = usageWaitOf(active);
  await publishChannelEvent(deps.pubsub, {
    type: "agent.run.steered",
    channelId,
    threadId: replyThreadOf(active),
    runId: active.id,
    agentId: active.agentId,
    messageId: message.id,
    ...(now ? { now: true as const } : {}),
    // Into a run waiting for its computer: the message shows that wait, as a reload would.
    ...(computerWait
      ? { computer: computerWait }
      : active.status === "waiting_input" && parked?.code === "work_queue"
        ? { computer: "line" as const }
        : {}),
    ...(usage ? { usage } : {}),
  });
  return parked;
}

/** A message reached a run waiting on something it may move (`onMessageWhileWaiting`); the app hears what it did. */
async function toWaitingRun(deps: SteeringDeps, run: AgentRun, message: Message) {
  const waited = await onMessageWhileWaiting(deps, run, message).catch(() => null);
  if (!waited) return;
  await publishChannelEvent(deps.pubsub, {
    type: "agent.run.wait_message",
    channelId: message.channelId,
    threadId: replyThreadOf(run),
    runId: run.id,
    agentId: run.agentId,
    messageId: message.id,
    waitKind: waited.waitKind,
    outcome: waited.outcome,
  });
}

/**
 * Where a message may be for someone else (docs/adr/doug-0091-steer-like-lab.md): a channel others share (not a DM, a
 * task's conversation or a mission's thread), a message that neither @mentions the agent nor quotes it, not sent with
 * "Parar e mandar" (that is for the task). Null elsewhere. `fromAsker`: written by the person who asked for the task.
 */
async function sharedConversation(
  db: Database,
  input: SteeredInput,
  run: AgentRun,
): Promise<{ fromAsker: boolean; task: string | null } | null> {
  const { message } = input;
  if (input.now || message.authorType !== "person" || message.mentionedAgentIds.includes(run.agentId)) return null;
  const quoted = (message.meta.replyTo as { author?: { type?: string; id?: string } } | undefined)?.author;
  if (quoted?.type === "agent" && quoted.id === run.agentId) return null;
  const [shared] = await db
    .select({
      authorId: messages.authorUserId,
      body: messages.body,
      request: sql<unknown>`${agentRuns.transcript}->'request'`,
    })
    .from(agentRuns)
    .innerJoin(
      channels,
      and(eq(channels.id, agentRuns.channelId), eq(channels.orgId, agentRuns.orgId), eq(channels.kind, "channel")),
    )
    .leftJoin(missions, and(eq(missions.orgId, agentRuns.orgId), eq(missions.threadRootId, agentRuns.threadRootId)))
    .leftJoin(messages, and(eq(messages.orgId, agentRuns.orgId), eq(messages.id, agentRuns.triggerMessageId)))
    .where(and(eq(agentRuns.orgId, input.orgId), eq(agentRuns.id, run.id), isNull(missions.id)))
    .limit(1);
  return shared ? { fromAsker: shared.authorId === input.userId, task: taskText(shared.request, shared.body) } : null;
}

/**
 * The message left the agent's task (`releaseFromRun`): the app hears the agent saw it and won't answer it, and the
 * router decides who does.
 */
async function released(deps: SteeringDeps, run: AgentRun, message: Message, threadId: string | null) {
  await publishChannelEvent(deps.pubsub, {
    type: "agent.run.released",
    channelId: message.channelId,
    threadId,
    agentId: run.agentId,
    runId: run.id,
    messageId: message.id,
  });
  await enqueue(deps.db, {
    orgId: message.orgId,
    kind: ROUTE_RELEASED_JOB,
    payload: { messageId: message.id, agentId: run.agentId },
    dedupeKey: `${ROUTE_RELEASED_JOB}:${message.id}`,
  });
}

/** Checks still running after the post returned (shared-channel release, wait intent). */
const pendingChecks = new Set<Promise<unknown>>();

function trackStopCheck(check: Promise<unknown>) {
  const tracked = check.catch(() => undefined).finally(() => pendingChecks.delete(tracked));
  pendingChecks.add(tracked);
}

/** Resolves once every check started so far is done: for tests and shutdown. */
export async function stopChecksSettled() {
  while (pendingChecks.size > 0) await Promise.all([...pendingChecks]);
}
