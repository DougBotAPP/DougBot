import { afterEach, expect, test } from "bun:test";
import { MACHINE_PROTOCOL_VERSION } from "@dougbot/adapters";
import { eq, schema } from "@dougbot/db";
import { browser, createTestServer, joinByInvitation, pairComputer, seedOrg, signUp, type TestServer } from "./harness";

let t: TestServer;
afterEach(() => t?.close());

test("Let's Get Cooking keeps a private project queue without starting missions", async () => {
  t = await createTestServer({ env: { ALLOW_SIGNUP: "true" } });
  const owner = browser(t);
  const { user } = (await (await signUp(owner, "owner@example.com")).json()) as { user: { id: string } };
  const { orgId, channelId, agentId } = await seedOrg(owner);
  const otherOwner = browser(t);
  await signUp(otherOwner, "second-owner@example.com");
  const other = await seedOrg(otherOwner);
  expect(other.orgId).not.toBe(orgId);
  const admin = await joinByInvitation(t, owner, orgId, "admin@example.com", { role: "admin" });
  const url = `/api/app/organizations/${orgId}/missions/cooking`;
  const read = async () => {
    const res = await owner(url);
    expect(res.status).toBe(200);
    return (await res.json()) as {
      items: { missionId: string; projectId: string }[];
      policies: unknown[];
      folders: unknown[];
      bindings: unknown[];
      agentLimits: unknown[];
      candidates: { missionId: string }[];
      executions: { missionId: string; projectId: string; status: string }[];
    };
  };
  const projectId = crypto.randomUUID(),
    second = crypto.randomUUID(),
    foreign = crypto.randomUUID();
  await t.db.insert(schema.issueProjects).values([
    { id: projectId, orgId, name: "Store" },
    { id: second, orgId, name: "Mobile" },
    { id: foreign, orgId: other.orgId, name: "Store" },
  ]);
  const first = crypto.randomUUID(),
    next = crypto.randomUUID(),
    third = crypto.randomUUID();
  await t.db.insert(schema.missions).values(
    [first, next, third].map((id) => ({
      id,
      orgId,
      agentId,
      channelId,
      ownerId: user.id,
      title: id,
      goal: "test",
      mainSessionId: crypto.randomUUID(),
      threadRootId: crypto.randomUUID(),
    })),
  );
  const json = { action: "add", missionId: first, projectId };
  expect((await browser(t)(url)).status).toBe(401);
  expect((await owner(url, { json, origin: "https://other.example" })).status).toBe(403);
  expect((await owner(url, { json: { ...json, repoDir: "input" } })).status).toBe(400);
  expect((await read()).candidates).toHaveLength(3);
  expect((await admin(url)).status).toBe(200);
  expect(await (await admin(url)).json()).toEqual({
    items: [],
    candidates: [],
    executions: [],
    policies: [],
    folders: [],
    bindings: [],
    agentLimits: [],
  });
  expect((await admin(url, { json })).status).toBe(404);
  expect((await owner(url, { json: { ...json, projectId: foreign } })).status).toBe(404);
  expect((await read()).items).toEqual([]);
  const added = await Promise.all([owner(url, { json }), owner(url, { json })]);
  expect(added.map((r) => r.status)).toEqual([200, 200]);
  expect((await owner(url, { json: { ...json, missionId: next } })).status).toBe(200);
  expect((await owner(url, { json: { ...json, missionId: third, projectId: second } })).status).toBe(200);
  expect((await owner(url, { json: { ...json, projectId: second } })).status).toBe(409);
  expect((await read()).items.map((i) => i.missionId)).toEqual([first, next, third]);
  expect((await read()).candidates).toEqual([]);
  expect(await (await admin(url)).json()).toEqual({
    items: [],
    candidates: [],
    executions: [],
    policies: [],
    folders: [],
    bindings: [],
    agentLimits: [],
  });
  const remove = { action: "remove", missionId: first };
  expect((await admin(url, { json: remove })).status).toBe(404);
  expect((await owner(url, { json: remove })).status).toBe(200);
  expect((await owner(url, { json })).status).toBe(200);
  expect((await read()).items.map((i) => i.missionId)).toEqual([next, third, first]);
  await t.db.update(schema.issueProjects).set({ archivedAt: new Date() }).where(eq(schema.issueProjects.id, projectId));
  expect((await read()).items.map((i) => i.missionId)).toEqual([third]);
  expect((await owner(url, { json })).status).toBe(404);
  expect((await owner(url, { json: { ...json, projectId: second } })).status).toBe(200);
  expect((await read()).items.map((i) => i.missionId)).toEqual([third, first]);
  expect(await t.db.select().from(schema.machineTasks)).toHaveLength(0);
  await t.db.update(schema.missions).set({ status: "active" }).where(eq(schema.missions.id, first));
  expect((await owner(url, { json })).status).toBe(404);
  expect((await read()).items.map((i) => i.missionId)).toEqual([third]);
  await t.db.update(schema.channels).set({ archivedAt: new Date() }).where(eq(schema.channels.id, channelId));
  expect(await read()).toEqual({
    items: [],
    candidates: [],
    executions: [],
    policies: [],
    folders: [],
    bindings: [],
    agentLimits: [],
  });
  expect((await owner(url, { json: { ...json, missionId: third } })).status).toBe(404);
});

