import { and, type Database, eq, isNull, schema } from "@dougbot/db";
import { policyViolation, usedPercentOf } from "../account-policy";
import { getAgent } from "../agents";
import { recordAudit } from "../audit";
import { actingFor } from "../audit-chain";
import { recordPlanUsage } from "../brains/claude-code";
import { CodexBrain, hubBrainLink } from "../brains/codex";
import { brainAccountFor, computerBrainUnavailable, planIsOwners, storedPlanAccountState } from "../brains/select";
import { ConflictError, ForbiddenError, TooManyError, ValidationError } from "../errors";
import { aiSourceBlockedReason, getGuardrailsConfig } from "../guardrails";
import { type MissionDeps, requireMission } from "../missions";
import { requirePermission } from "../organizations";
import { assertPersonUnderLimit } from "../person-usage";
import { assertCanWork } from "../standing";
import { agentBudgetsThisMonth } from "../usage";
import { assertUsageCapAllowed } from "../usage-caps";
import { cookingConfig, cookingScope } from "./cooking-target";
import { type CrewSetting, reserveConsultation } from "./crew";
import { crewRoute } from "./crew-routing";
import { cookingFolder } from "./folders";
import { guardTeam } from "./teams";

const specialties = {
  frontend: [
    "Pixel Ninja",
    "Inspect component state, focus, keyboard, loading, responsive layout and accessibility. Suggest an interaction test.",
  ],
  backend: [
    "Capitão Cache",
    "Examine API contracts, tenant boundaries, transaction consistency, retries, errors and observability. Suggest a safe change.",
  ],
  qa: [
    "Bug-Wan",
    "Prioritize likely regressions. Provide reproducible steps, expected behavior, evidence needed and acceptance criteria.",
  ],
  tests: [
    "Testenstein",
    "Design small deterministic automated tests. Give fixtures, inputs, assertions, boundary cases and one negative case.",
  ],
  review: [
    "Mestre Commit",
    "Review the supplied text for correctness and maintainability. Rank findings, separate assumptions and propose the smallest correction.",
  ],
  risks: [
    "Doutor Firewall",
    "Review data exposure, least privilege, dependencies and operational risk. Suggest mitigations and recovery checks.",
  ],
} as const;
type Input = { question: string; specialty: keyof typeof specialties };
const running = new Set<string>();

async function authorized(db: Database, userId: string, orgId: string, missionId: string) {
  const { role, mission: m } = await requireMission({ db }, userId, orgId, missionId);
  if (role !== "owner" || m.ownerId !== userId || m.status !== "active" || m.brain !== "codex")
    throw new ForbiddenError();
  await requirePermission(db, userId, orgId, "assign_work");
  const route = cookingConfig();
  if (!route || !(await cookingScope(db, m)).cookingMissionId) throw new ForbiddenError();
  const { cookingQueue: q, issueProjects: p } = schema;
  const [project] = await db
    .select({ id: p.id, name: p.name })
    .from(q)
    .innerJoin(p, and(eq(q.orgId, p.orgId), eq(q.projectId, p.id), isNull(p.archivedAt)))
    .where(and(eq(q.orgId, orgId), eq(q.missionId, m.id), eq(q.userId, userId)));
  if (!project || (await cookingFolder(db, orgId, userId, project.id, project.name)) !== m.repoDir)
    throw new ForbiddenError();
  await guardTeam(db, userId, orgId, project.id, m.agentId);
  const agent = await getAgent(db, orgId, m.agentId);
  if (
    !agent?.brainAccountId ||
    agent.archivedAt ||
    agent.machineId !== route.modelHost ||
    agent.brain !== "codex" ||
    agent.ownerUserId !== userId ||
    agent.brainModel !== m.brainModel ||
    !m.brainModel
  )
    throw new ForbiddenError();
  await assertCanWork(db, orgId, agent.id);
  return {
    agent,
    m,
    host: route.modelHost,
    model: m.brainModel,
    accountId: agent.brainAccountId,
    projectId: project.id,
  };
}

