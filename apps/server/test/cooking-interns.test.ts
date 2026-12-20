import { afterEach, expect, test } from "bun:test";
import { MACHINE_PROTOCOL_VERSION } from "@dougbot/adapters";
import { eq, schema } from "@dougbot/db";
import { remainingCrew, reserveConsultation } from "../../../packages/engine/src/development/crew";
import { missionBrief } from "../../../packages/engine/src/mission-brief";
import { createMissionToolSource } from "../../../packages/engine/src/mission-tools";
import { startMission } from "../../../packages/engine/src/missions";
import { grantScopes } from "../../../packages/engine/src/tools/scopes";
import { browser, createTestServer, joinByInvitation, pairComputer, seedOrg, signUp, type TestServer } from "./harness";

let t: TestServer;
afterEach(() => t?.close());

test("disposable reviewers use a fresh chat-only session, no tools, and discard answers on pause", async () => {
  t = await createTestServer({ env: { ALLOW_SIGNUP: "true" } });
  const owner = browser(t);
  const { user } = (await (await signUp(owner, "owner@example.com")).json()) as { user: { id: string } };
  const { orgId, agentId, channelId } = await seedOrg(owner);
  const admin = await joinByInvitation(t, owner, orgId, "admin@example.com", { role: "admin" });
  const api = (path: string, init?: Parameters<typeof owner>[1]) =>
    owner(`/api/app/organizations/${orgId}${path}`, init);
  const runner = {
    hostname: "local",
    os: "linux",
    arch: "x64",
    version: "0.5.0",
    protocol: MACHINE_PROTOCOL_VERSION,
    workspace: "/tmp/sandbox",
    exec: true,
  };
  const host = await pairComputer(t, api, runner, { name: "Model" });
  const box = await pairComputer(t, api, runner, { name: "Project" });
  const account = crypto.randomUUID(),
    projectId = crypto.randomUUID(),
    missionId = crypto.randomUUID(),
    threadRootId = crypto.randomUUID(),
    brainModel = "gpt-6.3-astra";
  await t.db
    .insert(schema.machineAccounts)
    .values({ id: account, orgId, machineId: host.machineId, kind: "codex", label: "Private", createdBy: user.id });
  await t.db
    .update(schema.agents)
    .set({ ownerUserId: user.id, machineId: host.machineId, brain: "codex", brainModel, brainAccountId: account })
    .where(eq(schema.agents.id, agentId));
  await t.db.insert(schema.issueProjects).values({ id: projectId, orgId, name: "Shop" });
  await t.db.insert(schema.missions).values({
    id: missionId,
    orgId,
    channelId,
    agentId,
    ownerId: user.id,
    mainSessionId: crypto.randomUUID(),
    threadRootId,
    title: "Private",
    goal: "Secret goal",
    status: "proposed",
    executor: "agent",
    brain: "codex",
    brainModel,
    commandApproval: "always",
    machineId: box.machineId,
    repoDir: "shop",
  });

  const prev = process.env.DOUG_COOKING_TARGET;
  const hub = t.engine.machineHub;
  const turns: { session: { id: string; resume: boolean }; prompt: string }[] = [];
  const reply = (data: unknown) => hub.message(conn, JSON.stringify(data));
  const conn = hub.open({
    send(text: string) {
      const frame = JSON.parse(text);
      if (frame.op !== "brain.turn") return;
      turns.push(frame);
      setTimeout(async () => {
        if (turns.length === 5)
          await t.db.update(schema.missions).set({ status: "paused" }).where(eq(schema.missions.id, missionId));
        await reply({ type: "brain.done", runId: frame.runId });
        await reply({
          type: "result",
          id: frame.id,
          ok: true,
          data: {
            runId: frame.runId,
            final: {
              type: "done",
              text: frame.prompt.includes("export the sum") ? "export const sum = (a:number,b:number)=>a+b;" : "Review",
              session: { id: frame.session.id },
            },
          },
        });
      }, 1);
    },
    close() {},
  });
  try {
    process.env.DOUG_COOKING_TARGET = JSON.stringify({
      orgId,
      ownerId: user.id,
      agents: [agentId],
      modelHost: host.machineId,
      machineId: box.machineId,
      repos: ["shop"],
    });
    await reply({
      type: "hello",
      token: host.token,
      ...runner,
      executors: { codex: { version: "codex-cli 0.170.0" }, detectedAt: "2026-10-17" },
    });
    const queueUrl = `/api/app/organizations/${orgId}/missions/cooking`;
    const add = { action: "add", missionId, projectId };
    expect((await owner(queueUrl, { json: { ...add, crew: ["qa", "qa"] } })).status).toBe(400);
    const all = ["qa", "tests", "review", "risks", "frontend", "backend"];
    expect((await owner(queueUrl, { json: { ...add, crew: all } })).status).toBe(200);
    expect((await owner(queueUrl, { json: { action: "remove", missionId } })).status).toBe(200);
    for (const crewSettings of [
      [{ specialty: "tests" }],
      [{ specialty: "qa", model: "alien" }],
      [{ specialty: "qa", jev: "invalid" }],
      [{ specialty: "qa", jev: "effort", effort: "low" }],
      [{ specialty: "qa", jev: "model", model: brainModel }],
      [{ specialty: "qa", jev: "both", effort: "high" }],
      [{ specialty: "qa", effort: "max" }],
      [{ specialty: "qa", direction: "x".repeat(801) }],
      [{ specialty: "qa" }, { specialty: "qa" }],
    ]) {
      expect((await owner(queueUrl, { json: { ...add, crew: ["qa"], crewSettings } })).status).toBe(400);
    }
    expect((await owner(queueUrl, { json: { ...add, autoCrew: true, crew: ["qa"] } })).status).toBe(400);
    expect((await owner(queueUrl, { json: { ...add, autoCrew: true } })).status).toBe(200);
    for (const role of ["qa", "tests", "risks"] as const)
      expect(await reserveConsultation(t.db, orgId, user.id, missionId, role)).toBeNull();
    expect(await remainingCrew(t.db, orgId, user.id, missionId)).toEqual([]);
    expect((await owner(queueUrl, { json: { action: "remove", missionId } })).status).toBe(200);
    expect(await (await owner(queueUrl, { json: { ...add, autoCrew: true, crewSettings: [] } })).json()).toMatchObject({
      items: [{ missionId, autoCrew: true, crew: [], consulted: [] }],
    });
    expect(await remainingCrew(t.db, orgId, crypto.randomUUID(), missionId)).toEqual([]);
    expect(await remainingCrew(t.db, orgId, user.id, missionId)).toHaveLength(6);
    const attempts = await Promise.allSettled(
      (["qa", "qa", "backend", "frontend", "tests", "risks", "review"] as const).map((role) =>
        reserveConsultation(t.db, orgId, user.id, missionId, role),
      ),
    );
    expect(attempts.filter((a) => a.status === "fulfilled")).toHaveLength(6);
    expect(await remainingCrew(t.db, orgId, user.id, missionId)).toEqual([]);
    expect((await owner(queueUrl, { json: { action: "remove", missionId } })).status).toBe(200);
    const crewSettings = [
      { specialty: "qa", jev: "effort" },
      { specialty: "tests", direction: "export the sum", delivery: "code", model: "gpt-6.2-astra", effort: "high" },
    ];
    expect((await owner(queueUrl, { json: { ...add, crew: ["qa", "tests"], crewSettings } })).status).toBe(200);
    expect(await (await owner(queueUrl)).json()).toMatchObject({
      crewEnabled: true,
      crewJev: false,
      crewModels: expect.arrayContaining(["gpt-6.2-astra"]),
      items: [{ missionId, crew: ["qa", "tests"], crewSettings, consulted: [] }],
    });
    await t.db
      .insert(schema.messages)
      .values({ id: threadRootId, orgId, channelId, authorType: "agent", authorAgentId: agentId, body: "Plan" });
    let triggerMessageId = "";
    await startMission(
      {
        db: t.db,
        missionEngine: {
          startRun: async (_tx, input) => {
            triggerMessageId = input.triggerMessageId;
            return null;
          },
          resumeRun: async () => null,
          cancelRuns: async () => [],
        },
      },
      user.id,
      orgId,
      missionId,
    );
    expect(triggerMessageId).not.toBe("");
    const [notice] = await t.db.select().from(schema.messages).where(eq(schema.messages.id, triggerMessageId));
    expect(notice?.meta).toMatchObject({
      missionInbox: { missionId, requestedBy: user.id, text: expect.stringContaining("temporary specialists: qa") },
    });
    expect(JSON.stringify(notice)).not.toContain("export the sum");
    expect(notice?.body).toContain("cooking-check-source");
    expect(notice?.body).not.toContain("start_task");
    const path = `/api/app/organizations/${orgId}/missions/${missionId}/cooking-interns`;
    const json = { specialty: "qa", question: "How to test delays?" };
    expect((await admin(path, { json })).status).toBe(403);
    expect((await owner(path, { json: { ...json, agentId } })).status).toBe(400);
    expect(turns).toHaveLength(0);
    for (let i = 0; i < 2; i++) {
      const res = await owner(path, { json });
      expect(await res.json()).toEqual({ name: "Bug-Wan", answer: "Review", dismissed: true });
      expect(turns[i]).toMatchObject({
        session: { resume: false },
        account,
        permissions: { mode: "chat" },
        keepAlive: false,
        cwd: "",
        mcp: { tools: "" },
      });
      expect(turns[i]?.prompt).not.toContain("Secret goal");
    }
    expect(turns[0]?.session.id).not.toBe(turns[1]?.session.id);
    await grantScopes(t.db, orgId, agentId, [{ connectionId: null, scope: "tool:request_review" }], user.id);
    const ctx = { db: t.db, orgId, agentId, channelId, threadRootId, triggerMessageId, runId: crypto.randomUUID() };
    let routed = 0;
    const source = createMissionToolSource({
      hub,
      pubsub: t.adapters.pubsub,
      judge: {
        name: "jev",
        async ask(req) {
          routed++;
          expect(Object.keys(req.questions)).toEqual(["effort"]);
          return { effort: { choice: "low" } };
        },
      },
    });
    const review = (await source.tools(ctx)).find((t) => t.name === "request_review");
    if (!review) throw new Error("Expected leader review tool");
    expect(await missionBrief(t.db, missionId)).toContain("temporary specialists: qa");
    const question = { specialty: "qa", title: "Find a regression" };
    expect((await review.execute({ ...question, specialty: "backend" }, ctx)).isError).toBe(true);
    expect((await review.execute(question, { ...ctx, channelId: crypto.randomUUID() })).isError).toBe(true);
    expect(turns).toHaveLength(2);
    const job = { specialty: "qa", question: "Check quality" };
    expect((await review.execute({ title: "bad", delegations: [job, job] }, ctx)).isError).toBe(true);
    expect(turns).toHaveLength(2);
    const advice = await review.execute(
      { title: "parallel", delegations: [job, { specialty: "tests", question: "Build the sum function" }] },
      ctx,
    );
    expect(advice.content).toContain("export const sum");
    expect(routed).toBe(1);
    expect(turns.find((t) => t.prompt.includes("Check quality"))).toMatchObject({ model: brainModel, effort: "low" });
    const code = turns.find((t) => t.prompt.includes("export the sum"));
    expect(code).toMatchObject({
      model: "gpt-6.2-astra",
      effort: "high",
      permissions: { mode: "chat" },
      mcp: { tools: "" },
      cwd: "",
    });
    expect(turns.filter((t) => t.prompt.includes("export the sum"))).toHaveLength(1);
    expect(new Set(turns.map((t) => t.session.id)).size).toBe(4);
    expect(advice.content).toContain("Bug-Wan");
    expect(advice.data?.pause).toBeUndefined();
    expect((await review.execute(question, ctx)).isError).toBe(true);
    expect(turns).toHaveLength(4);
    expect(turns[2]?.session.id).not.toEqual(turns[1]?.session.id);
    expect(turns[2]?.prompt).not.toContain("Secret goal");
    expect(await (await owner(queueUrl)).json()).toMatchObject({
      executions: [{ missionId, crew: ["qa", "tests"], consulted: expect.arrayContaining(["qa", "tests"]) }],
    });
    expect(await missionBrief(t.db, missionId)).not.toContain("temporary specialists:");
    expect((await owner(path, { json })).status).toBe(403);
    expect((await owner(path, { json })).status).toBe(403);
    expect(turns).toHaveLength(5);
  } finally {
    if (prev === undefined) delete process.env.DOUG_COOKING_TARGET;
    else process.env.DOUG_COOKING_TARGET = prev;
  }
});

