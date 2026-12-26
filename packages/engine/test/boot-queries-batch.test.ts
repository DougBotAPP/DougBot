import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { eq, inArray, rowsOf, schema, tracingLogger } from "@dougbot/db";
import { statementsDuring } from "@dougbot/db/testing";
import {
  addChannelMember,
  agentBrainLines,
  createAgent,
  createChannel,
  createCredential,
  createOrganization,
  enableCaches,
  enqueue,
  FOLLOW_UP_JOB,
  indexSource,
  insertMessage,
  listProposals,
  type MachineStatus,
  orgOverview,
  pendingReturns,
  rosterScopeNames,
  searchForUser,
  setAgentEditors,
  sha256,
  summarizeScopes,
} from "../src";
import { addMember, type Fixture, setup } from "./fixtures";
import { pairMachine } from "./machine-fixtures";

let f: Fixture | undefined;
afterEach(async () => {
  enableCaches(false);
  const current = f;
  f = undefined;
  await current?.close();
});

type RawQuery = (sql: string, params?: unknown[]) => Promise<unknown>;

const at = <T>(items: readonly T[], index: number): T => {
  const item = items[index];
  if (item === undefined) throw new Error(`Missing test item at index ${index}`);
  return item;
};

async function explainStatements(db: Fixture["db"], run: () => Promise<unknown>, match: (sql: string) => boolean) {
  const logged = spyOn(tracingLogger, "logQuery");
  let statement: string | undefined;
  let params: unknown[] | undefined;
  try {
    await run();
    for (const call of logged.mock.calls) {
      const [text, values] = call as readonly unknown[];
      if (typeof text === "string" && match(text) && Array.isArray(values)) {
        statement = text;
        params = values;
        break;
      }
    }
  } finally {
    logged.mockRestore();
  }
  if (!statement) throw new Error("Expected matching SQL statement was not executed");
  const client = (db as unknown as { $client: { query?: RawQuery; unsafe: RawQuery } }).$client;
  const explain = `explain (analyze, costs off) ${statement}`;
  const plan = client.query ? await client.query(explain, params) : await client.unsafe(explain, params);
  return {
    statement,
    lines: rowsOf<{ "QUERY PLAN": string }>(plan).map((r) => r["QUERY PLAN"]),
  };
}