test("manual launch rechecks the reviewed proposal, admits it once, and tracks the native status", async () => {
  t = await createTestServer({ env: { ALLOW_SIGNUP: "true" }, reply: () => ({ chunks: ["ok"] }) });
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const { orgId, channelId, agentId } = await seedOrg(owner);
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
  const paired = await pairComputer(t, api, runner, { name: "Disposable" });
  expect(
    (await api(`/agents/${agentId}/computer/target`, { method: "PUT", json: { machineId: paired.machineId } })).status,
  ).toBe(200);
  const hub = t.engine.machineHub;
  const requestedRepos: string[] = [];
  const conn = hub.open({
    send(text: string) {
      const frame = JSON.parse(text);
      if (frame.op === "mission.worktree" && frame.action === "ensure") requestedRepos.push(frame.repo);
      if (frame.type === "request")
        setTimeout(
          () =>
            void hub.message(
              conn,
              JSON.stringify({
                type: "result",
                id: frame.id,
                ok: true,
                data: frame.op === "read" ? { base64: null } : { size: 0 },
              }),
            ),
          1,
        );
    },
    close() {},
  });
  await hub.message(conn, JSON.stringify({ type: "hello", token: paired.token, ...runner }));
  const projectId = crypto.randomUUID();
  await t.db.insert(schema.issueProjects).values({ id: projectId, orgId, name: "Store" });
  const proposal = await api("/missions", { json: { agentId, channelId, goal: "Build a page", title: "Page" } });
  expect(proposal.status).toBe(201);
  const m = (await proposal.json()) as {
    id: string;
    repoDir: string;
    plan: { version: number };
    commandApproval: string;
    executor: string;
    title: string;
  };
  const path = `/missions/${m.id}/cooking-start`;
  const json = {
    projectId,
    agentId,
    machineId: paired.machineId,
    executor: m.executor,
    expectedRepoDir: m.repoDir,
    planVersion: m.plan.version,
    commandApproval: m.commandApproval,
    title: m.title,
  };
  expect((await api(path, { json })).status).toBe(404);
  expect((await api("/missions/cooking", { json: { action: "add", missionId: m.id, projectId } })).status).toBe(200);
  const admin = await joinByInvitation(t, owner, orgId, "admin@example.com", { role: "admin" });
  expect((await admin(`/api/app/organizations/${orgId}${path}`, { json })).status).toBe(403);
  expect((await api(path, { json: { ...json, planVersion: 99 } })).status).toBe(409);
  expect((await api(path, { json: { ...json, projectId: crypto.randomUUID() } })).status).toBe(404);
  expect((await api(path, { json: { ...json, repoDir: "injected" } })).status).toBe(400);
  expect((await api(path, { json })).status).toBe(409);
  await t.db
    .insert(schema.missionPlanVersions)
    .values({ orgId, missionId: m.id, version: 1, items: [{ id: "one", title: "Check page", status: "todo" }] });
  await t.db
    .update(schema.missions)
    .set({ planVersion: 1, planTotal: 1, repoDir: "changed" })
    .where(eq(schema.missions.id, m.id));
  json.planVersion = 1;
  expect((await api(path, { json })).status).toBe(409);
  json.expectedRepoDir = "changed";
  expect(requestedRepos).toEqual([]);
  const attempts = await Promise.all([api(path, { json }), api(path, { json })]);
  expect(attempts.map((r) => r.status).sort()).toEqual([200, 409]);
  expect(requestedRepos).toEqual(["changed"]);
  expect(await (await api("/missions/cooking")).json()).toMatchObject({
    items: [],
    executions: [{ missionId: m.id, projectId, status: "active" }],
  });
});

