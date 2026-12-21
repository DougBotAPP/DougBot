import { afterEach, describe, expect, test } from "bun:test";
import { eq, schema } from "@dougbot/db";
import {
  createMission,
  drainOutbox,
  getMissionAi,
  getMissionRow,
  type MachineHub,
  setAgentBrain,
  setMissionExecutor,
  startMission,
  startPrompt,
} from "../src";
import { withRoutineBrain } from "../src/routine-brain";
import { addMember, type Fixture, setup } from "./fixtures";
import { missionRunner, pairedMachine } from "./mission-helpers";

let f: Fixture;
afterEach(async () => {
  await f?.machineHub?.stop();
  const current = f;
  f = undefined as unknown as Fixture;
  await current?.close();
});

const CLAUDE = "00000000-0000-4000-8000-0000000000c1";
const GLM = "00000000-0000-4000-8000-0000000000c2";
const API = "claude-haiku-5-5";

/** The agent on an API model, its computer with Claude Code and Codex, and the accounts `add` says. */
async function computer(add: ("claude" | "glm")[] = ["claude", "glm"], executors: Record<string, unknown> = {}) {
  f = await setup({ machines: true, missionTools: true, reply: () => ({ chunks: ["ok"] }) });
  const paired = await pairedMachine(f);
  const runner = missionRunner(f.machineHub as MachineHub);
  await runner.hello(paired.token);
  await f.db
    .update(schema.machines)
    .set({
      executors: {
        claude: { version: "2.1.318", loggedIn: false },
        codex: { version: "0.101.0" },
        detectedAt: new Date().toISOString(),
        ...executors,
      },
    })
    .where(eq(schema.machines.id, paired.machineId));
  const account = (id: string, label: string, provider: string | null) => ({
    id,
    orgId: f.org.id,
    machineId: paired.machineId,
    kind: "claude_code" as const,
    label,
    status: "active" as const,
    serves: "everyone" as const,
    shared: true,
    createdBy: f.owner.id,
    ...(provider ? { provider } : {}),
  });
  const rows = [
    ...(add.includes("claude") ? [account(CLAUDE, "Claude Max", null)] : []),
    ...(add.includes("glm") ? [account(GLM, "GLM", "zai")] : []),
  ];
  if (rows.length) await f.db.insert(schema.machineAccounts).values(rows);
  return { paired, runner };
}

const create = (over: Partial<Parameters<typeof createMission>[3]> = {}, by = f.owner.id) =>
  createMission({ ...f.missionDeps, gateway: f.gateway }, by, f.org.id, {
    agentId: f.agent.id,
    channelId: f.general.id,
    goal: "Build our mobile app",
    title: "Mobile app",
    repoDir: "app",
    ...over,
  });
const agentNow = async () => {
  const [agent] = await f.db.select().from(schema.agents).where(eq(schema.agents.id, f.agent.id));
  if (!agent) throw new Error("no agent");
  return agent;
};
/** Who thinks in the mission's thread, as every run of it reads. */
const thinks = async (mission: { threadRootId?: string; id: string }) => {
  const row = await getMissionRow(f.db, mission.id);
  return withRoutineBrain(f.db, await agentNow(), {
    orgId: f.org.id,
    agentId: f.agent.id,
    threadRootId: row?.threadRootId,
    triggerMessageId: null,
  } as unknown as Parameters<typeof withRoutineBrain>[2]);
};

