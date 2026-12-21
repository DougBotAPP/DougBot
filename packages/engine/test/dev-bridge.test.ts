import { afterEach, describe, expect, test } from "bun:test";
import { DEV_BRIDGE_PROTOCOL, type DevBridgeInspectReply, type DevBridgeRequest } from "@dougbot/adapters";
import { eq, schema } from "@dougbot/db";
import {
  type ConnectorDeps,
  clearExternalSessionsCache,
  connectDevOrca,
  createAgent,
  createMission,
  type DevDeps,
  editDevValue,
  getDevBridge,
  getDevComputerTools,
  type MachineHub,
  missionBrief,
  planPrompt,
  startDevOrcaSession,
  startDevT3Session,
  startPrompt,
  stopDevBridgeSession,
} from "../src";
import { devTeamLines } from "../src/dev/team";
import { addMember, type Fixture, SECRET, setup } from "./fixtures";
import { missionComputerBrain, missionRunner, pairedMachine } from "./mission-helpers";

let f: Fixture;
afterEach(async () => {
  clearExternalSessionsCache();
  await f?.machineHub?.stop();
  const current = f;
  f = undefined as unknown as Fixture;
  await current?.close();
});

const WT = ".worktrees/m-bridge-01";
const BRANCH = "agentes/bridge01/fix";

async function setupMission(opts?: { protocol?: number; inspect?: DevBridgeInspectReply }) {
  f = await setup({
    machines: true,
    missionTools: true,
    reply: () => ({ chunks: ["ok"] }),
    brains: missionComputerBrain().brains,
  });
  const member = await addMember(f.db, f.org.id, "member", "Maria");
  await f.db.insert(schema.channelMembers).values({ orgId: f.org.id, channelId: f.general.id, userId: member.id });

  const qa = await createAgent(
    f.db,
    f.owner.id,
    f.org.id,
    {
      name: "Nina QA",
      handle: "nina-qa",
      role: "QA engineer",
      instructions: "Reproduce bugs and test",
    },
    { model: f.agent.model },
  );
  const paired = await pairedMachine(f);
  const real = f.machineHub as MachineHub;
  const runner = missionRunner(real);
  await runner.hello(paired.token);

  const calls: Array<{ op: string; req: Record<string, unknown> }> = [];
  let inspectState: DevBridgeInspectReply = opts?.inspect ?? {
    orca: { state: "ready", running: true, version: "0.0.81" },
    t3: { state: "ready", running: false, version: "0.1.16", syncedCount: 1 },
    worktree: { linked: true, branch: BRANCH, canActivate: true },
    project: { linked: false },
    sessions: [],
    orcaAgents: ["claude", "codex"],
  };

  const protocol = opts?.protocol ?? DEV_BRIDGE_PROTOCOL;
  const hub = {
    status: async (id: string) => {
      const s = await real.status(id);
      return s && { ...s, online: true, protocol };
    },
    call: async (_id: string, raw: { op: string }) => {
      calls.push({ op: raw.op, req: raw as unknown as Record<string, unknown> });
      if (raw.op === "dev.bridge") {
        const req = raw as unknown as DevBridgeRequest;
        if (req.action === "status") {
          return { status: { orca: inspectState.orca, t3: inspectState.t3, orcaAgents: inspectState.orcaAgents } };
        }
        if (req.action === "inspect") return { inspect: inspectState };
        if (req.action === "connect_orca") {
          inspectState = { ...inspectState, worktree: { linked: true, branch: BRANCH, canActivate: true } };
          return { action: { ok: true, inspect: inspectState } };
        }
        if (req.action === "start_t3") {
          const s = {
            id: "th_99",
            tool: "t3" as const,
            kind: "thread" as const,
            title: "T3 fix",
            state: "working" as const,
            canSend: true,
            canStop: true,
          };
          inspectState = { ...inspectState, project: { linked: true, id: "p_1" }, sessions: [s] };
          return { action: { ok: true, session: s, inspect: inspectState } };
        }
        if (req.action === "start_orca") {
          const s = {
            id: "orca_1",
            tool: "orca" as const,
            kind: "agent" as const,
            title: "Orca fix",
            state: "working" as const,
            agent: req.orcaAgent,
            canSend: true,
            canStop: false,
          };
          inspectState = { ...inspectState, sessions: [s] };
          return { action: { ok: true, session: s, inspect: inspectState } };
        }
        if (req.action === "read") {
          return {
            read: {
              session: inspectState.sessions[0] ?? {
                id: req.sessionId,
                tool: req.tool,
                kind: "agent",
                title: "Orca repro",
                state: "done",
                canSend: true,
                canStop: false,
              },
              text: "Reproduced NPE in checkout.ts:42",
              truncated: false,
            },
          };
        }
        if (req.action === "stop") {
          inspectState = {
            ...inspectState,
            sessions: inspectState.sessions.map((s) =>
              s.id === req.sessionId ? { ...s, state: "idle" as const, canStop: false } : s,
            ),
          };
          return { action: { ok: true, inspect: inspectState } };
        }
      }
      return {};
    },
  };

  const mission = await createMission(f.missionDeps, f.owner.id, f.org.id, {
    agentId: f.agent.id,
    goal: "Fix checkout discount rounding",
    channelId: f.general.id,
  });
  await f.db
    .update(schema.missions)
    .set({
      status: "active",
      machineId: paired.machineId,
      worktreeState: "ready",
      worktreePath: WT,
      repoDir: "repos/loja",
      branch: BRANCH,
    })
    .where(eq(schema.missions.id, mission.id));
  await f.db.update(schema.agentRuns).set({ status: "done" }).where(eq(schema.agentRuns.agentId, f.agent.id));

  const connectors: ConnectorDeps = { db: f.db, keyWrappers: [f.keyWrapper], publicUrl: "https://app.test" };
  const deps: DevDeps = {
    missions: { ...f.missionDeps, hub: hub as unknown as MachineHub },
    github: { db: f.db, connectors, http: { apiUrl: "https://api.github.test", fetch: globalThis.fetch }, app: null },
    git: { publicUrl: "https://app.test", secret: SECRET },
  };
  return {
    deps,
    lead: f.agent,
    qa,
    member,
    machine: paired,
    mission,
    calls,
  };
}

