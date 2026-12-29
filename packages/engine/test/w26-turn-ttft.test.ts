import { afterEach, describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { performance } from "node:perf_hooks";
import { type GitSyncRepo, MACHINE_PROTOCOL_VERSION, type ServerFrame } from "@dougbot/adapters";
import { and, eq, schema, sql } from "@dougbot/db";
import {
  agentCoAuthorOn,
  CONVERSATION_SESSION_CAP,
  clearAgentCoAuthorCache,
  clearJobSkillsCache,
  clearPrepareAgentCodeCache,
  cliSessionTurn,
  cloneOnMachine,
  connectorGrantValidator,
  createApiKeyConnection,
  createJevJudge,
  dougSkills,
  enableAccountStandIns,
  enableCaches,
  type GitHubAppConfig,
  jobSkills,
  type MachineHub,
  prepareAgentCode,
  ROUTINE_SESSION_CAP,
  resolveBrain,
  sessionSize,
  setAgentCoAuthor,
  setAgentComputerTarget,
  setAgentRepositories,
  setAgentScopes,
} from "../src";
import { bindSession } from "../src/cli-session/bindings";
import { type Fixture, SECRET, setup } from "./fixtures";
import { pairMachine } from "./machine-fixtures";

const openFixtures: Fixture[] = [];

async function openFixture(opts?: Parameters<typeof setup>[0]): Promise<Fixture> {
  const fx = await setup(opts);
  openFixtures.push(fx);
  return fx;
}

afterEach(async () => {
  enableCaches(false);
  enableAccountStandIns(false);
  clearPrepareAgentCodeCache();
  clearJobSkillsCache();
  clearAgentCoAuthorCache();
  while (openFixtures.length > 0) {
    const fx = openFixtures.pop();
    if (!fx) continue;
    await fx.machineHub?.stop();
    await fx.close();
  }
});

interface QueryLog {
  sql: string;
}

function spyQueries(db: Fixture["db"]) {
  const queries: QueryLog[] = [];
  const client = (db as unknown as { $client: { query: (...args: unknown[]) => Promise<unknown> } }).$client;
  const original = client.query.bind(client);
  client.query = (async (...args: unknown[]) => {
    const first = args[0];
    const text = typeof first === "string" ? first : String((first as { text?: string } | null)?.text ?? "");
    queries.push({ sql: text });
    return original(...args);
  }) as typeof client.query;
  return {
    queries,
    countMatching: (pattern: RegExp) => queries.filter((q) => pattern.test(q.sql)).length,
    reset: () => {
      queries.length = 0;
    },
    restore: () => {
      client.query = original;
    },
  };
}

const PUBLIC_URL = "https://agentes.test";
const RUNNER = { hostname: "mac", os: "darwin", arch: "arm64", version: "0.10.0", workspace: "/Users/w/agentes" };
const FOLDER = "/Users/w/agentes/dev-0193aaaa";

const APP: GitHubAppConfig = {
  appId: "123",
  privateKey: generateKeyPairSync("rsa", { modulusLength: 2048 })
    .privateKey.export({ type: "pkcs1", format: "pem" })
    .toString(),
};
const APP_TOKEN = `ghs_123_eyJhbGciOiJSUzI1NiJ9.${"e".repeat(420)}.${"s-ig_".repeat(16)}`;

type RequestFrame = Extract<ServerFrame, { type: "request" }>;
type SyncFrame = Extract<RequestFrame, { op: "git.sync" }>;

async function setupGitWorld(options: { withApp?: boolean; syncDelayMs?: number } = {}) {
  const f = await openFixture({ machines: true, reply: () => ({ chunks: ["ok"] }) });
  const hub = f.machineHub as MachineHub;
  const connectors = { db: f.db, keyWrappers: [f.keyWrapper], publicUrl: PUBLIC_URL };
  const connection = await createApiKeyConnection(connectors, f.owner.id, f.org.id, {
    connector: "github",
    apiKey: "ghp_secret_123456",
  });
  await setAgentScopes(
    f.db,
    f.owner.id,
    f.org.id,
    f.agent.id,
    [{ connectionId: connection.id, scope: "github:git.read" }],
    connectorGrantValidator,
  );
  const deps = { db: f.db, pubsub: f.pubsub, publicUrl: PUBLIC_URL };
  const paired = await pairMachine(deps, f.owner.id, f.org.id, { name: "Mac", ...RUNNER });
  await setAgentComputerTarget(deps, f.owner.id, f.org.id, f.agent.id, paired.machineId);

  const sent: ServerFrame[] = [];
  const listing: { dirs: string[] } = { dirs: [] };
  const answers: { fn: (req: SyncFrame) => GitSyncRepo[] } = {
    fn: (req) =>
      req.repos.map((r) => ({
        repo: r.repo,
        dir: r.dir,
        path: `${FOLDER}/${r.dir}`,
        status: "updated",
        defaultBranch: "main",
      })),
  };
  const reply = (frame: unknown) => hub.message(conn, JSON.stringify(frame));
  const socket = {
    send(text: string) {
      const frame = JSON.parse(text) as ServerFrame;
      sent.push(frame);
      if (frame.type === "request" && frame.op === "list") {
        const entries = listing.dirs.map((p) => ({ path: p, isDir: true, size: 0 }));
        setTimeout(() => void reply({ type: "result", id: frame.id, ok: true, data: { entries } }), 1);
      }
      if (frame.type === "request" && frame.op === "git.sync") {
        setTimeout(() => {
          try {
            void reply({ type: "result", id: frame.id, ok: true, data: { repos: answers.fn(frame) } });
          } catch (err) {
            void reply({ type: "result", id: frame.id, ok: false, error: { code: "internal", message: String(err) } });
          }
        }, options.syncDelayMs ?? 1);
      }
    },
    close() {
      void hub.close(conn);
    },
  };
  const conn = hub.open(socket);
  await hub.message(
    conn,
    JSON.stringify({ type: "hello", token: paired.token, ...RUNNER, protocol: MACHINE_PROTOCOL_VERSION, exec: true }),
  );

  let github: { app: GitHubAppConfig; http: { apiUrl: string; fetch: typeof fetch } } | null = null;
  if (options.withApp) {
    await f.db
      .insert(schema.githubAppInstallations)
      .values({ orgId: f.org.id, installationId: 9, accountLogin: "acme", accountType: "Organization" });
    const appFetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (/\/repos\/acme\/[^/]+\/installation$/.test(url)) return Response.json({ id: 9 });
      if (url.endsWith("/app/installations/9/access_tokens")) {
        return Response.json({ token: APP_TOKEN, expires_at: new Date(Date.now() + 3600_000).toISOString() });
      }
      return new Response("unexpected", { status: 500 });
    }) as typeof globalThis.fetch;
    github = { app: APP, http: { apiUrl: "https://api.github.test", fetch: appFetch } };
  }

  return {
    f,
    hub,
    paired,
    sent,
    listing,
    answers,
    syncs: () => sent.filter((s): s is SyncFrame => s.type === "request" && s.op === "git.sync"),
    lists: () => sent.filter((s) => s.type === "request" && s.op === "list"),
    machineDeps: { db: f.db, hub, git: { publicUrl: PUBLIC_URL, secret: SECRET }, github },
  };
}

