import type { PubSub } from "@dougbot/adapters";
import { and, type Executor, eq, inArray, isNull, schema } from "@dougbot/db";
import { pgTextPrefix } from "@dougbot/tokens/text";
import { currentHandles } from "./agents";
import { transcriptKeys } from "./authority";
import { stopRun } from "./cancel";
import { interruptConsultation } from "./consultations";
import { agentDmKey, isAgentOnlyDm, openAgentDm } from "./dms";
import { ConflictError } from "./errors";
import { selectMessagesByIdsPruned, selectOneMessagePruned } from "./message-partition-query";
import { insertMessage } from "./messages";
import { isRoutineRoomKey } from "./routine-brief";
import { ACTIVE_RUN_STATUSES } from "./run-inbox";
import { type AgentRun, steeredMessageIds } from "./runs";
import { noAgentText } from "./team";
import type { ToolDefinition, ToolOutput, ToolSource } from "./tools/types";

const { agentConsultations, agentRuns, agents, channels, messages } = schema;

export const INTERRUPT_AGENT_TOOL = "interrupt_agent";

export type OwnershipRefusal =
  | "channel_or_person_turn"
  | "routine_turn"
  | "person_turn"
  | "other_agent_turn"
  | "shared_run";

const refuse = (content: string, data?: Record<string, unknown>): ToolOutput => ({
  content,
  isError: true,
  ...(data ? { data } : {}),
});

/**
 * Checks whether `run` is strictly and exclusively owned by `callerAgentId` (docs/adr/doug-0090-agent-handoff-contract.md):
 * - Runs in the agent-only DM between `callerAgentId` and `run.agentId` (never a public/private channel, person DM, or routine room).
 * - Not a background run and trigger is an agent message authored by `callerAgentId` without `meta.routine`.
 * - Every open consultation targeting `run.id` belongs to `callerAgentId`.
 * - No message queued on or read by `run` (`pendingMessageIds`, `afterMessageIds`, `steeredMessageIds`) belongs to a
 *   person, a routine, or any third agent.
 */
export async function isRunOwnedSolelyBy(
  db: Executor,
  run: Pick<
    AgentRun,
    | "id"
    | "orgId"
    | "agentId"
    | "channelId"
    | "background"
    | "triggerMessageId"
    | "pendingMessageIds"
    | "afterMessageIds"
  >,
  callerAgentId: string,
): Promise<{ owned: true } | { owned: false; reason: OwnershipRefusal }> {
  if (run.background) return { owned: false, reason: "routine_turn" };

  const [channel] = await db
    .select({ kind: channels.kind, dmKey: channels.dmKey })
    .from(channels)
    .where(and(eq(channels.orgId, run.orgId), eq(channels.id, run.channelId)));
  if (
    !channel ||
    !isAgentOnlyDm(channel) ||
    isRoutineRoomKey(channel.dmKey) ||
    channel.dmKey !== agentDmKey(callerAgentId, run.agentId)
  ) {
    return { owned: false, reason: "channel_or_person_turn" };
  }

  const trigger = await selectOneMessagePruned(run.triggerMessageId, (bound) =>
    db
      .select({
        authorType: messages.authorType,
        authorAgentId: messages.authorAgentId,
        meta: messages.meta,
      })
      .from(messages)
      .where(and(eq(messages.orgId, run.orgId), eq(messages.id, run.triggerMessageId), bound))
      .limit(1),
  );
  if (!trigger) return { owned: false, reason: "other_agent_turn" };
  if (trigger.meta?.routine) return { owned: false, reason: "routine_turn" };
  if (trigger.authorType === "person") return { owned: false, reason: "person_turn" };
  if (trigger.authorType !== "agent" || trigger.authorAgentId !== callerAgentId) {
    return { owned: false, reason: "other_agent_turn" };
  }

  const openConsultations = await db
    .select({ askerAgentId: agentConsultations.askerAgentId })
    .from(agentConsultations)
    .where(
      and(
        eq(agentConsultations.orgId, run.orgId),
        eq(agentConsultations.targetRunId, run.id),
        eq(agentConsultations.status, "open"),
      ),
    );
  if (openConsultations.some((c) => c.askerAgentId !== callerAgentId)) {
    return { owned: false, reason: "shared_run" };
  }

  const inspectedIds = new Set([
    ...(run.pendingMessageIds ?? []),
    ...(run.afterMessageIds ?? []),
    ...(await steeredMessageIds(db, run.orgId, [run.id])),
  ]);
  inspectedIds.delete(run.triggerMessageId);

  if (inspectedIds.size > 0) {
    const extra = await selectMessagesByIdsPruned([...inspectedIds], (batchIds, bound) =>
      db
        .select({
          id: messages.id,
          authorType: messages.authorType,
          authorAgentId: messages.authorAgentId,
          meta: messages.meta,
        })
        .from(messages)
        .where(and(eq(messages.orgId, run.orgId), inArray(messages.id, batchIds), bound)),
    );
    if (extra.length !== inspectedIds.size) return { owned: false, reason: "shared_run" };
    for (const m of extra) {
      if (m.meta?.routine) return { owned: false, reason: "routine_turn" };
      if (m.authorType === "person") return { owned: false, reason: "person_turn" };
      if (m.authorType !== "agent" || (m.authorAgentId !== callerAgentId && m.authorAgentId !== run.agentId)) {
        return { owned: false, reason: "shared_run" };
      }
    }
  }

  return { owned: true };
}