describe("pendingReturns outbox precheck", () => {
  test("returns [] in 1 statement without scanning messages partitions when no follow-ups are pending", async () => {
    f = await setup();
    const fx = f;
    // Populate another org with a pending follow-up to verify org isolation on the precheck.
    const otherOrg = await createOrganization(fx.db, fx.owner.id, { name: "Other" });
    await enqueue(fx.db, {
      orgId: otherOrg.organization.id,
      kind: FOLLOW_UP_JOB,
      payload: { messageId: crypto.randomUUID() },
      dedupeKey: `${FOLLOW_UP_JOB}:other`,
      runAt: new Date(Date.now() + 60_000),
    });

    let result: Awaited<ReturnType<typeof pendingReturns>> = [];
    const statements = await statementsDuring(async () => {
      result = await pendingReturns(fx.db, fx.owner.id, fx.org.id);
    });
    expect(result).toEqual([]);
    expect(statements.length).toBeLessThanOrEqual(2);
    expect(statements.length).toBe(1);

    const { lines } = await explainStatements(
      fx.db,
      () => pendingReturns(fx.db, fx.owner.id, fx.org.id),
      (q) => q.includes("outbox"),
    );
    expect(lines.filter((l) => / on messages_\w+ /.test(l))).toHaveLength(0);
  });

  test("preserves exact visibility, channelId filtering, ordering, canCancel, and deleted/wake exclusions when pending rows exist", async () => {
    f = await setup();
    const fx = f;
    const member = await addMember(fx.db, fx.org.id, "member", "bia");
    await addChannelMember(fx.db, fx.owner.id, fx.org.id, fx.general.id, { userId: member.id });
    const secret = await createChannel(fx.db, fx.owner.id, fx.org.id, { name: "secret", visibility: "private" });

    const laterAt = new Date(Date.now() + 20 * 60_000).toISOString();
    const soonerAt = new Date(Date.now() + 5 * 60_000).toISOString();

    const makeLine = async (
      channelId: string,
      refs: Record<string, string>,
      opts: { deleted?: boolean; outboxStatus?: "pending" | "done" } = {},
    ) => {
      const m = await insertMessage(fx.db, {
        orgId: fx.org.id,
        channelId,
        author: { type: "agent", agentId: fx.agent.id, runId: null, hop: 1, stretchId: null },
        body: refs.about ?? "follow-up",
        meta: { notice: { kind: "follow_up", text: refs.about ?? "follow-up", refs } },
      });
      if (opts.deleted) {
        await fx.db.update(schema.messages).set({ deletedAt: new Date() }).where(eq(schema.messages.id, m.id));
      }
      await enqueue(fx.db, {
        orgId: fx.org.id,
        kind: FOLLOW_UP_JOB,
        payload: { messageId: m.id },
        dedupeKey: `${FOLLOW_UP_JOB}:${m.id}`,
        runAt: new Date(Date.now() + 60_000),
      });
      if (opts.outboxStatus === "done") {
        await fx.db
          .update(schema.outbox)
          .set({ status: "done" })
          .where(eq(schema.outbox.dedupeKey, `${FOLLOW_UP_JOB}:${m.id}`));
      }
      return m;
    };

    const pubLater = await makeLine(fx.general.id, {
      runId: crypto.randomUUID(),
      at: laterAt,
      about: "later public",
      state: "pending",
      personId: member.id,
    });
    const privSooner = await makeLine(secret.id, {
      runId: crypto.randomUUID(),
      at: soonerAt,
      about: "sooner private",
      state: "pending",
      personId: fx.owner.id,
    });
    // Excluded cases: deleted message, wake line, canceled state, done outbox job
    await makeLine(
      fx.general.id,
      { runId: crypto.randomUUID(), at: soonerAt, about: "deleted", state: "pending" },
      { deleted: true },
    );
    await makeLine(fx.general.id, {
      runId: crypto.randomUUID(),
      at: soonerAt,
      about: "wake",
      state: "pending",
      wake: "1",
    });
    await makeLine(fx.general.id, {
      runId: crypto.randomUUID(),
      at: soonerAt,
      about: "canceled",
      state: "canceled",
    });
    await makeLine(
      fx.general.id,
      { runId: crypto.randomUUID(), at: soonerAt, about: "done job", state: "pending" },
      { outboxStatus: "done" },
    );

    let ownerReturns: Awaited<ReturnType<typeof pendingReturns>> = [];
    const stmts = await statementsDuring(async () => {
      ownerReturns = await pendingReturns(fx.db, fx.owner.id, fx.org.id);
    });
    expect(stmts.length).toBe(2);
    expect(ownerReturns.map((r) => [r.messageId, r.about, r.canCancel])).toEqual([
      [privSooner.id, "sooner private", true],
      [pubLater.id, "later public", true],
    ]);

    // Channel filter narrows to general only.
    const inGeneral = await pendingReturns(fx.db, fx.owner.id, fx.org.id, { channelId: fx.general.id });
    expect(inGeneral.map((r) => r.messageId)).toEqual([pubLater.id]);

    // Member cannot see private channel return, can cancel the one they requested.
    const memberReturns = await pendingReturns(fx.db, member.id, fx.org.id);
    expect(memberReturns.map((r) => [r.messageId, r.canCancel])).toEqual([[pubLater.id, true]]);
  });
});