describe("prepareAgentCode caching, mission refresh throttling, and cold-sync deduplication", () => {
  test("warm chat turns skip git.sync, list, and directFetchTokens audit inserts while recomputing codeStart and credit", async () => {
    const w = await setupGitWorld({ withApp: true });
    const { f } = w;
    await setAgentRepositories(f.db, f.owner.id, f.org.id, f.agent.id, ["acme/app", "acme/web"]);
    let nowMs = 1_800_000_000_000;
    const deps = { ...w.machineDeps, now: () => new Date(nowMs) };
    const turn = (trigger: string) => ({
      orgId: f.org.id,
      agentId: f.agent.id,
      threadRootId: null,
      trigger,
      messages: [],
      session: { machineId: w.paired.machineId, cwd: "" },
    });

    // Cold turn: executes 1 git.sync RPC and reads agent_repositories only once (no duplicate call in directFetchTokens).
    const spy = spyQueries(f.db);
    const first = await prepareAgentCode(deps, turn("fix acme/web build"));
    const coldRepoQueries = spy.countMatching(/from "agent_repositories"/i);
    spy.restore();

    expect(coldRepoQueries).toBe(1);
    expect(first?.cwd).toBe("repos/acme/web");
    expect(w.syncs()).toHaveLength(1);
    const auditsAfterCold = await f.db
      .select()
      .from(schema.auditLog)
      .where(and(eq(schema.auditLog.orgId, f.org.id), eq(schema.auditLog.action, "git.fetch")));
    expect(auditsAfterCold).toHaveLength(2);

    // Warm follow-up turns within 90s: 0 extra git.sync RPCs, 0 extra audit_log inserts, fresh codeStart & credit!
    nowMs += 30_000;
    const second = await prepareAgentCode(deps, turn("check acme/app now"));
    expect(second?.cwd).toBe("repos/acme/app");
    expect(second?.start).toContain("Co-authored-by: Dev <noreply@dougbot.app>");
    expect(w.syncs()).toHaveLength(1);

    // Toggling agent co-author reflects immediately even on a cache hit.
    await setAgentCoAuthor(f.db, f.org.id, false);
    nowMs += 10_000;
    const third = await prepareAgentCode(deps, turn("check acme/web again"));
    expect(third?.cwd).toBe("repos/acme/web");
    expect(third?.start).not.toContain("Co-authored-by:");
    expect(w.syncs()).toHaveLength(1);

    const auditsAfterWarm = await f.db
      .select()
      .from(schema.auditLog)
      .where(and(eq(schema.auditLog.orgId, f.org.id), eq(schema.auditLog.action, "git.fetch")));
    expect(auditsAfterWarm).toHaveLength(2);

    // Changing granted repositories invalidates the cache immediately via repoListHash.
    await setAgentRepositories(f.db, f.owner.id, f.org.id, f.agent.id, ["acme/app"]);
    const afterGrantChange = await prepareAgentCode(deps, turn("hi"));
    expect(afterGrantChange?.cwd).toBe("repos/acme/app");
    expect(w.syncs()).toHaveLength(2);

    // Expiring past 90s TTL triggers a fresh git.sync.
    nowMs += 95_000;
    await prepareAgentCode(deps, turn("hi"));
    expect(w.syncs()).toHaveLength(3);

    // clearPrepareAgentCodeCache forces a cold sync immediately.
    clearPrepareAgentCodeCache(f.db);
    await prepareAgentCode(deps, turn("hi"));
    expect(w.syncs()).toHaveLength(4);
  });

  test("cloneOnMachine invalidates cached prepareAgentCode checkout state and WeakMap isolates distinct DBs", async () => {
    const w1 = await setupGitWorld();
    const w2 = await setupGitWorld();
    await setAgentRepositories(w1.f.db, w1.f.owner.id, w1.f.org.id, w1.f.agent.id, ["acme/app"]);
    await setAgentRepositories(w2.f.db, w2.f.owner.id, w2.f.org.id, w2.f.agent.id, ["acme/app"]);

    const turn1 = {
      orgId: w1.f.org.id,
      agentId: w1.f.agent.id,
      threadRootId: null,
      trigger: "hi",
      messages: [],
      session: { machineId: w1.paired.machineId, cwd: "" },
    };
    const turn2 = {
      orgId: w2.f.org.id,
      agentId: w2.f.agent.id,
      threadRootId: null,
      trigger: "hi",
      messages: [],
      session: { machineId: w2.paired.machineId, cwd: "" },
    };

    await prepareAgentCode(w1.machineDeps, turn1);
    await prepareAgentCode(w2.machineDeps, turn2);
    expect(w1.syncs()).toHaveLength(1);
    expect(w2.syncs()).toHaveLength(1);

    // Cloning on w1 invalidates w1's cache (next prepareAgentCode syncs again), without touching w2's cache.
    await cloneOnMachine(
      w1.machineDeps,
      {
        orgId: w1.f.org.id,
        agentId: w1.f.agent.id,
        machineId: w1.paired.machineId,
        scope: { id: w1.f.agent.id, handle: w1.f.agent.handle, name: w1.f.agent.name },
      },
      { repo: "acme/app" },
    );
    expect(w1.syncs()).toHaveLength(2);
    await prepareAgentCode(w1.machineDeps, turn1);
    expect(w1.syncs()).toHaveLength(3);
    await prepareAgentCode(w2.machineDeps, turn2);
    expect(w2.syncs()).toHaveLength(1);
  });

  test("mission turns skip git.sync([], false) while proxy credential is under 3h old and refresh past 3h", async () => {
    const w = await setupGitWorld();
    const { f } = w;
    await setAgentRepositories(f.db, f.owner.id, f.org.id, f.agent.id, ["acme/app"]);
    let nowMs = 1_800_000_000_000;
    const deps = { ...w.machineDeps, now: () => new Date(nowMs) };
    const missionTurn = {
      orgId: f.org.id,
      agentId: f.agent.id,
      threadRootId: null,
      trigger: "continue mission",
      messages: [],
      session: { machineId: w.paired.machineId, cwd: "missions/m1" },
    };

    // First mission turn: no credential written yet -> performs sync([], false).
    expect(await prepareAgentCode(deps, missionTurn)).toBeNull();
    expect(w.syncs()).toHaveLength(1);

    // Follow-up mission turns within 3h: skip sync([], false).
    nowMs += 2 * 3600_000;
    expect(await prepareAgentCode(deps, missionTurn)).toBeNull();
    expect(w.syncs()).toHaveLength(1);

    // Past 3h half-life: refreshes proxy credential via sync([], false).
    nowMs += 2 * 3600_000;
    expect(await prepareAgentCode(deps, missionTurn)).toBeNull();
    expect(w.syncs()).toHaveLength(2);
    expect(w.syncs().at(-1)?.repos).toEqual([]);
  });
});

