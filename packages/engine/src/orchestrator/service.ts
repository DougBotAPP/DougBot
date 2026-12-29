import { channelTopic, type PubSub } from "@dougbot/adapters";
import { and, type Executor, eq, isNull, schema, sql } from "@dougbot/db";
import { type AiStatusDeps, agentAiState } from "../ai-status";
import { cancelRun, stopRun } from "../cancel";
import { delegationAccess, startDelegatedConsultation } from "../consultations";
import { BudgetExceededError, ConflictError, NotFoundError, ValidationError } from "../errors";
import { publishChannelEvent } from "../events";
import { assertRunRetryAllowed } from "../gateway";
import { deliverLiveResult } from "../live-steer";
import { insertMessage } from "../messages";
import { personBehindCall } from "../requester";
import { queueOnRun } from "../run-inbox";
import { isTerminal, replyThreadOf } from "../runs";
import { assertCanWork } from "../standing";
import type { ToolContext } from "../tools/types";
import { untrustedBlock } from "../untrusted";
import { agentBudgetState, withEffectiveBudget } from "../usage";
import { orchestrationParent, resolveTarget, withOrchestratorTarget } from "./capabilities";
import type { DelegatedTaskSnapshot, DelegateTaskInput, DelegationMetadata, DelegationRole } from "./types";

const { agentConsultations: links, agentRuns, messages, artifacts, artifactVersions } = schema;
export interface OrchestratorDeps {
  pubsub?: PubSub;
  ai?: Omit<AiStatusDeps, "db">;
}
const framing: Record<DelegationRole, string> = {
  implementation: "Implement the change and verify it.",
  research: "Research the question and report evidence and uncertainties.",
  review:
    "Act as a fresh independent QA reviewer. Verify the work yourself, reproduce failures and report evidence. Do not edit the implementation.",
  test: "Exercise the behavior independently and report reproducible failures and coverage.",
  design: "Develop a design and explain the tradeoffs.",
  general: "Complete the assignment and report the result.",
};

export async function delegateTask(
  ctx: ToolContext,
  input: DelegateTaskInput,
  deps: OrchestratorDeps = {},
): Promise<DelegatedTaskSnapshot> {
  const { db, orgId } = ctx;
  const { agent, run } = await orchestrationParent(db, ctx);
  const { role = "general", isolation = "shared", mode = "async" } = input;
  if (
    !input.task.trim() ||
    input.task.length > 16000 ||
    !Object.hasOwn(framing, role) ||
    !["async", "wait"].includes(mode) ||
    !["shared", "worktree"].includes(isolation)
  )
    throw new ValidationError("Invalid delegation");
  const { target: child, chain } = await delegationAccess(ctx, run, agent, input.agent, deps.pubsub);
  const person = await personBehindCall(ctx);
  const target = await resolveTarget(db, child, person, input.target ?? {});
  const thinker = withOrchestratorTarget(child, target);
  if (person) await assertRunRetryAllowed(db, orgId, thinker, person);
  else {
    await assertCanWork(db, orgId, child.id);
    const { monthlyBudgetNanoUsd: budget } = await withEffectiveBudget(db, child);
    const { spentNanoUsd, reservedNanoUsd } = await agentBudgetState(db, orgId, child.id);
    if (budget >= 0 && spentNanoUsd + reservedNanoUsd >= budget)
      throw new BudgetExceededError(child.id, spentNanoUsd, budget);
  }
  if (deps.ai && (await agentAiState({ db, ...deps.ai }, thinker)).state === "no_ai")
    throw new ConflictError("No AI available for this task");
  const body = [
    `Role: ${role}. ${framing[role]}`,
    isolation === "worktree"
      ? "A separate Git worktree is provisioned automatically when a git repository and runner are attached. Work only in that worktree and report its branch and commit SHA. If unavailable, stop before editing."
      : "Use the shared workspace. Preserve concurrent changes.",
    input.task.trim(),
  ].join("\n\n");
  const created = await startDelegatedConsultation(
    ctx,
    run,
    child.id,
    chain,
    body,
    { role, isolation, mode, target },
    deps.pubsub,
  );
  if (mode === "wait" && deps.pubsub) {
    // Subscribe before reading so even a fast child ending during the read can't be missed.
    const done = Promise.withResolvers<void>();
    const finish = () => done.resolve();
    const off = deps.pubsub.subscribe(channelTopic(created.message.channelId), (event) => {
      if (event.type === "run.finished") finish();
    });
    const timer = setTimeout(finish, Math.min(45000, Math.max(0, input.timeoutMs ?? 10000)));
    ctx.signal?.addEventListener("abort", finish, { once: true });
    try {
      const current = await getTaskStatus(ctx, created.consultationId);
      if (!ctx.signal?.aborted && (current.workState === "queued" || current.workState === "working"))
        await done.promise;
      else return current;
    } finally {
      clearTimeout(timer);
      ctx.signal?.removeEventListener("abort", finish);
      off();
    }
  }
  return getTaskStatus(ctx, created.consultationId);
}