describe("rosterScopeNames batched agent & machine loading", () => {
  test("runs O(1) SQL statements for 1 vs 20 agents on cold cache and preserves exact computer scope rules", async () => {
    f = await setup({ machines: true });
    const fx = f;
    const { machineId: linuxBox } = await pairMachine({ db: fx.db, pubsub: fx.pubsub }, fx.owner.id, fx.org.id, {
      name: "Linux Box",
    });
    const { machineId: browserOffBox } = await pairMachine({ db: fx.db, pubsub: fx.pubsub }, fx.owner.id, fx.org.id, {
      name: "No Browser",
    });

    const created = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        createAgent(
          fx.db,
          fx.owner.id,
          fx.org.id,
          { name: `Bot ${i}`, handle: `bot-${i}`, role: "Worker" },
          { model: "claude-sonnet-5-5" },
        ),
      ),
    );
    const ids = created.map((a) => a.id);
    // Assign first 18 to linuxBox, 19th to browserOffBox, 20th to no computer.
    await fx.db
      .update(schema.agents)
      .set({ machineId: linuxBox })
      .where(inArray(schema.agents.id, ids.slice(0, 18)));
    await fx.db
      .update(schema.agents)
      .set({ machineId: browserOffBox })
      .where(eq(schema.agents.id, at(ids, 18)));

    // Another org's agent must be ignored even if its id is passed in.
    const other = await createOrganization(fx.db, fx.owner.id, { name: "Other Org" });
    const foreignAgent = await createAgent(
      fx.db,
      fx.owner.id,
      other.organization.id,
      { name: "Foreign", handle: "foreign" },
      { model: "claude-sonnet-5-5" },
    );

    const statusCalls: string[] = [];
    const hub = {
      status: async (id: string): Promise<MachineStatus | null> => {
        statusCalls.push(id);
        if (id === linuxBox) {
          return {
            id,
            orgId: fx.org.id,
            name: "Linux Box",
            online: true,
            execAllowed: true,
            os: "linux",
            protocol: 25,
            executors: { browser: { available: true, version: "1.0" }, desktopUse: { available: true } },
            paused: null,
            access: { folders: [], tools: { claude: true, codex: true, commands: true, browser: true, desktop: true } },
          };
        }
        if (id === browserOffBox) {
          return {
            id,
            orgId: fx.org.id,
            name: "No Browser",
            online: true,
            execAllowed: true,
            os: "linux",
            protocol: 25,
            executors: { browser: { available: true, version: "1.0" }, desktopUse: { available: false } },
            paused: null,
            access: {
              folders: [],
              tools: { claude: true, codex: true, commands: true, browser: false, desktop: false },
            },
          };
        }
        return null;
      },
    };

    enableCaches(false);
    const oneStmts = await statementsDuring(() => rosterScopeNames(fx.db, hub, fx.org.id, [at(ids, 0)]));
    statusCalls.length = 0;
    let twentyScopes: Awaited<ReturnType<typeof rosterScopeNames>> = [];
    const twentyStmts = await statementsDuring(async () => {
      twentyScopes = await rosterScopeNames(fx.db, hub, fx.org.id, [...ids, foreignAgent.id]);
    });

    // O(1) SQL regardless of agent count on cold cache!
    expect(twentyStmts.length).toBe(oneStmts.length);
    expect(twentyStmts.length).toBeLessThanOrEqual(4);
    // Each unique computer is read exactly once.
    expect(statusCalls.sort()).toEqual([linuxBox, browserOffBox].sort());

    const summaryOf = (agentId: string) =>
      summarizeScopes(twentyScopes.filter((r) => r.agentId === agentId).map((r) => r.scope));
    expect(summaryOf(at(ids, 0))).toContain("Code");
    expect(summaryOf(at(ids, 0))).toContain("Browser");
    expect(summaryOf(at(ids, 0))).toContain("Desktop");
    expect(summaryOf(at(ids, 18))).toContain("Code");
    expect(summaryOf(at(ids, 18))).not.toContain("Browser");
    expect(summaryOf(at(ids, 18))).not.toContain("Desktop");
    expect(summaryOf(at(ids, 19))).not.toMatch(/Code|Browser|Desktop/);
    expect(twentyScopes.filter((r) => r.agentId === foreignAgent.id)).toEqual([]);

    // Without a machine hub, computer scopes are dropped in 1 SQL statement.
    let noHubScopes: Awaited<ReturnType<typeof rosterScopeNames>> = [];
    const noHubStmts = await statementsDuring(async () => {
      noHubScopes = await rosterScopeNames(fx.db, undefined, fx.org.id, ids);
    });
    expect(noHubStmts.length).toBe(1);
    expect(summarizeScopes(noHubScopes.filter((r) => r.agentId === at(ids, 0)).map((r) => r.scope))).not.toMatch(
      /Code|Browser|Desktop/,
    );
  });
});

