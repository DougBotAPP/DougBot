import { afterEach, expect, test } from "bun:test";
import { MACHINE_PROTOCOL_VERSION, type ServerFrame } from "@dougbot/adapters";
import { eq, schema } from "@dougbot/db";
import { browser, createTestServer, pairComputer, seedOrg, signUp, type TestServer } from "./harness";

let t: TestServer;
afterEach(async () => {
  await t?.close();
});

const RUNNER = {
  hostname: "mac-pro",
  os: "darwin",
  arch: "arm64",
  version: "1.0.0",
  protocol: MACHINE_PROTOCOL_VERSION,
  workspace: "/Users/sam/doug",
};

type ReqFrame = Extract<ServerFrame, { type: "request" }>;

function connectBridgeRunner(answer: (frame: ReqFrame) => unknown) {
  const hub = t.engine.machineHub;
  const seen: ReqFrame[] = [];
  const reply = (frame: unknown) => hub.message(conn, JSON.stringify(frame));
  const conn = hub.open({
    send(text: string) {
      const frame = JSON.parse(text) as ServerFrame;
      if (frame.type !== "request") return;
      seen.push(frame);
      setTimeout(() => {
        const ok = (data: unknown) => void reply({ type: "result", id: frame.id, ok: true, data });
        if (frame.op === "read") return ok({ base64: null, size: 0 });
        if (frame.op === "brain.turn") {
          const final = { type: "done", text: "ok", session: { id: frame.session.id } };
          return void reply({ type: "brain.done", runId: frame.runId }).then(() => ok({ runId: frame.runId, final }));
        }
        return ok(answer(frame) ?? { size: 0 });
      }, 1);
    },
    close() {},
  });
  return {
    seen,
    hello: (token: string, protocol = MACHINE_PROTOCOL_VERSION) =>
      reply({ type: "hello", token, ...RUNNER, protocol, exec: true }),
  };
}