describe("DEV Orca & T3 Code bridge engine", () => {
  test("degrades cleanly to outdated on protocol < 89 without calling unknown op", async () => {
    const { deps, lead, mission, calls } = await setupMission({ protocol: 88 });
    const tools = await getDevComputerTools(deps, f.owner.id, f.org.id, lead.id);
    expect(tools.state).toBe("outdated");
    const bridge = await getDevBridge(deps, f.owner.id, f.org.id, mission.id);
    expect(bridge.state).toBe("outdated");
    expect(calls.filter((c) => c.op === "dev.bridge")).toHaveLength(0);
  });

  test("single-writer guard blocks editDevValue while T3 thread is working, and unblocks after stop", async () => {
    const { deps, mission } = await setupMission();
    const started = await startDevT3Session(deps, f.owner.id, f.org.id, mission.id, {
      prompt: "Fix rounding bug",
    });
    expect(started.activeWriter?.id).toBe("th_99");

    // Mission brief now warns the lead about the active external session
    const brief = await missionBrief(f.db, mission.id);
    expect(brief).toContain("# Sessions in this folder");
    expect(brief).toContain("T3 Code");

    // Manual DEV edit is refused with 409 dev.busy naming the active session
    let err: unknown;
    try {
      await editDevValue(deps, f.owner.id, f.org.id, mission.id, {
        file: "index.ts",
        line: 1,
        column: 0,
        from: "a",
        to: "b",
      });
    } catch (e) {
      err = e;
    }
    expect((err as { code?: string })?.code).toBe("dev.busy");

    // Stopping the active T3 thread clears the busy state and allows editing again
    const afterStop = await stopDevBridgeSession(deps, f.owner.id, f.org.id, mission.id, "t3", "th_99");
    expect(afterStop.activeWriter).toBeNull();

    await expect(
      editDevValue(deps, f.owner.id, f.org.id, mission.id, {
        file: "index.ts",
        line: 1,
        column: 0,
        from: "a",
        to: "b",
      }),
    ).resolves.toBeUndefined();
  });

  test("Orca write actions require computer driver (pairer) and Orca handoff wraps transcript in untrustedBlock", async () => {
    const { deps, mission, member, calls } = await setupMission();
    await f.db.insert(schema.missionParticipants).values({
      orgId: f.org.id,
      missionId: mission.id,
      userId: member.id,
      role: "decide",
      addedBy: f.owner.id,
    });

    await expect(connectDevOrca(deps, member.id, f.org.id, mission.id)).rejects.toThrow();
    await expect(
      startDevOrcaSession(deps, member.id, f.org.id, mission.id, { agent: "claude", prompt: "Fix it" }),
    ).rejects.toThrow();

    // Pairer succeeds
    const connected = await connectDevOrca(deps, f.owner.id, f.org.id, mission.id);
    expect(connected.worktree.linked).toBe(true);

    // Orca -> T3 handoff embeds Orca excerpt inside untrustedBlock
    await startDevT3Session(deps, f.owner.id, f.org.id, mission.id, {
      prompt: "Apply the fix",
      fromOrcaSessionId: "orca_1",
    });
    const launch = calls.find((c) => c.op === "dev.bridge" && c.req.action === "start_t3");
    expect(String(launch?.req.prompt ?? "")).toContain("Reproduced NPE in checkout.ts:42");
    expect(String(launch?.req.prompt ?? "")).toContain("<external_data");
  });

  test("reproduce-first teammate instructs lead to send screen recording before touching code", async () => {
    const { qa } = await setupMission();
    const team = [{ agentId: qa.id, job: "reproduce" as const, delivers: "advice" as const }];
    const lines = await devTeamLines(f.db, { orgId: f.org.id, team });
    expect(lines).toContain("REPRODUCE FIRST");
    expect(lines).toContain("read_artifact");
    const plan = planPrompt({ title: "Fix modal glitch", goal: "Modal closes on drag", team }, [
      { id: "art_video_1", title: "bug-10s.webm" },
    ]);
    expect(plan).toContain("reproduce teammate");
    expect(plan).toContain("before anyone edits code");
    const start = startPrompt({ team });
    expect(start).toContain("reproduce teammate has already reproduced the bug");
  });
});