describe("agentBrainLines batched autoProvider resolution", () => {
  test("runs O(1) SQL statements for 1 vs 20 model/auto agents on cold cache and preserves maker parity", async () => {
    f = await setup();
    const fx = f;
    const openaiKey = await createCredential(fx.db, fx.keyWrapper, fx.owner.id, fx.org.id, {
      provider: "openai",
      label: "OpenAI",
      apiKey: "sk-openai-test-1234",
    });
    const revokedKey = await createCredential(fx.db, fx.keyWrapper, fx.owner.id, fx.org.id, {
      provider: "gemini",
      label: "Revoked Gemini",
      apiKey: "AIza-test-revoked-1234",
    });
    await fx.db
      .update(schema.providerCredentials)
      .set({ revokedAt: new Date() })
      .where(eq(schema.providerCredentials.id, revokedKey.id));
    // Default org credential is f.credential (anthropic).
    await fx.db
      .insert(schema.organizationSettings)
      .values({ orgId: fx.org.id, defaultCredentialId: fx.credential.id })
      .onConflictDoUpdate({
        target: schema.organizationSettings.orgId,
        set: { defaultCredentialId: fx.credential.id },
      });

    const agents = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        createAgent(
          fx.db,
          fx.owner.id,
          fx.org.id,
          {
            name: `Auto ${i}`,
            handle: `auto-${i}`,
            model: i === 19 ? "claude-sonnet-5-5" : "auto",
            credentialId: i % 3 === 0 ? openaiKey.id : null,
          },
          { model: "auto" },
        ),
      ),
    );
    // Point agent 1 at a revoked credential to verify fallback to org default (anthropic).
    await fx.db
      .update(schema.agents)
      .set({ credentialId: revokedKey.id })
      .where(eq(schema.agents.id, at(agents, 1).id));
    const freshAgents = await fx.db
      .select()
      .from(schema.agents)
      .where(
        inArray(
          schema.agents.id,
          agents.map((a) => a.id),
        ),
      );
    const byHandle = new Map(freshAgents.map((a) => [a.handle, a]));
    const ordered = agents.map((a) => {
      const row = byHandle.get(a.handle);
      if (!row) throw new Error(`Missing agent ${a.handle}`);
      return row;
    });

    enableCaches(false);
    const oneStmts = await statementsDuring(() => agentBrainLines(fx.db, fx.owner.id, fx.org.id, [at(ordered, 0)]));
    const twoKindStmts = await statementsDuring(() =>
      agentBrainLines(fx.db, fx.owner.id, fx.org.id, [at(ordered, 0), at(ordered, 2)]),
    );
    let allLines: Awaited<ReturnType<typeof agentBrainLines>> = new Map();
    const twentyStmts = await statementsDuring(async () => {
      allLines = await agentBrainLines(fx.db, fx.owner.id, fx.org.id, ordered);
    });

    // O(1) SQL for 2 mixed agents vs 20 mixed agents on cold cache!
    expect(twentyStmts.length).toBe(twoKindStmts.length);
    expect(twentyStmts.length).toBeLessThanOrEqual(oneStmts.length + 1);

    // Exact maker resolution parity:
    // i % 3 === 0 -> own openai key
    expect(allLines.get(at(ordered, 0).id)?.maker).toBe("openai");
    expect(allLines.get(at(ordered, 3).id)?.maker).toBe("openai");
    // i === 1 -> revoked key falls back to org default (anthropic)
    expect(allLines.get(at(ordered, 1).id)?.maker).toBe("anthropic");
    // i === 2 -> null credential uses org default (anthropic)
    expect(allLines.get(at(ordered, 2).id)?.maker).toBe("anthropic");
    // i === 19 -> fixed model has no maker override
    expect(allLines.get(at(ordered, 19).id)?.maker).toBeUndefined();
  });
});