describe("who programs, any AI (docs/adr/doug-0217-dev-area.md, addendum 2026-12-21 (3))", () => {
  test("an API model programs the mission by itself; the agent's own AI stays as it is", async () => {
    const { runner } = await computer();
    const before = await agentNow();
    const mission = await create({ ai: { model: API, brain: { brain: "model" } } });
    expect(mission.executor).toBe("agent");
    expect(mission.ai).toMatchObject({ brain: "model", model: API, provider: "anthropic" });
    expect(await thinks(mission)).toMatchObject({ brain: "model", model: API });
    expect(await agentNow()).toEqual(before);
    // It is told to write the code itself, and no item goes to a CLI nobody picked.
    const row = await getMissionRow(f.db, mission.id);
    expect(startPrompt({ ai: row?.ai ?? null })).toContain("do the work yourself");
    expect(startPrompt({ ai: null })).not.toContain("do the work yourself");
    await drainOutbox(f.db, f.handlers);
    await startMission(f.missionDeps, f.owner.id, f.org.id, mission.id);
    await drainOutbox(f.db, f.handlers);
    expect(runner.started).toEqual([]);
  });

  test("a coding plan's account, its model and effort go with the mission", async () => {
    await computer();
    const mission = await create({
      ai: { brain: { brain: "claude_code", account: GLM, model: "opus", effort: "high" } },
    });
    // Claude Code runs it, on that plan.
    expect(mission).toMatchObject({ executor: "claude", ai: { brain: "claude_code", provider: "zai" } });
    expect(await thinks(mission)).toMatchObject({
      brain: "claude_code",
      brainAccountId: GLM,
      brainEffort: "high",
    });
  });

  test("nobody picked: Claude Code where it signs in for the agent, else the agent's own AI", async () => {
    await computer(["claude"]);
    const signedIn = await create();
    expect(signedIn.executor).toBe("claude");
    expect(await thinks(signedIn)).toMatchObject({ brain: "claude_code", brainAccountId: CLAUDE });
  });

  test("nobody picked and Claude Code signed out: the agent's own AI, never a CLI that can't start", async () => {
    await computer([]);
    const mission = await create();
    expect(mission).toMatchObject({ executor: "agent", ai: null });
    expect(await getMissionAi(f.missionDeps, f.owner.id, f.org.id, f.agent.id)).toMatchObject({ brain: "model" });
  });

  test("the picker reads every plan and account, with who programs in the agent's place", async () => {
    await computer();
    const fresh = await getMissionAi(f.missionDeps, f.owner.id, f.org.id, f.agent.id);
    expect(fresh).toMatchObject({ brain: "claude_code", account: CLAUDE, fullAccess: true });
    expect(fresh.accounts.map((a) => a.id).sort()).toEqual([CLAUDE, GLM]);
    const mission = await create({ ai: { model: API, brain: { brain: "model" } } });
    const own = await getMissionAi(f.missionDeps, f.owner.id, f.org.id, f.agent.id, mission.id);
    expect(own).toMatchObject({ brain: "model", apiModel: API, account: null });
  });

  test("another AI before Start: saved once, audited by name, and the planning starts again", async () => {
    await computer();
    const mission = await create();
    const deps = { ...f.missionDeps, gateway: f.gateway };
    const moved = await setMissionExecutor(deps, f.owner.id, f.org.id, mission.id, undefined, {
      model: API,
      brain: { brain: "model" },
    });
    expect(moved).toMatchObject({ executor: "agent", ai: { brain: "model", model: API } });
    // Asked again with the same pick, nothing changes.
    await setMissionExecutor(deps, f.owner.id, f.org.id, mission.id, undefined, {
      model: API,
      brain: { brain: "model" },
    });
    const audits = await f.db
      .select()
      .from(schema.auditLog)
      .where(eq(schema.auditLog.action, "mission.executor_changed"));
    expect(audits).toHaveLength(1);
    expect(audits[0]?.details).toMatchObject({ to: "agent", ai: { brain: "model", model: API } });
    // The executor alone, as before: no AI of its own left.
    const back = await setMissionExecutor(deps, f.owner.id, f.org.id, mission.id, "codex");
    expect(back).toMatchObject({ executor: "codex", ai: null });
  });

  test("a member picks among the workspace's keys, never someone's account", async () => {
    await computer();
    const member = await addMember(f.db, f.org.id, "member", "Bia");
    await f.db.insert(schema.channelMembers).values({ orgId: f.org.id, channelId: f.general.id, userId: member.id });
    const seen = await getMissionAi(f.missionDeps, member.id, f.org.id, f.agent.id);
    expect(seen.fullAccess).toBe(false);
    expect(seen.accounts.map((a) => a.id)).not.toContain(GLM);
    await expect(create({ ai: { brain: { brain: "claude_code", account: GLM } } }, member.id)).rejects.toMatchObject({
      code: "brain.not_allowed",
    });
    const mission = await create({ ai: { model: API, brain: { brain: "model" } } }, member.id);
    expect(mission.ai).toMatchObject({ brain: "model", model: API });
  });

  test("an API model with no key is refused before the mission exists", async () => {
    await computer();
    const member = await addMember(f.db, f.org.id, "member", "Bia");
    await f.db.insert(schema.channelMembers).values({ orgId: f.org.id, channelId: f.general.id, userId: member.id });
    await f.db.delete(schema.providerCredentials);
    const gateway = { hasModelCredential: async () => false } as unknown as typeof f.gateway;
    await expect(
      createMission({ ...f.missionDeps, gateway }, member.id, f.org.id, {
        agentId: f.agent.id,
        channelId: f.general.id,
        goal: "Build our mobile app",
        ai: { model: API, brain: { brain: "model" } },
      }),
    ).rejects.toMatchObject({ code: "brain.model_unavailable" });
    expect(await f.db.select().from(schema.missions)).toHaveLength(0);
  });

  test("the lead's own AI changing later leaves the mission's as picked", async () => {
    await computer();
    const mission = await create({ ai: { model: API, brain: { brain: "model" } } });
    await setAgentBrain({ db: f.db }, f.owner.id, f.org.id, f.agent.id, { brain: "claude_code", account: CLAUDE });
    expect(await thinks(mission)).toMatchObject({ brain: "model", model: API });
  });
});