test("DEV Orca & T3 HTTP routes work end-to-end through Hono, Engine, and MachineHub protocol 89", async () => {
  t = await createTestServer({ env: { ALLOW_SIGNUP: "true" }, reply: () => ({ chunks: ["ok"] }) });
  const owner = browser(t);
  await signUp(owner, "sam@example.com");
  const { orgId, channelId, agentId, credentialId } = await seedOrg(owner);
  const api = (path: string, init?: Parameters<typeof owner>[1]) =>
    owner(`/api/app/organizations/${orgId}${path}`, init);

  // Passive readiness validates agentId UUID and degrades cleanly without a computer.
  expect((await api("/dev/computer-tools?agentId=not-a-uuid")).status).toBe(400);
  const noCompRes = await api(`/dev/computer-tools?agentId=${agentId}`);
  expect(noCompRes.status).toBe(200);
  expect(await noCompRes.json()).toMatchObject({ state: "no_computer", orca: null, t3: null });

  // Pair and connect a protocol-89 runner on the hub.
  const paired = await pairComputer(t, api, { ...RUNNER, exec: true }, { name: "MacBook Pro" });
  await t.db.update(schema.agents).set({ machineId: paired.machineId }).where(eq(schema.agents.id, agentId));

  let threadState: "working" | "idle" = "working";
  let launched = false;
  const runner = connectBridgeRunner((frame) => {
    if (frame.op !== "dev.bridge") return { ok: true };
    if (frame.action === "status") {
      return {
        status: {
          orca: { state: "ready", running: true, version: "0.0.81" },
          t3: { state: "ready", running: launched, version: "0.1.16", syncedCount: 1 },
          orcaAgents: ["claude", "codex"],
        },
      };
    }
    const inspect = {
      orca: { state: "ready", running: true, version: "0.0.81" },
      t3: { state: "ready", running: launched, version: "0.1.16", syncedCount: 1 },
      worktree: { linked: true, branch: "doug/frete", canActivate: true },
      project: { linked: launched, name: "loja" },
      sessions: launched
        ? [
            {
              id: "th_live_1",
              tool: "t3",
              kind: "thread",
              title: "Corrigir bug de frete",
              state: threadState,
              model: "gpt-6.3-astra",
              canSend: true,
              canStop: threadState === "working",
            },
          ]
        : [],
      orcaAgents: ["claude", "codex"],
    };
    if (frame.action === "inspect") return { inspect };
    if (frame.action === "start_t3") {
      launched = true;
      threadState = "working";
      return { action: { ok: true, session: inspect.sessions[0], inspect } };
    }
    if (frame.action === "read") {
      return {
        read: {
          session: inspect.sessions[0],
          text: "[assistant] Corrigi frete.ts e rodei bun test (6 pass).",
          truncated: false,
        },
      };
    }
    if (frame.action === "send") return { action: { ok: true, inspect } };
    if (frame.action === "activate_t3") return { action: { ok: true } };
    if (frame.action === "answer_pending") return { action: { ok: true, inspect } };
    if (frame.action === "stop") {
      threadState = "idle";
      return {
        action: {
          ok: true,
          inspect: { ...inspect, sessions: [{ ...inspect.sessions[0], state: "idle", canStop: false }] },
        },
      };
    }
    return { action: { ok: true, inspect } };
  });
  await runner.hello(paired.token);

  // 1. Passive computer-tools readiness over HTTP -> protocol 89 `dev.bridge status`
  const toolsRes = await api(`/dev/computer-tools?agentId=${agentId}`);
  expect(toolsRes.status).toBe(200);
  expect(await toolsRes.json()).toMatchObject({
    state: "ready",
    machineName: "MacBook Pro",
    orca: { state: "ready", running: true, version: "0.0.81" },
    t3: { state: "ready", running: false, version: "0.1.16", syncedCount: 1 },
    orcaAgents: ["claude", "codex"],
    canDriveOrca: true,
  });

  // 2. Create a mission with a reproduce-first QA teammate over HTTP
  const qaRes = await api("/agents", {
    json: {
      name: "Nina",
      handle: "nina",
      role: "QA e Testes",
      model: "claude-sonnet-5-5",
      credentialId,
      monthlyBudgetUsd: 50,
    },
  });
  expect(qaRes.status).toBe(201);
  const qa = (await qaRes.json()) as { id: string };

  const missionRes = await api("/missions", {
    json: {
      agentId,
      channelId,
      goal: "Corrigir bug de frete",
      team: [{ agentId: qa.id, job: "reproduce", delivers: "advice" }],
    },
  });
  expect(missionRes.status).toBe(201);
  const mission = (await missionRes.json()) as {
    id: string;
    team: Array<{ agentId: string; job: string; delivers: string }>;
  };
  expect(mission.team).toEqual([{ agentId: qa.id, job: "reproduce", delivers: "advice" }]);

  await t.db
    .update(schema.missions)
    .set({ worktreeState: "ready", worktreePath: ".worktrees/frete", branch: "doug/frete" })
    .where(eq(schema.missions.id, mission.id));

  // 3. GET /bridge
  const bridge0 = await api(`/dev/missions/${mission.id}/bridge`);
  expect(bridge0.status).toBe(200);
  expect(await bridge0.json()).toMatchObject({ state: "ready", sessions: [], canAct: true, canDriveOrca: true });

  // 4. POST /bridge/t3/start -> validates prompt & launches via protocol 89
  expect((await api(`/dev/missions/${mission.id}/bridge/t3/start`, { json: { prompt: "" } })).status).toBe(400);
  expect(
    (await api(`/dev/missions/${mission.id}/bridge/orca/start`, { json: { agent: "bash", prompt: "x" } })).status,
  ).toBe(400);

  const started = await api(`/dev/missions/${mission.id}/bridge/t3/start`, {
    json: { prompt: "Corrigir limite de frete" },
  });
  expect(started.status).toBe(200);
  expect(await started.json()).toMatchObject({
    state: "ready",
    activeWriter: { tool: "t3", id: "th_live_1" },
  });

  // 5. GET /bridge/sessions/t3/th_live_1 (read) + POST /send + POST /post + POST /stop
  const readRes = await api(`/dev/missions/${mission.id}/bridge/sessions/t3/th_live_1`);
  expect(readRes.status).toBe(200);
  expect(await readRes.json()).toMatchObject({
    session: { id: "th_live_1", tool: "t3" },
    text: "[assistant] Corrigi frete.ts e rodei bun test (6 pass).",
    truncated: false,
  });

  const sendRes = await api(`/dev/missions/${mission.id}/bridge/sessions/t3/th_live_1/send`, {
    json: { message: "Adicione teste de regressão" },
  });
  expect(sendRes.status).toBe(200);

  const postRes = await api(`/dev/missions/${mission.id}/bridge/sessions/t3/th_live_1/post`, { json: {} });
  expect(postRes.status).toBe(200);

  const stopRes = await api(`/dev/missions/${mission.id}/bridge/sessions/t3/th_live_1/stop`, { json: {} });
  expect(stopRes.status).toBe(200);
  expect(await stopRes.json()).toMatchObject({
    state: "ready",
    activeWriter: null,
  });

  // 6. Protocol 92 v2 actions succeed end-to-end on a protocol-92 runner.
  const activateRes = await api(`/dev/missions/${mission.id}/bridge/t3/activate`, { json: {} });
  expect(activateRes.status).toBe(200);
  expect(await activateRes.json()).toEqual({ ok: true });

  const queueRes = await api(`/dev/missions/${mission.id}/bridge/sessions/t3/th_live_1/send`, {
    json: { message: "Later", mode: "queue" },
  });
  expect(queueRes.status).toBe(200);

  const answerRes = await api(`/dev/missions/${mission.id}/bridge/sessions/t3/th_live_1/answer`, {
    json: { requestId: "req_1", answer: "Yes" },
  });
  expect(answerRes.status).toBe(200);

  expect(runner.seen.some((f) => f.op === "dev.bridge" && f.action === "activate_t3")).toBe(true);
  expect(
    runner.seen.some((f) => f.op === "dev.bridge" && f.action === "send" && "mode" in f && f.mode === "queue"),
  ).toBe(true);
  expect(
    runner.seen.some(
      (f) => f.op === "dev.bridge" && f.action === "answer_pending" && "requestId" in f && f.requestId === "req_1",
    ),
  ).toBe(true);

  // 7. Older protocol-89 runners still degrade cleanly to 409 dev.outdated on v2 actions.
  const runner89 = connectBridgeRunner(() => ({ ok: true }));
  await runner89.hello(paired.token, 89);

  const outdatedActivate = await api(`/dev/missions/${mission.id}/bridge/t3/activate`, { json: {} });
  expect(outdatedActivate.status).toBe(409);
  expect(await outdatedActivate.json()).toMatchObject({ error: { code: "dev.outdated" } });

  const outdatedQueue = await api(`/dev/missions/${mission.id}/bridge/sessions/t3/th_live_1/send`, {
    json: { message: "Later", mode: "queue" },
  });
  expect(outdatedQueue.status).toBe(409);
  expect(await outdatedQueue.json()).toMatchObject({ error: { code: "dev.outdated" } });

  const outdatedAnswer = await api(`/dev/missions/${mission.id}/bridge/sessions/t3/th_live_1/answer`, {
    json: { requestId: "req_1", answer: "Yes" },
  });
  expect(outdatedAnswer.status).toBe(409);
  expect(await outdatedAnswer.json()).toMatchObject({ error: { code: "dev.outdated" } });
});