test("Jev requires opt-in for each dimension and receives only categorical metadata", async () => {
  const { crewRoute } = await import("../../../packages/engine/src/development/crew-routing");
  const { brainModelForTier } = await import("../../../packages/engine/src/auto-model");
  const requests: import("../../../packages/engine/src/judge").JudgeRequest[] = [];
  const judge: import("../../../packages/engine/src/judge").Judge = {
    name: "jev",
    async ask(request) {
      requests.push(request);
      return { tier: { choice: "small" }, effort: { choice: "low" } };
    },
  };
  const setting = { specialty: "frontend" as const, direction: "private brief" };
  const leader = "gpt-6.3-astra";
  const selected = brainModelForTier("codex", "small");
  if (!selected) throw new Error("Codex routing needs a small model");
  const run = (options: Partial<import("../../../packages/engine/src/development/crew").CrewSetting>) =>
    crewRoute(judge, "org", "agent", leader, { ...setting, ...options }, 500);
  expect(await run({})).toEqual({ model: leader, effort: "medium", routing: "local" });
  expect(await run({ model: leader, effort: "high" })).toMatchObject({
    model: leader,
    effort: "high",
    routing: "manual",
  });
  expect(await run({ effort: "low" })).toMatchObject({ model: leader, effort: "low" });
  expect(requests).toHaveLength(0);
  expect(await run({ jev: "effort", model: leader })).toEqual({ model: leader, effort: "low", routing: "jev" });
  expect(await run({ jev: "model", effort: "high" })).toEqual({ model: selected, effort: "high", routing: "jev" });
  expect(await run({ jev: "both" })).toEqual({ model: selected, effort: "low", routing: "jev" });
  expect(requests.map((r) => Object.keys(r.questions))).toEqual([["effort"], ["tier"], ["tier", "effort"]]);
  for (const request of requests) {
    expect(request.calibrated).toBe(true);
    expect(request.state).toEqual({ specialty: "frontend", delivery: "advice", size: "short" });
    expect(JSON.stringify(request)).not.toContain("private brief");
  }
});
test("unavailable Jev uses local defaults without asking a different provider", async () => {
  const { crewRoute } = await import("../../../packages/engine/src/development/crew-routing");
  const leader = "gpt-6.3-astra";
  const setting = { specialty: "risks" as const, jev: "both" as const };
  let calls = 0;
  const judge = {
    name: "jev",
    async ask() {
      calls++;
      throw new Error("unavailable");
    },
  };
  const local = { model: leader, effort: "high", routing: "local" } as const;
  expect(await crewRoute({ ...judge, nameFor: () => "llm" }, "org", "agent", leader, setting, 200)).toEqual(local);
  expect(calls).toBe(0);
  expect(await crewRoute(judge, "org", "agent", leader, setting, 200)).toEqual(local);
  expect(calls).toBe(1);
  expect(
    await crewRoute(
      { ...judge, ask: async () => ({ tier: { choice: "invalid" }, effort: { choice: "max" } }) },
      "org",
      "agent",
      leader,
      setting,
      500,
    ),
  ).toEqual(local);
});