describe("jobSkills TOAST omission and 30s per-DB cache", () => {
  test("includeBody: false omits 1 MB of TOAST skill bodies while preserving filtering, house skills, and CLI turn-context", async () => {
    const f = await openFixture({ chatTools: true });
    const body50k = "B".repeat(50 * 1024);
    for (let i = 0; i < 20; i++) {
      const [s] = await f.db
        .insert(schema.skills)
        .values({
          orgId: f.org.id,
          slug: `large-skill-${String(i).padStart(2, "0")}`,
          name: `Large Skill ${i}`,
          description: `Short description ${i}`,
          body: body50k,
          source: "custom",
        } as never)
        .returning({ id: schema.skills.id });
      await f.db
        .insert(schema.agentSkills)
        .values({ orgId: f.org.id, agentId: f.agent.id, skillId: s?.id as string, enabled: true });
    }
    // Empty custom skill should still be filtered out when includeBody is false.
    const [emptySkill] = await f.db
      .insert(schema.skills)
      .values({
        orgId: f.org.id,
        slug: "blank-skill",
        name: "Blank",
        description: "Whitespace only",
        body: "   \n\t  ",
        source: "custom",
      } as never)
      .returning({ id: schema.skills.id });
    await f.db
      .insert(schema.agentSkills)
      .values({ orgId: f.org.id, agentId: f.agent.id, skillId: emptySkill?.id as string, enabled: true });

    // Protected house skill with empty DB body must still be included when includeBody is false.
    const houseSlug = [...dougSkills().keys()][0];
    if (!houseSlug) throw new Error("expected at least one test house skill");
    const [houseRow] = await f.db
      .insert(schema.skills)
      .values({
        orgId: f.org.id,
        slug: houseSlug,
        name: houseSlug,
        description: "House skill",
        houseSkill: houseSlug,
        body: "",
        source: "manual",
      } as never)
      .returning({ id: schema.skills.id });
    await f.db
      .insert(schema.agentSkills)
      .values({ orgId: f.org.id, agentId: f.agent.id, skillId: houseRow?.id as string, enabled: true });

    const withBodies = await jobSkills(f.db, f.org.id, f.agent.id, undefined, { includeBody: true });
    const withoutBodies = await jobSkills(f.db, f.org.id, f.agent.id, undefined, { includeBody: false });

    expect(withBodies).toHaveLength(21);
    expect(withoutBodies).toHaveLength(21);
    expect(withoutBodies.map((s) => s.slug)).toEqual(withBodies.map((s) => s.slug));
    expect(withoutBodies.map((s) => s.slug)).not.toContain("blank-skill");
    expect(withoutBodies.map((s) => s.slug)).toContain(houseSlug);
    expect(withoutBodies.every((s) => s.body === "")).toBe(true);

    const bytesFull = Buffer.byteLength(JSON.stringify(withBodies), "utf8");
    const bytesLean = Buffer.byteLength(JSON.stringify(withoutBodies), "utf8");
    expect(bytesFull).toBeGreaterThan(1_000_000);
    expect(bytesLean).toBeLessThan(4_000);

    // cliSessionTurn with keepSkillsList: true (non-Claude-Code CLIs) skips TOAST body fetch.
    const sessionId = "codex-session-toast-check";
    await bindSession(
      f.db,
      { orgId: f.org.id, agentId: f.agent.id, conversation: f.general.id, brain: "codex" },
      { sessionId, machineId: crypto.randomUUID(), accountId: null },
    );
    const codexTurn = await cliSessionTurn(
      f.db,
      true,
      {
        orgId: f.org.id,
        agentId: f.agent.id,
        channelId: f.general.id,
        system: "You are Dev.",
        session: { id: sessionId, resume: false, machineId: "m1", cwd: "" },
        tools: [{ name: "load_skill" }],
      },
      { keepSkillsList: true },
    );
    const turnSkills = (codexTurn.turn as { skills?: Array<{ slug: string; body: string }> }).skills ?? [];
    expect(turnSkills.filter((s) => s.slug.startsWith("large-skill-")).every((s) => s.body === "")).toBe(true);

    // 30s per-DB WeakMap cache works when caches are enabled, without cross-contaminating includeBody modes.
    enableCaches(true);
    const spy = spyQueries(f.db);
    try {
      await jobSkills(f.db, f.org.id, f.agent.id, undefined, { includeBody: false });
      const afterFirst = spy.countMatching(/from "agent_skills"/i);
      await jobSkills(f.db, f.org.id, f.agent.id, undefined, { includeBody: false });
      expect(spy.countMatching(/from "agent_skills"/i)).toBe(afterFirst);
      // includeBody: true uses its own cache key and loads full bodies cleanly.
      const fullCached = await jobSkills(f.db, f.org.id, f.agent.id, undefined, { includeBody: true });
      expect(fullCached.find((s) => s.slug === "large-skill-00")?.body.length).toBe(50 * 1024);
      expect(spy.countMatching(/from "agent_skills"/i)).toBe(afterFirst + 1);
      // clearJobSkillsCache forces reload.
      clearJobSkillsCache(f.db);
      await jobSkills(f.db, f.org.id, f.agent.id, undefined, { includeBody: false });
      expect(spy.countMatching(/from "agent_skills"/i)).toBe(afterFirst + 2);
    } finally {
      spy.restore();
    }
  });
});