async function ownedTask(db: Executor, ctx: ToolContext, taskId: string, lock = false) {
  const missing = () => new NotFoundError("Delegated task not found");
  if (!/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(taskId)) throw missing();
  const query = db
    .select({ run: agentRuns, meta: messages.meta, answer: links.answer, status: links.status })
    .from(links)
    .innerJoin(
      agentRuns,
      and(
        eq(agentRuns.orgId, links.orgId),
        eq(agentRuns.id, links.targetRunId),
        eq(agentRuns.agentId, links.targetAgentId),
        eq(agentRuns.channelId, links.channelId),
        eq(agentRuns.triggerMessageId, links.messageId),
      ),
    )
    .innerJoin(
      messages,
      and(eq(messages.orgId, links.orgId), eq(messages.id, links.messageId), eq(messages.agentRunId, links.askerRunId)),
    )
    .where(
      and(
        eq(links.orgId, ctx.orgId),
        eq(links.askerRunId, ctx.runId),
        eq(links.askerAgentId, ctx.agentId),
        eq(links.id, taskId),
        sql`${links.laneKey} like 'native:%'`,
      ),
    );
  const [row] = await (lock ? query.for("update", { of: agentRuns }) : query);
  if (!row?.meta.delegation) throw missing();
  return { ...row, metadata: row.meta.delegation as DelegationMetadata };
}

export async function getTaskStatus(ctx: ToolContext, taskId: string): Promise<DelegatedTaskSnapshot> {
  const { db, orgId } = ctx;
  const { run, metadata, answer, status } = await ownedTask(db, ctx, taskId);
  const [reply] =
    !answer && run.replyMessageId
      ? await db
          .select({ body: messages.body })
          .from(messages)
          .where(
            and(
              eq(messages.orgId, orgId),
              eq(messages.id, run.replyMessageId),
              eq(messages.agentRunId, run.id),
              isNull(messages.deletedAt),
            ),
          )
      : [];
  const text = answer ?? reply?.body ?? run.error;
  const files = await db
    .selectDistinct({ id: artifacts.id })
    .from(artifactVersions)
    .innerJoin(
      artifacts,
      and(eq(artifacts.id, artifactVersions.artifactId), eq(artifacts.orgId, orgId), isNull(artifacts.deletedAt)),
    )
    .where(and(eq(artifactVersions.orgId, orgId), eq(artifactVersions.runId, run.id)));
  return {
    ...metadata,
    taskId,
    runId: run.id,
    agentId: run.agentId,
    workState:
      run.status === "canceled"
        ? "canceled"
        : status === "failed" || status === "expired"
          ? "failed"
          : run.status === "done"
            ? "completed"
            : run.status === "running"
              ? "working"
              : run.status,
    summary: text ? untrustedBlock("delegated task", text, 4000) : null,
    pendingQuestion: run.status === "waiting_input",
    pendingApproval: run.status === "waiting_approval",
    artifactIds: files.map((f) => f.id),
  };
}

export async function steerChild(ctx: ToolContext, taskId: string, message: string, deps: OrchestratorDeps = {}) {
  if (!message.trim() || message.length > 16000) throw new ValidationError("Invalid steer message");
  const { db, orgId } = ctx;
  const queued = await db.transaction(async (tx) => {
    const { run, status } = await ownedTask(tx, ctx, taskId, true);
    if (status !== "open" || (run.status !== "running" && run.status !== "queued")) return null;
    const sent = await insertMessage(tx, {
      orgId,
      channelId: run.channelId,
      author: { type: "agent", agentId: ctx.agentId, runId: ctx.runId, hop: run.hop },
      body: message.trim(),
      meta: { delegatedSteer: run.id },
    });
    if (!(await queueOnRun(tx, run.id, sent.id))) throw new ConflictError("Task is no longer accepting messages");
    return { run, messageId: sent.id };
  });
  let delivery: "inbox" | "live" | "blocked" = queued ? "inbox" : "blocked";
  if (queued && deps.pubsub) {
    const { run, messageId } = queued;
    await publishChannelEvent(deps.pubsub, {
      type: "agent.run.steered",
      channelId: run.channelId,
      threadId: replyThreadOf(run),
      runId: run.id,
      agentId: run.agentId,
      messageId,
    });
    // Same live transport as afterSteered, without routing an agent's instruction as a person's message.
    if (
      run.status === "running" &&
      run.brain !== "model" &&
      (await deliverLiveResult({ db, pubsub: deps.pubsub }, run, { messageId, urgent: false })).delivered
    )
      delivery = "live";
  }
  return { ...(await getTaskStatus(ctx, taskId)), delivery };
}

export async function cancelChild(ctx: ToolContext, taskId: string, deps: OrchestratorDeps = {}) {
  const { db, orgId } = ctx;
  const { run, status } = await ownedTask(db, ctx, taskId);
  if (status === "open" && !isTerminal(run.status)) {
    const person = await personBehindCall(ctx);
    const services = { db, pubsub: deps.pubsub };
    try {
      if (person) await cancelRun(services, person, orgId, run.id, { byAgentId: ctx.agentId, tell: false });
      else await stopRun(services, orgId, run, "dm", { type: "system", reason: "delegation_canceled" });
    } catch (error) {
      if (!(error instanceof ConflictError && error.code === "run_finished")) throw error;
    }
  }
  return getTaskStatus(ctx, taskId);
}