describe("listProposals & orgOverview batching", () => {
  test("listProposals runs O(1) SQL for 1 vs 20 pending proposals across different agents with exact permissions and staleness", async () => {
    f = await setup();
    const fx = f;
    const member = await addMember(fx.db, fx.org.id, "member", "bia");
    const created = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        createAgent(
          fx.db,
          fx.owner.id,
          fx.org.id,
          { name: `PropBot ${i}`, handle: `prop-${i}`, role: `Role ${i}`, instructions: `Inst ${i}` },
          { model: "claude-sonnet-5-5" },
        ),
      ),
    );
    // Give member edit rights on agent 0 only.
    await setAgentEditors(fx.db, fx.owner.id, fx.org.id, at(created, 0).id, { userIds: [member.id], roleIds: [] });

    // Archive agent 19 so its pending proposal is detected as stale.
    await fx.db
      .update(schema.agents)
      .set({ archivedAt: new Date() })
      .where(eq(schema.agents.id, at(created, 19).id));

    const targets = ["agent_instructions", "agent_role", "agent_access", "agent_settings"] as const;
    const proposalRows = await fx.db
      .insert(schema.contextProposals)
      .values(
        created.map((a, i) => {
          const target = at(targets, i % targets.length);
          const baseText = target === "agent_role" ? a.role : a.instructions;
          return {
            orgId: fx.org.id,
            target,
            agentId: a.id,
            proposedByAgentId: a.id,
            baseHash: sha256(baseText),
            proposedText: `${baseText}\n- rule ${i}`,
            diff: `+- rule ${i}`,
            rationale: `Observed ${i}`,
            status: "pending" as const,
            ...(target === "agent_settings"
              ? {
                  requestedByUserId: fx.owner.id,
                  askedAt: new Date(),
                  settings: [{ field: "name" as const, from: a.name, to: `${a.name} Next` }],
                }
              : {}),
          };
        }),
      )
      .returning();

    // Also insert a pending proposal in another org to verify multi-org isolation.
    const other = await createOrganization(fx.db, fx.owner.id, { name: "Other Org" });
    await fx.db.insert(schema.contextProposals).values({
      orgId: other.organization.id,
      target: "org_context",
      baseHash: sha256(""),
      proposedText: "Foreign context",
      diff: "+Foreign context",
      rationale: "foreign",
      status: "pending",
    });

    enableCaches(false);
    const oneStmts = await statementsDuring(() =>
      listProposals(fx.db, fx.owner.id, fx.org.id, { status: "pending", ids: [at(proposalRows, 0).id] }),
    );
    let twentyResult: Awaited<ReturnType<typeof listProposals>> = [];
    const twentyStmts = await statementsDuring(async () => {
      twentyResult = await listProposals(fx.db, fx.owner.id, fx.org.id, { status: "pending" });
    });

    // O(1) SQL statement count regardless of 1 vs 20 proposals across 20 distinct agents!
    expect(twentyStmts.length).toBe(oneStmts.length);
    expect(twentyStmts.length).toBeLessThanOrEqual(5);
    expect(twentyResult).toHaveLength(20);
    // Agent 19 was archived -> its pending agent_settings proposal stays decidable only if agent_settings doesn't archive-stale.
    // Check an archived agent with agent_instructions becomes stale:
    await fx.db
      .update(schema.agents)
      .set({ archivedAt: new Date() })
      .where(eq(schema.agents.id, at(created, 0).id));
    const afterArchive = await listProposals(fx.db, fx.owner.id, fx.org.id, { status: "pending" });
    const archivedProposal = afterArchive.find((p) => p.agentId === at(created, 0).id);
    expect(archivedProposal?.status).toBe("stale");
    expect(archivedProposal?.canDecide).toBe(false);

    // Unarchive agent 0 and verify member can decide agent 0's instructions proposal (via editor rights), not others' settings.
    await fx.db
      .update(schema.agents)
      .set({ archivedAt: null })
      .where(eq(schema.agents.id, at(created, 0).id));
    const memberList = await listProposals(fx.db, member.id, fx.org.id, { status: "pending" });
    expect(memberList.find((p) => p.agentId === at(created, 0).id)?.canDecide).toBe(true);
    expect(memberList.find((p) => p.agentId === at(created, 3).id)?.canDecide).toBe(false);

    // orgOverview returns exact counts and reuses membership / batched listProposals.
    let overview: Awaited<ReturnType<typeof orgOverview>> | undefined;
    const overviewStmts = await statementsDuring(async () => {
      overview = await orgOverview(fx.db, fx.owner.id, fx.org.id);
    });
    expect(overview).toMatchObject({
      people: 2,
      // 1 default + 19 active (created[19] is archived)
      agents: 20,
      approvalsWaitingForMe: 0,
      proposalsWaitingForMe: 20,
    });
    expect(overviewStmts.length).toBeLessThanOrEqual(11);
  });
});