describe("resolveBrain single machine_accounts query and sessionSize short-circuit", () => {
  test("resolveBrain collapses machine_accounts queries to 1 and sessionSize skips agent_run_steps above cap", async () => {
    const f = await openFixture();
    enableAccountStandIns(true);

    const [machine] = await f.db
      .insert(schema.machines)
      .values({
        orgId: f.org.id,
        name: "Box",
        tokenHash: "hash-1",
        hostname: "box",
        os: "linux",
        arch: "x64",
        runnerVersion: "0.10.0",
        workspace: "/w",
        protocol: MACHINE_PROTOCOL_VERSION,
        pairedByUserId: f.owner.id,
        online: true,
        lastSeenAt: new Date(),
      } as never)
      .returning();
    if (!machine) throw new Error("no machine");

    const acc1Id = crypto.randomUUID();
    const acc2Id = crypto.randomUUID();
    await f.db.insert(schema.machineAccounts).values([
      {
        id: acc1Id,
        orgId: f.org.id,
        machineId: machine.id,
        kind: "claude_code",
        label: "Primary",
        status: "active",
        createdBy: f.owner.id,
        serves: "everyone",
        useOrder: 1,
        accountRole: "queue",
      } as never,
      {
        id: acc2Id,
        orgId: f.org.id,
        machineId: machine.id,
        kind: "claude_code",
        label: "Backup",
        status: "active",
        createdBy: f.owner.id,
        serves: "everyone",
        useOrder: 2,
        accountRole: "queue",
      } as never,
    ]);
    await f.db
      .update(schema.agents)
      .set({
        brain: "claude_code",
        machineId: machine.id,
        brainAccountId: acc1Id,
        brainChain: { mode: "queue", followPrimary: true },
        cliSession: false,
      })
      .where(eq(schema.agents.id, f.agent.id));
    const [agent] = await f.db.select().from(schema.agents).where(eq(schema.agents.id, f.agent.id));
    const [msg] = await f.db
      .insert(schema.messages)
      .values({
        orgId: f.org.id,
        channelId: f.general.id,
        authorType: "person",
        authorUserId: f.owner.id,
        body: "hi",
      })
      .returning();
    if (!agent || !msg) throw new Error("missing setup rows");
    const [run] = await f.db
      .insert(schema.agentRuns)
      .values({
        orgId: f.org.id,
        agentId: f.agent.id,
        channelId: f.general.id,
        threadRootId: msg.id,
        triggerMessageId: msg.id,
        trigger: "mention",
        hop: 1,
      })
      .returning();
    if (!run) throw new Error("missing run row");

    const spy = spyQueries(f.db);
    const plan = await resolveBrain(
      {
        db: f.db,
        machines: {
          status: async (id) =>
            ({
              id,
              orgId: f.org.id,
              name: "Box",
              kind: "connected",
              online: true,
              paused: null,
              standby: false,
              os: "linux",
              protocol: MACHINE_PROTOCOL_VERSION,
              mode: "single",
              pairedByUserId: f.owner.id,
              execAllowed: true,
              executors: { claude: { version: "2.0.0", loggedIn: true }, detectedAt: new Date().toISOString() },
            }) as never,
        },
      },
      agent,
      run,
      msg.id,
    );
    const machineAccountQueries = spy.countMatching(/from "machine_accounts"/i);
    spy.restore();

    expect(plan.kind).toBe("claude_code");
    expect(plan.account?.id).toBe(acc1Id);
    expect(plan.unavailable).toBeUndefined();
    expect(machineAccountQueries).toBe(1);

    // sessionSize: above cap short-circuits agent_run_steps in Postgres; below cap still reads maxContext.
    const bigSessionId = "session-above-cap";
    const smallSessionId = "session-below-cap";
    await f.db.insert(schema.brainSessions).values([
      {
        id: bigSessionId,
        orgId: f.org.id,
        agentId: f.agent.id,
        channelId: f.general.id,
        provider: "claude_code",
        machineId: machine.id,
        lastUsedTokens: CONVERSATION_SESSION_CAP + 12_000,
      } as never,
      {
        id: smallSessionId,
        orgId: f.org.id,
        agentId: f.agent.id,
        channelId: f.general.id,
        provider: "claude_code",
        machineId: machine.id,
        lastUsedTokens: 30_000,
      } as never,
    ]);
    await f.db.update(schema.agentRuns).set({ brainSessionId: smallSessionId }).where(eq(schema.agentRuns.id, run.id));
    await f.db.insert(schema.agentRunSteps).values({
      orgId: f.org.id,
      runId: run.id,
      seq: 1,
      kind: "model_call",
      data: { maxContext: 85_000 },
    } as never);

    expect(await sessionSize(f.db, f.org.id, f.agent.id, bigSessionId)).toBe(CONVERSATION_SESSION_CAP + 12_000);
    expect(await sessionSize(f.db, f.org.id, f.agent.id, smallSessionId)).toBe(85_000);

    // knownBudget >= cap skips SQL completely (0 queries).
    const knownSpy = spyQueries(f.db);
    const fast = await sessionSize(f.db, f.org.id, f.agent.id, bigSessionId, {
      cap: ROUTINE_SESSION_CAP,
      knownBudget: ROUTINE_SESSION_CAP + 5_000,
    });
    expect(fast).toBe(ROUTINE_SESSION_CAP + 5_000);
    expect(knownSpy.queries).toHaveLength(0);
    knownSpy.restore();

    // Verify EXPLAIN ANALYZE confirms the ELSE agent_run_steps SubPlan is never executed when budget >= cap.
    const explain = await f.db.execute(sql`explain (analyze, format json)
      select b.budget,
        case when coalesce(b.budget, 0) >= ${CONVERSATION_SESSION_CAP} then null::int else (
          select max((s.data->>'maxContext')::numeric)::int from ${schema.agentRunSteps} s
            where s.org_id = ${f.org.id}::uuid and s.kind = 'model_call' and s.run_id = (
              select r.id from ${schema.agentRuns} r
                where r.org_id = ${f.org.id}::uuid and r.agent_id = ${f.agent.id}::uuid and r.brain_session_id = ${bigSessionId}
                order by r.created_at desc limit 1)
        ) end as context
        from (
          select (select bs.last_used_tokens from ${schema.brainSessions} bs
            where bs.org_id = ${f.org.id}::uuid and bs.id = ${bigSessionId}) as budget
        ) b`);
    const planText = JSON.stringify(explain);
    expect(planText).toContain('"Relation Name":"agent_run_steps"');
    // The SubPlan touching agent_run_steps must have Actual Loops = 0 (short-circuited by CASE).
    const stepSubPlan = JSON.stringify(explain).match(/"Relation Name":"agent_run_steps"[^}]*"Actual Loops":(\d+)/);
    expect(stepSubPlan?.[1]).toBe("0");
  });
});