// Short, single-turn subscription session. Never register a workspace agent or issue a bridge credential.
export async function askCookingIntern(
  deps: MissionDeps,
  userId: string,
  orgId: string,
  missionId: string,
  input: Input,
  signal: AbortSignal,
  source: "person" | "leader" = "person",
) {
  const { db, hub, pubsub } = deps;
  if (!hub || !pubsub) throw new ConflictError("Project runner unavailable");
  if (
    !input.question.trim() ||
    input.question.length > (source === "leader" ? 12000 : 2000) ||
    !Object.hasOwn(specialties, input.specialty)
  )
    throw new ValidationError("Invalid review");
  const key = `${orgId}/${userId}/${missionId}/${source === "leader" ? input.specialty : "person"}`;
  if (running.has(key)) throw new ConflictError("Review already in progress");
  running.add(key);
  const cancel = new AbortController();
  const stop = AbortSignal.any([signal, cancel.signal, AbortSignal.timeout(90_000)]);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const { agent, m, host, model: leaderModel, accountId, projectId } = await authorized(db, userId, orgId, missionId);
    const agentId = agent.id;
    const account = await brainAccountFor(db, { ...agent, brainAccountPinned: true }, "codex", host);
    if (!account || account.id !== accountId || account.provider || !(await planIsOwners(db, agent, host, account)))
      throw new ForbiddenError();
    const [status, state, guardrails, budgets] = await Promise.all([
      hub.status(host),
      storedPlanAccountState(db, orgId, host, "codex", account.id),
      getGuardrailsConfig(db, orgId),
      agentBudgetsThisMonth(db, orgId),
    ]);
    const budget = budgets.get(agentId);
    if (!budget || (budget.budgetNanoUsd > 0 && budget.spentNanoUsd >= budget.budgetNanoUsd))
      throw new TooManyError("Agent budget exhausted");
    if (status?.orgId !== orgId || aiSourceBlockedReason(guardrails.aiSources, "subscription"))
      throw new ForbiddenError();
    await assertPersonUnderLimit(db, orgId, userId);
    await assertUsageCapAllowed(db, orgId, { agentId, personWaiting: source === "person" });
    if (stop.aborted) throw new ConflictError("Canceled");
    const setting: CrewSetting | null =
      source === "leader"
        ? await reserveConsultation(db, orgId, userId, missionId, input.specialty)
        : { specialty: input.specialty };
    const { model, effort, routing } =
      source === "leader" && setting
        ? await crewRoute(deps.judge, orgId, agentId, leaderModel, setting, input.question.length)
        : { model: leaderModel, effort: undefined, routing: "leader" };
    const coding = setting?.delivery === "code";
    if (
      policyViolation(
        state,
        { origin: source === "leader" ? "handoff" : "chat", agentId, model },
        usedPercentOf(state.usage, Date.now(), "codex", model),
      )
    )
      throw new ForbiddenError();
    if (computerBrainUnavailable("codex", host, status, Date.now(), account, true, state.usage, model))
      throw new ConflictError("Subscription unavailable");
    const verify = async () => {
      const current = await authorized(db, userId, orgId, missionId);
      if (
        current.agent.id !== agentId ||
        current.accountId !== accountId ||
        current.projectId !== projectId ||
        current.model !== leaderModel ||
        current.host !== host ||
        current.m.planVersion !== m.planVersion
      )
        throw new ForbiddenError();
    };
    const watch = async () => {
      try {
        await verify();
        if (!stop.aborted) timer = setTimeout(watch, 1500);
      } catch {
        cancel.abort();
      }
    };
    const [name, instructions] = specialties[input.specialty];
    const runId = crypto.randomUUID();
    const audit = (action: string) =>
      recordAudit(db, {
        orgId,
        ...actingFor(userId),
        action,
        target: { type: "mission", id: m.id },
        details: {
          source,
          specialty: input.specialty,
          agentId,
          runId,
          model,
          effort,
          routing,
          jevRequested: setting?.jev ?? null,
          delivery: setting?.delivery ?? "advice",
        },
      });
    const brain = new CodexBrain({
      link: hubBrainLink({ hub, pubsub, timeoutMs: 90_000 }),
      // The transport requires a nonce. No corresponding tools or token record exist.
      mcp: async () => ({ token: crypto.randomUUID() }),
      agent: async () => ({ id: agent.id, handle: agent.handle }),
      permissions: async () => ({ mode: "chat" }),
      keepAlive: false,
      strictModel: true,
    });
    await verify();
    if (stop.aborted) throw new ConflictError("Review canceled");

    await audit("mission.intern_requested");
    timer = setTimeout(watch, 1500);
    let answer = "";
    const trigger = [setting?.direction && `Owner brief: ${setting.direction}`, input.question.trim()]
      .filter(Boolean)
      .join("\n");
    try {
      for await (const event of brain.run(
        {
          runId,
          orgId,
          agentId,
          personId: userId,
          channelId: m.channelId,
          threadRootId: m.threadRootId,
          system: `You are ${name}, a temporary project specialist. ${instructions} Reply in the user's language using only the supplied question. You have no tools or repository access. Do not claim to have run checks. ${coding ? "Implement the requested change. Return actual complete source or a unified diff for the leader to review and apply, not a plan. Limit to 7600 characters. Never claim files were saved." : "Give a concise advisory answer."}`,
          messages: [{ role: "user", content: trigger }],
          trigger,
          account,
          model,
          effort,
          tools: [],
          personWaiting: source === "person",
          session: { id: crypto.randomUUID(), resume: false, machineId: host, cwd: "" },
        },
        {
          signal: stop,
          executeTool: async () => {
            throw new ForbiddenError();
          },
        },
      )) {
        if (event.type === "usage")
          await recordPlanUsage(db, {
            orgId,
            agentId,
            personId: userId,
            provider: "codex",
            model: event.model ?? model,
            machineId: host,
            accountId,
            inputTokens: event.input,
            outputTokens: event.output,
            cacheReadTokens: event.cacheRead ?? 0,
            cacheWriteTokens: event.cacheWrite ?? 0,
          });
        if (event.type === "done") answer = event.text.trim();
        if (event.type === "error" || event.type === "tool_call" || event.type === "limit")
          throw new ConflictError("Review interrupted");
      }
      await verify();
      if (!answer || stop.aborted) throw new ConflictError("Review ended without an answer");
      if (coding && answer.length > 7600) throw new ConflictError("Code exceeds review limit");
      return { name, answer, dismissed: true as const, ...(source === "leader" ? { model, effort, coding } : {}) };
    } finally {
      cancel.abort();
      await audit("mission.intern_dismissed");
    }
  } finally {
    cancel.abort();
    clearTimeout(timer);
    running.delete(key);
  }
}