test("split project executor keeps the original paired Codex account and rejects unbound scopes", async () => {
  const { cookingTarget, cookingScope } = await import("../../../packages/engine/src/development/cooking-target");
  const { missionSession } = await import("../../../packages/engine/src/missions-engine");
  const { eligibleMissionAgents, proposeMission } = await import("../../../packages/engine/src/missions");
  t = await createTestServer({ env: { ALLOW_SIGNUP: "true" } });
  const owner = browser(t);
  const { user } = (await (await signUp(owner, "owner@example.com")).json()) as { user: { id: string } };
  const { orgId, agentId, channelId } = await seedOrg(owner);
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
  const host = await pairComputer(t, api, { ...runner, exec: false }, { name: "Model" });
  const box = await pairComputer(t, api, runner, { name: "Project" });
  const account = crypto.randomUUID();
  await t.db
    .insert(schema.machineAccounts)
    .values({ id: account, orgId, machineId: host.machineId, kind: "codex", label: "Private", createdBy: user.id });
  await t.db
    .update(schema.agents)
    .set({ ownerUserId: user.id, machineId: host.machineId, brain: "codex", brainAccountId: account })
    .where(eq(schema.agents.id, agentId));
  const prior = process.env.DOUG_COOKING_TARGET;
  try {
    process.env.DOUG_COOKING_TARGET = JSON.stringify({
      orgId,
      agents: [agentId],
      ownerId: user.id,
      modelHost: host.machineId,
      machineId: box.machineId,
      repos: ["first", "second"],
    });
    const hub = t.engine.machineHub;
    const conn = hub.open({ send() {}, close() {} });
    await hub.message(conn, JSON.stringify({ type: "hello", token: box.token, ...runner }));
    const deps = { db: t.db, hub };
    const absent = await api("/missions", { json: { agentId, channelId, goal: "Missing folder" } });
    expect(absent.status).toBe(400);
    expect(await t.db.select().from(schema.missions)).toHaveLength(0);
    expect((await eligibleMissionAgents(deps, user.id, orgId)).find((a) => a.agentId === agentId)?.machine?.id).toBe(
      box.machineId,
    );
    expect(await cookingTarget(t.db, crypto.randomUUID(), agentId, user.id)).toBeNull();
    await expect(cookingTarget(t.db, orgId, agentId, "other")).rejects.toThrow();
    const input = {
      orgId,
      agentId,
      ownerId: user.id,
      channelId,
      goal: "Check",
      title: "Project",
      threadRootId: crypto.randomUUID(),
      plan: ["Inspect"],
    };
    await t.db.insert(schema.messages).values({
      id: input.threadRootId,
      orgId,
      channelId,
      authorType: "person",
      authorUserId: user.id,
      body: input.goal,
      origin: "app",
    });
    await expect(proposeMission(deps, { ...input, repoDir: "other" })).rejects.toThrow();
    const m = await proposeMission(deps, { ...input, repoDir: "first" });
    const alternate = crypto.randomUUID();
    await t.db.insert(schema.messages).values({
      id: alternate,
      orgId,
      channelId,
      authorType: "person",
      authorUserId: user.id,
      body: "Second project",
      origin: "app",
    });
    const parallel = await proposeMission(deps, { ...input, threadRootId: alternate, repoDir: "second" });
    expect(parallel.mainSessionId).not.toBe(m.mainSessionId);
    expect(parallel.threadRootId).not.toBe(m.threadRootId);
    expect(await cookingScope(t.db, parallel)).toEqual({ cookingMissionId: parallel.id });
    expect(m.machineId).toBe(box.machineId);
    expect(m.brain).toBe("codex");
    expect(await cookingScope(t.db, m)).toEqual({ cookingMissionId: m.id });
    await expect(cookingScope(t.db, { ...m, commandApproval: "never" })).rejects.toThrow();
    expect(await missionSession(t.db, m, "codex")).toMatchObject({ machineId: host.machineId, cwd: "" });
    const [saved] = await t.db.select().from(schema.agents).where(eq(schema.agents.id, agentId));
    expect(saved).toMatchObject({ machineId: host.machineId, brainAccountId: account });
  } finally {
    if (prior === undefined) delete process.env.DOUG_COOKING_TARGET;
    else process.env.DOUG_COOKING_TARGET = prior;
  }
});