describe("createJevJudge fire-and-forget accounting", () => {
  test("judge.ask returns immediately without blocking on slow way.paid and recordExternalUsage, and flush waits cleanly", async () => {
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    let paidDone = false;
    let usageDone = false;
    const judge = createJevJudge({
      key: {
        key: async () => "k",
        report: () => {},
        usable: () => true,
        forOrg: () => ({
          usable: () => true,
          there: () => true,
          way: async () => ({
            billedTo: "wallet" as const,
            call: async <T>() =>
              ({
                model: "jev-latest",
                answers: { ok: { noul: 0.85 } },
                usage: { input_tokens: 200, output_tokens: 10 },
              }) as T,
            paid: async () => {
              await sleep(40);
              paidDone = true;
            },
          }),
        }),
      },
      gateway: {
        recordExternalUsage: async () => {
          await sleep(40);
          usageDone = true;
          return "usage-1";
        },
      },
    });

    const t0 = performance.now();
    const out = await judge.ask({
      orgId: "00000000-0000-4000-8000-000000000001",
      kind: "ttft_test",
      state: { msg: "hello" },
      questions: { ok: { type: "noul", instructions: "ok?", criteria: { true: "yes", false: "no" } } },
    });
    const elapsed = performance.now() - t0;

    expect(out.ok?.noul).toBe(0.85);
    expect(elapsed).toBeLessThan(25);
    expect(paidDone).toBe(false);
    expect(usageDone).toBe(false);

    await judge.flush();
    expect(paidDone).toBe(true);
    expect(usageDone).toBe(true);
  });

  test("errors in background paid/recordExternalUsage are swallowed safely without failing judge.ask", async () => {
    const judge = createJevJudge({
      key: {
        key: async () => "k",
        report: () => {},
        usable: () => true,
        forOrg: () => ({
          usable: () => true,
          there: () => true,
          way: async () => ({
            billedTo: "wallet" as const,
            call: async <T>() =>
              ({
                model: "jev-latest",
                answers: { ok: { noul: 0.7 } },
                usage: { input_tokens: 100, output_tokens: 4 },
              }) as T,
            paid: async () => {
              throw new Error("charge failed");
            },
          }),
        }),
      },
      gateway: {
        recordExternalUsage: async () => {
          throw new Error("usage failed");
        },
      },
    });

    const out = await judge.ask({
      orgId: "00000000-0000-4000-8000-000000000001",
      kind: "error_test",
      state: { msg: "hello" },
      questions: { ok: { type: "noul", instructions: "ok?", criteria: { true: "yes", false: "no" } } },
    });
    expect(out.ok?.noul).toBe(0.7);
    await expect(judge.flush()).resolves.toBeUndefined();
  });
});