const REFUSAL_TEXT: Record<OwnershipRefusal, string> = {
  channel_or_person_turn: "it is working in a channel or person DM rather than your delegated DM",
  routine_turn: "it is running a scheduled routine or background task",
  person_turn: "it is answering a person directly",
  other_agent_turn: "it is answering another agent",
  shared_run: "its active turn is shared with another requester or person",
};

/**
 * `interrupt_agent`: stops delegated work that the calling agent itself owns (docs/adr/doug-0090-agent-handoff-contract.md).
 * Cancels queued asks first (never touching `consult_reply` notices), then stops an active run only when
 * `isRunOwnedSolelyBy` succeeds, and records a silent `agent_interrupted` notice in the agents' DM.
 */
export function createInterruptAgentToolSource(deps: { pubsub?: PubSub } = {}): ToolSource {
  const tool: ToolDefinition = {
    name: INTERRUPT_AGENT_TOOL,
    description:
      "Stop work you delegated to another agent when it is no longer needed or superseded. Cancels your queued requests first, then stops the colleague's active turn only if it is exclusively working on your delegation (never stops a channel turn, a person's DM, a routine, or work shared with another agent). Leaves a short silent note in your DM so the colleague knows why it stopped.",
    scope: "",
    inputSchema: {
      type: "object",
      properties: {
        agent: { type: "string", minLength: 2, maxLength: 33, description: "The agent's handle, e.g. @infra." },
        reason: {
          type: "string",
          maxLength: 500,
          description: "Short reason explaining why the delegated work is being stopped.",
        },
      },
      required: ["agent"],
      additionalProperties: false,
    },
    describe: (input) => ({
      title: `Interrupt ${String(input.agent)}`,
      detail: typeof input.reason === "string" ? input.reason : "",
    }),
    async execute(input, ctx) {
      const { db } = ctx;
      const rawHandle = String(input.agent ?? "")
        .trim()
        .replace(/^@/, "")
        .toLowerCase();
      if (!rawHandle) return refuse("Specify the agent handle to interrupt, e.g. @infra.");
      const [handle = rawHandle] = await currentHandles(db, ctx.orgId, [rawHandle]);

      const [target] = await db
        .select({ id: agents.id })
        .from(agents)
        .where(and(eq(agents.orgId, ctx.orgId), eq(agents.handle, handle), isNull(agents.archivedAt)));
      if (!target) return refuse(await noAgentText(ctx, [handle]));
      if (target.id === ctx.agentId) return refuse("You cannot interrupt yourself.");

      const services = { db, pubsub: deps.pubsub };
      let cancelledQueued = 0;
      const stoppedRunIds: string[] = [];
      const refusedReasons = new Set<OwnershipRefusal>();
      const mine = and(
        eq(agentConsultations.orgId, ctx.orgId),
        eq(agentConsultations.askerAgentId, ctx.agentId),
        eq(agentConsultations.targetAgentId, target.id),
        eq(agentConsultations.status, "open"),
      );

      const open = await db.select().from(agentConsultations).where(mine);
      const runs = await db
        .select({
          id: agentRuns.id,
          orgId: agentRuns.orgId,
          agentId: agentRuns.agentId,
          status: agentRuns.status,
          triggerMessageId: agentRuns.triggerMessageId,
          pendingMessageIds: agentRuns.pendingMessageIds,
          afterMessageIds: agentRuns.afterMessageIds,
          waitingMachineId: agentRuns.waitingMachineId,
          transcript: transcriptKeys("roomAsk", "waitingForBrain"),
        })
        .from(agentRuns)
        .where(
          and(
            eq(agentRuns.orgId, ctx.orgId),
            eq(agentRuns.agentId, target.id),
            inArray(agentRuns.status, ACTIVE_RUN_STATUSES),
          ),
        );
      // Withdraw only our unread asks from shared turns. Recheck under the row lock,
      // in case the worker took its inbox since the list above. Never take a consult_reply.
      const byId = new Map(runs.map((r) => [r.id, r]));
      const unread = (r: Pick<AgentRun, "pendingMessageIds" | "afterMessageIds">, id: string) =>
        r.pendingMessageIds.includes(id) || r.afterMessageIds.includes(id);
      const triggers = new Set<string>();
      for (const ask of open) {
        const run = ask.targetRunId ? byId.get(ask.targetRunId) : null;
        if (ask.targetRunId && !run) continue;
        if (run?.triggerMessageId === ask.messageId) triggers.add(run.id);
        if (run && !unread(run, ask.messageId)) continue;
        const report = await db.transaction(async (tx) => {
          if (run) {
            const [current] = await tx
              .select({
                pendingMessageIds: agentRuns.pendingMessageIds,
                afterMessageIds: agentRuns.afterMessageIds,
              })
              .from(agentRuns)
              .where(
                and(
                  eq(agentRuns.id, run.id),
                  eq(agentRuns.orgId, ctx.orgId),
                  inArray(agentRuns.status, ACTIVE_RUN_STATUSES),
                ),
              )
              .for("update");
            if (!current || !unread(current, ask.messageId)) return null;
          }
          return interruptConsultation(tx, ask);
        });
        if (!report) continue;
        cancelledQueued++;
        await report(services);
      }

      for (const run of runs) {
        if (run.status === "queued" && !triggers.has(run.id)) continue;
        const reports: Array<(deps: typeof services) => Promise<unknown>> = [];
        let queued = 0;
        try {
          const stopped = await stopRun(
            services,
            ctx.orgId,
            run,
            "dm",
            {
              type: "system",
              reason: "delegator_interrupted",
            },
            {
              async beforeStop(tx, current) {
                const ownership = await isRunOwnedSolelyBy(tx, current, ctx.agentId);
                if (!ownership.owned) {
                  if (current.status !== "queued") refusedReasons.add(ownership.reason);
                  throw new ConflictError("The turn is not exclusively delegated", "run.state_changed");
                }
                const asks = await tx
                  .select()
                  .from(agentConsultations)
                  .where(and(mine, eq(agentConsultations.targetRunId, current.id)));
                for (const ask of asks) {
                  const report = await interruptConsultation(tx, ask);
                  if (!report) continue;
                  if (current.status === "queued" || unread(current, ask.messageId)) queued++;
                  reports.push(report);
                }
                if (current.status === "queued" && !reports.length)
                  throw new ConflictError("The queued request already ended", "run.state_changed");
              },
            },
          );
          cancelledQueued += queued;
          if (stopped.previousStatus !== "queued") stoppedRunIds.push(run.id);
        } catch (err) {
          if (!(err instanceof ConflictError)) throw err;
          continue;
        }
        for (const report of reports) await report(services);
      }

      // Record silent `agent_interrupted` notice in the agents' DM (no wake / no new run).
      if (stoppedRunIds.length > 0 || cancelledQueued > 0) {
        const [caller] = await db
          .select({ handle: agents.handle, hop: agentRuns.hop })
          .from(agents)
          .leftJoin(
            agentRuns,
            and(eq(agentRuns.agentId, agents.id), eq(agentRuns.orgId, ctx.orgId), eq(agentRuns.id, ctx.runId)),
          )
          .where(and(eq(agents.orgId, ctx.orgId), eq(agents.id, ctx.agentId)));
        const callerHandle = caller?.handle ?? "agent";
        const reasonText = typeof input.reason === "string" ? pgTextPrefix(input.reason, 500) : "";
        const dm = await openAgentDm(db, ctx.orgId, ctx.agentId, target.id);
        await insertMessage(db, {
          orgId: ctx.orgId,
          channelId: dm.id,
          author: {
            type: "agent",
            agentId: ctx.agentId,
            runId: ctx.runId,
            hop: caller?.hop ?? 1,
          },
          body: reasonText ? `Interrupted by @${callerHandle}: ${reasonText}` : `Interrupted by @${callerHandle}.`,
          meta: {
            notice: {
              kind: "agent_interrupted",
              text: reasonText || "Interrupted by requester",
              from: `@${callerHandle}`,
              refs: {
                byAgentId: ctx.agentId,
                ...(reasonText ? { reason: reasonText } : {}),
                ...(stoppedRunIds.length > 0 ? { stoppedRunIds } : {}),
                ...(cancelledQueued > 0 ? { cancelledQueued } : {}),
              },
            },
          },
        });
      }

      const reasons = [...refusedReasons];
      const refusalSummary = reasons.map((r) => REFUSAL_TEXT[r]).join("; ");

      if (stoppedRunIds.length === 0 && cancelledQueued === 0) {
        if (reasons.length > 0) {
          return refuse(
            `Cannot interrupt @${handle}: ${refusalSummary}. Only work exclusively delegated by you in your DM can be interrupted.`,
            { refused: true, reasons, cancelledQueued: 0, stoppedRunIds: [] },
          );
        }
        return {
          content: `@${handle} has no active or queued work delegated by you to interrupt.`,
          data: { stoppedRunIds: [], cancelledQueued: 0 },
        };
      }

      if (stoppedRunIds.length === 0 && cancelledQueued > 0 && reasons.length > 0) {
        return {
          content: `Cancelled ${cancelledQueued} queued request(s) for @${handle}, but did not stop its active turn because ${refusalSummary}.`,
          data: { cancelledQueued, stoppedRunIds: [], activeRefused: true, reasons },
        };
      }

      const parts: string[] = [];
      if (cancelledQueued > 0) parts.push(`cancelled ${cancelledQueued} queued request(s)`);
      if (stoppedRunIds.length > 0) parts.push(`stopped ${stoppedRunIds.length} active turn(s)`);
      return {
        content: `Interrupted @${handle}: ${parts.join(" and ")}. A silent notice was recorded in your DM so @${handle} will not resume it unless you delegate again.`,
        data: { stoppedRunIds, cancelledQueued },
      };
    },
  };

  return {
    name: "agent-interrupt",
    tools: async () => [tool],
  };
}