describe("search ?has=link without scanning messages partitions", () => {
  test("matches link messages identically with 0 messages partition scans in EXPLAIN", async () => {
    f = await setup();
    const fx = f;
    const member = await addMember(fx.db, fx.org.id, "member", "bia");
    await addChannelMember(fx.db, fx.owner.id, fx.org.id, fx.general.id, { userId: member.id });
    const secret = await createChannel(fx.db, fx.owner.id, fx.org.id, { name: "secret", visibility: "private" });
    const searchDeps = { db: fx.db, search: fx.search, gateway: fx.gateway };

    const addMsg = async (input: {
      channelId?: string;
      body: string;
      agent?: boolean;
      meta?: Record<string, unknown>;
    }) => {
      const [m] = await fx.db
        .insert(schema.messages)
        .values({
          orgId: fx.org.id,
          channelId: input.channelId ?? fx.general.id,
          authorType: input.agent ? "agent" : "person",
          authorUserId: input.agent ? null : fx.owner.id,
          authorAgentId: input.agent ? fx.agent.id : null,
          body: input.body,
          meta: input.meta ?? {},
        })
        .returning();
      if (!m) throw new Error("Expected inserted message");
      await indexSource(searchDeps, { orgId: fx.org.id, kind: "message", sourceId: m.id });
      return m;
    };

    await addMsg({ body: "no link here" });
    await addMsg({ body: "check https://example.test/docs for details" });
    await addMsg({ body: "legacy HTTP://INTRA.TEST/path", agent: true });
    await addMsg({
      body: "agent link with file https://example.test/report",
      agent: true,
      meta: { artifacts: [{ id: crypto.randomUUID(), version: 1, title: "report.pdf" }] },
    });
    await addMsg({ channelId: secret.id, body: "private https://secret.test/link" });

    // Non-message document with a URL must NOT be returned when messages filter is active.
    await (await fx.search.forOrg(fx.org.id)).upsert([
      {
        orgId: fx.org.id,
        kind: "wiki",
        sourceId: crypto.randomUUID(),
        channelIds: [],
        title: "Wiki",
        body: "wiki link https://wiki.test/page",
        createdAt: new Date(),
      },
    ]);

    const hits = await searchForUser(searchDeps, fx.owner.id, fx.org.id, { text: "", messages: { has: ["link"] } });
    expect(hits.map((h) => h.snippet).sort()).toEqual([
      "agent link with file https://example.test/report",
      "check https://example.test/docs for details",
      "legacy HTTP://INTRA.TEST/path",
      "private https://secret.test/link",
    ]);

    // Member cannot see private channel link.
    const memberHits = await searchForUser(searchDeps, member.id, fx.org.id, {
      text: "",
      messages: { has: ["link"] },
    });
    expect(memberHits.map((h) => h.snippet).sort()).toEqual([
      "agent link with file https://example.test/report",
      "check https://example.test/docs for details",
      "legacy HTTP://INTRA.TEST/path",
    ]);

    // Combined filter (has: ["link", "file"] and fromAgentIds) still works identically.
    const combo = await searchForUser(searchDeps, fx.owner.id, fx.org.id, {
      text: "",
      messages: { has: ["link", "file"], fromAgentIds: [fx.agent.id] },
    });
    expect(combo.map((h) => h.snippet)).toEqual(["agent link with file https://example.test/report"]);

    // EXPLAIN guard: `has: ["link"]` alone performs 0 messages_* partition scans!
    const { statement, lines } = await explainStatements(
      fx.db,
      () => searchForUser(searchDeps, fx.owner.id, fx.org.id, { text: "", messages: { has: ["link"] } }),
      (q) => q.includes("search_documents") && q.includes("https?://"),
    );
    expect(statement).not.toContain('"messages"');
    expect(lines.filter((l) => / on messages_\w+ /.test(l))).toHaveLength(0);
  });
});