describe("agentCoAuthorOn per-DB WeakMap cache", () => {
  test("caches repeated lookups (20 -> 1 query), invalidates on setAgentCoAuthor, and isolates DB instances", async () => {
    const f1 = await openFixture();
    const f2 = await openFixture();

    const spy = spyQueries(f1.db);
    try {
      for (let i = 0; i < 20; i++) {
        expect(await agentCoAuthorOn(f1.db, f1.org.id)).toBe(true);
      }
      expect(spy.countMatching(/from "organization_settings"/i)).toBe(1);

      // setAgentCoAuthor invalidates immediately.
      await setAgentCoAuthor(f1.db, f1.org.id, false);
      expect(await agentCoAuthorOn(f1.db, f1.org.id)).toBe(false);
      expect(await agentCoAuthorOn(f1.db, f1.org.id)).toBe(false);
      expect(spy.countMatching(/from "organization_settings"/i)).toBe(2);

      // Transaction writes invalidate outer DB cache and transaction reads bypass stale cache.
      await f1.db.transaction(async (tx) => {
        await setAgentCoAuthor(tx, f1.org.id, true);
        expect(await agentCoAuthorOn(tx, f1.org.id)).toBe(true);
      });
      expect(await agentCoAuthorOn(f1.db, f1.org.id)).toBe(true);
    } finally {
      spy.restore();
    }

    // Distinct DB instance is isolated even if same orgId were queried.
    expect(await agentCoAuthorOn(f2.db, f2.org.id)).toBe(true);
    await setAgentCoAuthor(f2.db, f2.org.id, false);
    expect(await agentCoAuthorOn(f2.db, f2.org.id)).toBe(false);
    expect(await agentCoAuthorOn(f1.db, f1.org.id)).toBe(true);
  });
});
