import { afterEach, describe, expect, test } from "bun:test";
import { StorageError } from "@dougbot/adapters";
import { countQueries, eq, schema } from "@dougbot/db";
import type { BlockSpec } from "@dougbot/ui/blocks/spec";
import {
  addChannelMember,
  agentAiState,
  agentAiStates,
  answerChoices,
  canSee,
  createAgent,
  createChannel,
  createConversationArtifact,
  createCredential,
  createFileArtifact,
  createIssue,
  enableCaches,
  getArtifact,
  getBlockState,
  getChoices,
  getPoll,
  listIssues,
  listMembers,
  listSessions,
  type MachineStatus,
  messageCards,
  openPersonAgentDm,
  orgAiStatus,
  PERSON_HANDLE_PATTERN,
  postPersonMessage,
  reopenSession,
  setBlockState,
  startSession,
  updateArtifact,
  votePoll,
} from "../src";
import { renameSession } from "../src/conversation-sessions";
import { addMember, addUser, type Fixture, setup } from "./fixtures";
import { pairMachine } from "./machine-fixtures";

const AGENT_DEFAULTS = { model: "claude-sonnet-5-6" };

let f: Fixture | undefined;
afterEach(async () => {
  enableCaches(false);
  const current = f;
  f = undefined;
  await current?.close();
});

const onlineMachineStatus = (id: string, orgId: string, name: string, online = true): MachineStatus => ({
  id,
  orgId,
  name,
  online,
  execAllowed: true,
  os: "darwin",
  protocol: 100,
  executors: {
    claude: { version: "2.1.300", loggedIn: true },
    codex: { version: "0.99.0", loggedIn: true },
    detectedAt: new Date().toISOString(),
  },
});

describe("orgAiStatus & agentAiStates batching", () => {
  test("exact deep-equal parity vs per-agent agentAiState across auto, fixed, computer brains, accounts, fallbacks, viewers, and O(1) SQL", async () => {
    const fix = await setup();
    f = fix;
    const teammate = await addMember(fix.db, fix.org.id, "member");

    const openaiCred = await createCredential(fix.db, fix.keyWrapper, fix.owner.id, fix.org.id, {
      provider: "openai",
      label: "OpenAI",
      apiKey: "sk-proj-test-key-12345678",
    });

    const m1 = await pairMachine(fix, fix.owner.id, fix.org.id, { name: "Mac Online" });
    const m2 = await pairMachine(fix, fix.owner.id, fix.org.id, { name: "Mac Offline" });

    const accEveryoneId = crypto.randomUUID();
    const accOwnerOnlyId = crypto.randomUUID();
    const accSignedOutId = crypto.randomUUID();
    await fix.db.insert(schema.machineAccounts).values([
      {
        id: accEveryoneId,
        orgId: fix.org.id,
        machineId: m1.machineId,
        kind: "claude_code",
        label: "Team Claude",
        serves: "everyone",
        status: "active",
        useOrder: 0,
        createdBy: fix.owner.id,
      },
      {
        id: accOwnerOnlyId,
        orgId: fix.org.id,
        machineId: m1.machineId,
        kind: "codex",
        label: "Owner Codex",
        serves: "owner",
        status: "active",
        useOrder: 0,
        createdBy: fix.owner.id,
      },
      {
        id: accSignedOutId,
        orgId: fix.org.id,
        machineId: m1.machineId,
        kind: "claude_code",
        label: "Signed Out Claude",
        serves: "everyone",
        status: "signed_out",
        useOrder: 1,
        createdBy: fix.owner.id,
      },
    ]);

    const autoDefault = await createAgent(
      fix.db,
      fix.owner.id,
      fix.org.id,
      {
        handle: "auto-default",
        name: "Auto Default",
        model: "auto",
        instructions: "help",
      },
      AGENT_DEFAULTS,
    );
    const autoOpenAi = await createAgent(
      fix.db,
      fix.owner.id,
      fix.org.id,
      {
        handle: "auto-openai",
        name: "Auto OpenAI",
        model: "auto",
        credentialId: openaiCred.id,
        instructions: "help",
      },
      AGENT_DEFAULTS,
    );
    const fixedBadCred = await createAgent(
      fix.db,
      fix.owner.id,
      fix.org.id,
      {
        handle: "fixed-mismatch",
        name: "Fixed Mismatch",
        model: "claude-sonnet-5-6",
        instructions: "help",
      },
      AGENT_DEFAULTS,
    );
    await fix.db
      .update(schema.agents)
      .set({ credentialId: openaiCred.id })
      .where(eq(schema.agents.id, fixedBadCred.id));

    const compReady = await createAgent(
      fix.db,
      fix.owner.id,
      fix.org.id,
      {
        handle: "comp-ready",
        name: "Comp Ready",
        model: "claude-sonnet-5-6",
        instructions: "help",
      },
      AGENT_DEFAULTS,
    );
    await fix.db
      .update(schema.agents)
      .set({ brain: "claude_code", machineId: m1.machineId, brainAccountId: accEveryoneId })
      .where(eq(schema.agents.id, compReady.id));

    const compCustomFallback = await createAgent(
      fix.db,
      fix.owner.id,
      fix.org.id,
      {
        handle: "comp-fallback",
        name: "Comp Fallback",
        model: "claude-sonnet-5-6",
        instructions: "help",
      },
      AGENT_DEFAULTS,
    );
    await fix.db
      .update(schema.agents)
      .set({
        brain: "claude_code",
        machineId: m1.machineId,
        brainAccountId: accSignedOutId,
        fallbackMode: "custom",
      })
      .where(eq(schema.agents.id, compCustomFallback.id));
    await fix.db.insert(schema.agentAiFallbacks).values([
      {
        orgId: fix.org.id,
        agentId: compCustomFallback.id,
        position: 0,
        kind: "claude_code",
        machineId: m1.machineId,
        machineAccountId: accEveryoneId,
      },
      {
        orgId: fix.org.id,
        agentId: compCustomFallback.id,
        position: 1,
        kind: "model",
        model: "gpt-6.2-sol",
        credentialId: openaiCred.id,
      },
    ]);

    const compOwnerOnly = await createAgent(
      fix.db,
      fix.owner.id,
      fix.org.id,
      {
        handle: "comp-owner",
        name: "Comp Owner",
        model: "gpt-6.2-sol",
        instructions: "help",
      },
      AGENT_DEFAULTS,
    );
    await fix.db
      .update(schema.agents)
      .set({
        brain: "codex",
        machineId: m1.machineId,
        brainAccountId: accOwnerOnlyId,
        ownerUserId: teammate.id,
      })
      .where(eq(schema.agents.id, compOwnerOnly.id));

    const compOffline = await createAgent(
      fix.db,
      fix.owner.id,
      fix.org.id,
      {
        handle: "comp-offline",
        name: "Comp Offline",
        model: "claude-sonnet-5-6",
        instructions: "help",
      },
      AGENT_DEFAULTS,
    );
    await fix.db
      .update(schema.agents)
      .set({ brain: "claude_code", machineId: m2.machineId })
      .where(eq(schema.agents.id, compOffline.id));

    const compNoMachine = await createAgent(
      fix.db,
      fix.owner.id,
      fix.org.id,
      {
        handle: "comp-none",
        name: "Comp None",
        model: "claude-sonnet-5-6",
        instructions: "help",
      },
      AGENT_DEFAULTS,
    );
    await fix.db.update(schema.agents).set({ brain: "claude_code" }).where(eq(schema.agents.id, compNoMachine.id));
    const archived = await createAgent(
      fix.db,
      fix.owner.id,
      fix.org.id,
      {
        handle: "archived-agent",
        name: "Archived",
        model: "auto",
        instructions: "help",
      },
      AGENT_DEFAULTS,
    );
    await fix.db.update(schema.agents).set({ archivedAt: new Date() }).where(eq(schema.agents.id, archived.id));

    const statusMap = new Map<string, MachineStatus>([
      [m1.machineId, onlineMachineStatus(m1.machineId, fix.org.id, m1.name, true)],
      [m2.machineId, onlineMachineStatus(m2.machineId, fix.org.id, m2.name, false)],
    ]);
    const deps = {
      db: fix.db,
      gateway: fix.gateway,
      machines: { status: async (id: string) => statusMap.get(id) ?? null },
    };

    const allAgents = await fix.db.select().from(schema.agents).where(eq(schema.agents.orgId, fix.org.id));
    const active = allAgents.filter((a) => !a.archivedAt);

    // 1. Parity for both owner and teammate viewers
    for (const viewer of [fix.owner.id, teammate.id]) {
      const batched = await orgAiStatus(deps, fix.org.id, viewer);
      const byId = new Map(batched.agents.map(({ agentId, background: _bg, ...state }) => [agentId, state]));
      expect(byId.has(archived.id)).toBe(false);
      expect([...byId.keys()].sort()).toEqual(active.map((a) => a.id).sort());
      for (const a of active) {
        const expected = await agentAiState(deps, a, undefined, viewer);
        expect(byId.get(a.id)).toEqual(expected);
      }
      // Spot-check key agent states
      expect(byId.get(autoDefault.id)).toEqual({ state: "ready", provider: "openai" });
      expect(byId.get(autoOpenAi.id)).toEqual({ state: "ready", provider: "openai" });
      expect(byId.get(fixedBadCred.id)).toEqual({ state: "no_ai", reason: "no_key" });
      expect(byId.get(compReady.id)).toEqual({ state: "ready" });
      expect(byId.get(compCustomFallback.id)).toEqual({ state: "ready" });
      expect(byId.get(compOwnerOnly.id)).toEqual({ state: "no_ai", reason: "no_key" });
      expect(byId.get(compOffline.id)?.state).toBe("waiting");
      expect(byId.get(compNoMachine.id)?.state).toBe("no_ai");
    }

    // 2. Parity for agentAiStates subset helper
    const subset = [autoDefault.id, compReady.id, compCustomFallback.id, compOwnerOnly.id, fixedBadCred.id];
    const statesMap = await agentAiStates(deps, fix.org.id, subset);
    for (const id of subset) {
      const a = active.find((row) => row.id === id);
      if (!a) throw new Error(`missing agent ${id}`);
      expect(statesMap.get(id)).toEqual(await agentAiState(deps, a));
    }

    // 3. Parity after revoking all API keys (exercises missing credentials + plans_not_yours viewer path)
    await fix.db.update(schema.providerCredentials).set({ revokedAt: new Date() });
    for (const viewer of [fix.owner.id, teammate.id]) {
      const batched = await orgAiStatus(deps, fix.org.id, viewer);
      const byId = new Map(batched.agents.map(({ agentId, background: _bg, ...state }) => [agentId, state]));
      for (const a of active) {
        expect(byId.get(a.id)).toEqual(await agentAiState(deps, a, undefined, viewer));
      }
    }

    // 4. Constant O(1) SQL count regardless of agent count (caches OFF)
    enableCaches(false);
    const small = await countQueries(() => orgAiStatus(deps, fix.org.id, fix.owner.id));
    for (let i = 0; i < 35; i++) {
      const a = await createAgent(
        fix.db,
        fix.owner.id,
        fix.org.id,
        {
          handle: `extra-${i}`,
          name: `Extra ${i}`,
          model: i % 2 === 0 ? "auto" : "claude-sonnet-5-6",
          instructions: "help",
        },
        AGENT_DEFAULTS,
      );
      if (i % 2 === 1) {
        await fix.db
          .update(schema.agents)
          .set({ brain: "claude_code", machineId: m1.machineId, brainAccountId: accEveryoneId })
          .where(eq(schema.agents.id, a.id));
      }
    }
    const large = await countQueries(() => orgAiStatus(deps, fix.org.id, fix.owner.id));
    expect(large.queries).toBe(small.queries);
    expect(large.queries).toBeLessThanOrEqual(12);
  });
});

describe("listIssues agent actor batching", () => {
  test("exact visibility parity across channels, restricted audiences, assignments, task conversations, and O(1) SQL", async () => {
    const fix = await setup();
    f = fix;
    const member2 = await addMember(fix.db, fix.org.id, "member");
    const agentA = await createAgent(
      fix.db,
      fix.owner.id,
      fix.org.id,
      {
        handle: "helper",
        name: "Helper",
        model: "claude-sonnet-5-6",
        instructions: "help",
      },
      AGENT_DEFAULTS,
    );
    const rightHand = await createAgent(
      fix.db,
      fix.owner.id,
      fix.org.id,
      {
        handle: "doug-rh",
        name: "Right Hand",
        model: "claude-sonnet-5-6",
        instructions: "help",
      },
      AGENT_DEFAULTS,
    );
    await fix.db.update(schema.agents).set({ builtin: "right_hand" }).where(eq(schema.agents.id, rightHand.id));

    await addChannelMember(fix.db, fix.owner.id, fix.org.id, fix.general.id, { agentId: agentA.id });
    const privIn = await createChannel(fix.db, fix.owner.id, fix.org.id, { name: "priv-in", visibility: "private" });
    await addChannelMember(fix.db, fix.owner.id, fix.org.id, privIn.id, { agentId: agentA.id });
    const privOut = await createChannel(fix.db, fix.owner.id, fix.org.id, { name: "priv-out", visibility: "private" });
    const privOther = await createChannel(fix.db, member2.id, fix.org.id, {
      name: "priv-other",
      visibility: "private",
    });
    const dmOwner = await openPersonAgentDm(fix.db, fix.org.id, fix.owner.id, agentA.id);

    const issueDeps = { db: fix.db, pubsub: fix.pubsub };
    const person = { type: "person" as const, userId: fix.owner.id };
    const person2 = { type: "person" as const, userId: member2.id };
    const assignA = [{ type: "agent" as const, id: agentA.id }];

    // Cover every reach branch
    const openTask = await createIssue(issueDeps, person, fix.org.id, { title: "Workspace open" });
    await createIssue(issueDeps, person, fix.org.id, { title: "Public general", channelId: fix.general.id });
    const privInTask = await createIssue(issueDeps, person, fix.org.id, {
      title: "Private member",
      channelId: privIn.id,
    });
    await createIssue(issueDeps, person, fix.org.id, { title: "Private non-member unassigned", channelId: privOut.id });
    await createIssue(issueDeps, person, fix.org.id, {
      title: "Private non-member assigned (owner in ch)",
      channelId: privOut.id,
      assignees: assignA,
    });
    await createIssue(issueDeps, person2, fix.org.id, {
      title: "Private other assigned (owner NOT in ch)",
      channelId: privOther.id,
      assignees: assignA,
    });
    await createIssue(issueDeps, person, fix.org.id, {
      title: "Restricted owner assigned",
      audience: { mode: "people", userIds: [fix.owner.id] },
      assignees: assignA,
    });
    await createIssue(issueDeps, person2, fix.org.id, {
      title: "Restricted member2 assigned",
      audience: { mode: "people", userIds: [member2.id] },
      assignees: assignA,
    });
    await createIssue(issueDeps, person, fix.org.id, {
      title: "Restricted owner unassigned",
      audience: { mode: "people", userIds: [fix.owner.id] },
    });

    // Give privInTask its own task conversation so we exercise both own-conversation and sibling-channel branches
    const taskConvId = crypto.randomUUID();
    await fix.db.insert(schema.channels).values({
      id: taskConvId,
      orgId: fix.org.id,
      name: `task-${privInTask.number}`,
      kind: "task",
      visibility: "private",
      createdByUserId: fix.owner.id,
    });
    await fix.db
      .update(schema.issues)
      .set({ conversationChannelId: taskConvId })
      .where(eq(schema.issues.id, privInTask.id));
    await createIssue(issueDeps, person, fix.org.id, { title: "Sibling in priv-in", channelId: privIn.id });

    const allRows = await fix.db.select().from(schema.issues).where(eq(schema.issues.orgId, fix.org.id));

    const contexts = [
      { type: "agent" as const, agentId: agentA.id, channelId: dmOwner.id },
      { type: "agent" as const, agentId: agentA.id, channelId: fix.general.id },
      { type: "agent" as const, agentId: agentA.id, channelId: privIn.id },
      { type: "agent" as const, agentId: agentA.id, channelId: taskConvId },
      { type: "agent" as const, agentId: rightHand.id, channelId: fix.general.id },
    ];

    for (const actor of contexts) {
      const actual = await listIssues(fix.db, actor, fix.org.id, { limit: 500 });
      const expectedIds = new Set<string>();
      for (const row of allRows) {
        if (await canSee(fix.db, actor, fix.org.id, row)) expectedIds.add(row.id);
      }
      expect(new Set(actual.map((i) => i.id))).toEqual(expectedIds);
    }

    // Verify limit still respected
    const limited = await listIssues(
      fix.db,
      { type: "agent", agentId: rightHand.id, channelId: fix.general.id },
      fix.org.id,
      { limit: 3 },
    );
    expect(limited).toHaveLength(3);
    expect(openTask.id).toBeTruthy();

    // Close first fixture before opening a second test DB so peak RSS stays at 1 DB
    f = undefined;
    await fix.close();

    // Verify constant O(1) SQL across 100+ issues (and <= 5 SQL for visibility filtering when 0 match)
    const hiddenOnlyOrg = await setup();
    f = hiddenOnlyOrg;
    {
      const hiddenAgent = await createAgent(
        hiddenOnlyOrg.db,
        hiddenOnlyOrg.owner.id,
        hiddenOnlyOrg.org.id,
        {
          handle: "scoped",
          name: "Scoped",
          model: "claude-sonnet-5-6",
          instructions: "help",
        },
        AGENT_DEFAULTS,
      );
      const secretCh = await createChannel(hiddenOnlyOrg.db, hiddenOnlyOrg.owner.id, hiddenOnlyOrg.org.id, {
        name: "secret-bulk",
        visibility: "private",
      });
      await hiddenOnlyOrg.db.insert(schema.issues).values(
        Array.from({ length: 120 }, (_, i) => ({
          orgId: hiddenOnlyOrg.org.id,
          number: i + 1,
          title: `Hidden ${i}`,
          description: "",
          status: "todo" as const,
          priority: "normal" as const,
          boardRank: i + 1,
          channelId: secretCh.id,
          restricted: false,
          audienceUserIds: [],
          createdByType: "person" as const,
          createdById: hiddenOnlyOrg.owner.id,
        })),
      );
      enableCaches(false);
      const actor = { type: "agent" as const, agentId: hiddenAgent.id, channelId: hiddenOnlyOrg.general.id };
      const { result: hiddenRes, queries: hiddenQueries } = await countQueries(() =>
        listIssues(hiddenOnlyOrg.db, actor, hiddenOnlyOrg.org.id, { limit: 200 }),
      );
      expect(hiddenRes).toEqual([]);
      expect(hiddenQueries).toBeLessThanOrEqual(5);

      // Add 100 visible issues in #general (where hiddenAgent is a member) and assert SQL count is identical between limit 20 and limit 200
      await addChannelMember(hiddenOnlyOrg.db, hiddenOnlyOrg.owner.id, hiddenOnlyOrg.org.id, hiddenOnlyOrg.general.id, {
        agentId: hiddenAgent.id,
      });
      await hiddenOnlyOrg.db.insert(schema.issues).values(
        Array.from({ length: 100 }, (_, i) => ({
          orgId: hiddenOnlyOrg.org.id,
          number: 200 + i,
          title: `Visible ${i}`,
          description: "",
          status: "todo" as const,
          priority: "normal" as const,
          boardRank: 200 + i,
          channelId: hiddenOnlyOrg.general.id,
          restricted: false,
          audienceUserIds: [],
          createdByType: "person" as const,
          createdById: hiddenOnlyOrg.owner.id,
        })),
      );
      // Warm default board columns once so column seeding doesn't skew count
      await listIssues(hiddenOnlyOrg.db, actor, hiddenOnlyOrg.org.id, { limit: 150 });
      const qSmall = await countQueries(() =>
        listIssues(hiddenOnlyOrg.db, actor, hiddenOnlyOrg.org.id, { limit: 140 }),
      );
      const qLarge = await countQueries(() =>
        listIssues(hiddenOnlyOrg.db, actor, hiddenOnlyOrg.org.id, { limit: 220 }),
      );
      expect(qSmall.result).toHaveLength(100);
      expect(qLarge.result).toHaveLength(100);
      expect(qLarge.queries).toBe(qSmall.queries);
      expect(qLarge.queries).toBeLessThanOrEqual(10);
    }
  });
});

describe("messageCards batching", () => {
  test("exact deep-equal parity across blocks, versioned blocks, polls, choices, files, deleted/forbidden, storage isolation, and O(1) SQL", async () => {
    const fix = await setup();
    f = fix;
    const member = await addMember(fix.db, fix.org.id, "member");
    await addChannelMember(fix.db, fix.owner.id, fix.org.id, fix.general.id, { userId: member.id });
    const privMember = await createChannel(fix.db, fix.owner.id, fix.org.id, {
      name: "priv-both",
      visibility: "private",
    });
    await addChannelMember(fix.db, fix.owner.id, fix.org.id, privMember.id, { userId: member.id });
    const privOwnerOnly = await createChannel(fix.db, fix.owner.id, fix.org.id, {
      name: "priv-owner-only",
      visibility: "private",
    });

    const spec: BlockSpec = {
      data: { custo: 40 },
      compute: { margem: "(preco - custo) / preco * 100" },
      parts: [
        { type: "slider", name: "preco", label: "Preço", min: 50, max: 200, step: 10, value: 100, format: "brl" },
        { type: "stat", label: "Margem", value: "margem", format: "pct" },
      ],
    };
    const agentIn = (channelId: string) => ({ type: "agent" as const, agentId: fix.agent.id, channelId });
    const ownerActor = { type: "person" as const, userId: fix.owner.id };
    await addChannelMember(fix.db, fix.owner.id, fix.org.id, privMember.id, { agentId: fix.agent.id });
    await addChannelMember(fix.db, fix.owner.id, fix.org.id, privOwnerOnly.id, { agentId: fix.agent.id });

    const createPollCard = async (channelId: string, question: string, options: string[], multiple = false) => {
      const a = await createConversationArtifact(fix.artifactDeps, agentIn(channelId), fix.org.id, {
        title: question,
        content: { kind: "poll", question, options, multiple },
      });
      await fix.db.insert(schema.polls).values({
        artifactId: a.id,
        orgId: fix.org.id,
        runId: crypto.randomUUID(),
        closesAt: new Date(Date.now() + 3_600_000),
      });
      return a;
    };

    // 1. Live block with state changes
    const blockWithState = await createConversationArtifact(fix.artifactDeps, agentIn(fix.general.id), fix.org.id, {
      title: "Pricing",
      content: { kind: "block", spec },
    });
    await setBlockState(fix.artifactDeps, member.id, fix.org.id, blockWithState.id, {
      version: 1,
      values: { preco: 140 },
    });

    // 2. Versioned block (v1 pinned after updating to v2)
    const blockVersioned = await createConversationArtifact(fix.artifactDeps, agentIn(fix.general.id), fix.org.id, {
      title: "Versioned",
      content: { kind: "block", html: '<ac-slider name="x" label="v1" min="0" max="10"></ac-slider>' },
    });
    await updateArtifact(fix.artifactDeps, agentIn(fix.general.id), fix.org.id, blockVersioned.id, {
      content: { kind: "block", html: '<ac-slider name="x" label="v2" min="0" max="20"></ac-slider>' },
    });

    // 3. Polls in two different channels
    const poll1 = await createPollCard(fix.general.id, "Lunch?", ["Pizza", "Sushi"], false);
    await votePoll(fix.artifactDeps, fix.owner.id, fix.org.id, poll1.id, [0]);

    const poll2 = await createPollCard(privMember.id, "Day?", ["Mon", "Tue"], true);
    await votePoll(fix.artifactDeps, member.id, fix.org.id, poll2.id, [0, 1]);

    // 4. Choices: answered with written answer + unanswered
    const choicesAnswered = await createConversationArtifact(fix.artifactDeps, agentIn(fix.general.id), fix.org.id, {
      title: "Confirm",
      content: {
        kind: "choices",
        questions: [
          { question: "Env?", options: [{ label: "Staging" }, { label: "Prod" }] },
          { question: "Note?", options: [{ label: "None" }, { label: "Urgent" }] },
        ],
      },
    });
    await answerChoices({ ...fix.artifactDeps, pubsub: fix.pubsub }, member.id, fix.org.id, choicesAnswered.id, {
      picks: [0, 2],
      others: [null, "Deploy after 18h"],
    });
    const choicesOpen = await createConversationArtifact(fix.artifactDeps, agentIn(fix.general.id), fix.org.id, {
      title: "Open choice",
      content: { kind: "choices", questions: [{ question: "Go?", options: [{ label: "Yes" }, { label: "No" }] }] },
    });

    // 5. Files: text & binary
    const textFile = await createFileArtifact(fix.artifactDeps, ownerActor, fix.org.id, {
      title: "notes.txt",
      name: "notes.txt",
      channelId: fix.general.id,
      contentType: "text/plain",
      bytes: new TextEncoder().encode("hello batched cards"),
    });
    const binFile = await createFileArtifact(fix.artifactDeps, ownerActor, fix.org.id, {
      title: "data.bin",
      name: "data.bin",
      channelId: fix.general.id,
      contentType: "application/octet-stream",
      bytes: new Uint8Array([0, 1, 2, 3]),
    });

    // 6. Deleted artifact + forbidden artifact (in privOwnerOnly, read by non-admin member)
    const deletedArt = await createFileArtifact(fix.artifactDeps, ownerActor, fix.org.id, {
      title: "gone.txt",
      name: "gone.txt",
      channelId: fix.general.id,
      contentType: "text/plain",
      bytes: new TextEncoder().encode("deleted"),
    });
    await fix.db.update(schema.artifacts).set({ deletedAt: new Date() }).where(eq(schema.artifacts.id, deletedArt.id));

    const forbiddenArt = await createConversationArtifact(fix.artifactDeps, agentIn(privOwnerOnly.id), fix.org.id, {
      title: "Secret block",
      content: { kind: "block", spec },
    });

    const refs = [
      { id: blockWithState.id, version: 1 },
      { id: blockVersioned.id, version: 1 },
      { id: poll1.id, version: 1 },
      { id: poll2.id, version: 1 },
      { id: choicesAnswered.id, version: 1 },
      { id: choicesOpen.id, version: 1 },
      { id: textFile.id, version: 1 },
      { id: binFile.id, version: 1 },
      { id: deletedArt.id, version: 1 },
      { id: forbiddenArt.id, version: 1 },
      { id: crypto.randomUUID(), version: 1 },
    ];
    const messages = [{ meta: { artifacts: refs } }];

    // Batched read as non-admin `member`
    const actual = await messageCards(fix.artifactDeps, member.id, fix.org.id, messages);

    // Reference unbatched read using getArtifact / getPoll / getChoices / getBlockState
    const expectedArtifacts = [];
    const expectedPolls = [];
    const expectedChoices = [];
    const expectedBlocks = [];
    for (const ref of refs) {
      try {
        const a = await getArtifact(
          fix.artifactDeps,
          { type: "person", userId: member.id },
          fix.org.id,
          ref.id,
          ref.version,
        );
        expectedArtifacts.push(a);
        if (a.kind === "poll") expectedPolls.push(await getPoll(fix.artifactDeps, member.id, fix.org.id, a.id));
        if (a.kind === "choices") expectedChoices.push(await getChoices(fix.artifactDeps, member.id, fix.org.id, a.id));
        if (a.kind === "block")
          expectedBlocks.push(await getBlockState(fix.artifactDeps, member.id, fix.org.id, a.id, a.shownVersion));
      } catch {
        // deleted, forbidden, missing -> skipped
      }
    }

    expect(actual.artifacts).toEqual(expectedArtifacts);
    expect(actual.polls).toEqual(expectedPolls);
    expect(actual.choices).toEqual(expectedChoices);
    expect(actual.blocks).toEqual(expectedBlocks);
    expect(actual.artifacts.map((a) => a.id)).not.toContain(deletedArt.id);
    expect(actual.artifacts.map((a) => a.id)).not.toContain(forbiddenArt.id);

    // StorageError isolation: one broken blob leaves every other card intact
    const brokenDeps = {
      ...fix.artifactDeps,
      blobs: {
        ...fix.artifactDeps.blobs,
        forConfig: async (orgId: string, id: string | null) => {
          const store = await fix.artifactDeps.blobs.forConfig(orgId, id);
          return {
            ...store,
            get: (key: string) =>
              key.includes(textFile.id) ? Promise.reject(new StorageError("network", "boom")) : store.get(key),
          };
        },
      },
    };
    const isolated = await messageCards(brokenDeps, member.id, fix.org.id, messages);
    expect(isolated.artifacts.map((a) => a.id)).toEqual(
      expectedArtifacts.filter((a) => a.id !== textFile.id).map((a) => a.id),
    );

    // Constant O(1) SQL count (caches OFF): 6 cards vs 26 cards
    const extraRefs = [...refs.slice(0, 8)];
    for (let i = 0; i < 18; i++) {
      const a =
        i % 3 === 0
          ? await createConversationArtifact(fix.artifactDeps, agentIn(fix.general.id), fix.org.id, {
              title: `Block ${i}`,
              content: { kind: "block", spec },
            })
          : i % 3 === 1
            ? await createPollCard(fix.general.id, `Q${i}?`, ["A", "B"], false)
            : await createFileArtifact(fix.artifactDeps, ownerActor, fix.org.id, {
                title: `file-${i}.txt`,
                name: `file-${i}.txt`,
                channelId: fix.general.id,
                contentType: "text/plain",
                bytes: new TextEncoder().encode(`body-${i}`),
              });
      extraRefs.push({ id: a.id, version: 1 });
    }
    enableCaches(false);
    const small = await countQueries(() =>
      messageCards(fix.artifactDeps, member.id, fix.org.id, [{ meta: { artifacts: extraRefs.slice(0, 6) } }]),
    );
    const large = await countQueries(() =>
      messageCards(fix.artifactDeps, member.id, fix.org.id, [{ meta: { artifacts: extraRefs } }]),
    );
    expect(large.queries).toBe(small.queries);
    expect(large.queries).toBeLessThanOrEqual(12);
  });
});

describe("listSessions single-query bucketed rewrite", () => {
  test("exact deep-equal parity vs single-session oracle across heldRunIds, spans, collapsible sessions, summaries, deleted/thread messages, and <= 3 SQL for 40 sessions", async () => {
    const fix = await setup();
    f = fix;
    const dm = await openPersonAgentDm(fix.db, fix.org.id, fix.owner.id, fix.agent.id);
    const say = async (body: string) => {
      const m = await postPersonMessage({ db: fix.db, pubsub: fix.pubsub }, fix.owner.id, fix.org.id, dm.id, { body });
      const [run] = await fix.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.triggerMessageId, m.id));
      if (!run) throw new Error("expected agent run");
      await Bun.sleep(15);
      return { message: m, run };
    };

    // Session 0 (id: null) with normal messages + a soft-deleted message + a thread reply (must not be counted)
    const m0 = await say("Initial question");
    await fix.db.update(schema.agentRuns).set({ status: "done" }).where(eq(schema.agentRuns.id, m0.run.id));
    await fix.db.insert(schema.messages).values([
      {
        orgId: fix.org.id,
        channelId: dm.id,
        authorType: "agent",
        authorAgentId: fix.agent.id,
        agentRunId: m0.run.id,
        body: "Initial reply",
      },
      {
        orgId: fix.org.id,
        channelId: dm.id,
        authorType: "person",
        authorUserId: fix.owner.id,
        body: "Deleted message",
        deletedAt: new Date(),
      },
      {
        orgId: fix.org.id,
        channelId: dm.id,
        authorType: "person",
        authorUserId: fix.owner.id,
        threadId: m0.message.id,
        body: "Thread reply",
      },
    ]);
    await Bun.sleep(15);

    // Session 1: starts with a run that posts a LATE reply AFTER session 2 opens (heldRunIds)
    const s1 = await startSession(fix.db, fix.owner.id, fix.org.id, dm.id);
    if (!s1?.id) throw new Error("expected s1");
    await Bun.sleep(15);
    const m1 = await say("Session one prompt");
    // Leave m1.run running when session 2 starts so s1 holds m1.run.id
    const s2 = await startSession(fix.db, fix.owner.id, fix.org.id, dm.id);
    if (!s2?.id) throw new Error("expected s2");
    await Bun.sleep(15);
    // Late agent reply belonging to m1.run posted during s2's time window -> must count in s1, NOT s2!
    await fix.db.insert(schema.messages).values({
      orgId: fix.org.id,
      channelId: dm.id,
      authorType: "agent",
      authorAgentId: fix.agent.id,
      agentRunId: m1.run.id,
      body: "Late reply for s1",
    });
    await fix.db.update(schema.agentRuns).set({ status: "done" }).where(eq(schema.agentRuns.id, m1.run.id));
    await Bun.sleep(15);

    // Reopen s1 -> creates s3 with spans carrying s1's range and continuesId pointing to s1
    // Note: s2 is an empty plain startSession (not a reopening), then s3Empty is an empty reopening that WILL collapse!
    const s3Empty = await reopenSession(fix.db, fix.owner.id, fix.org.id, dm.id, s1.id);
    if (!s3Empty?.id) throw new Error("expected s3Empty");
    await Bun.sleep(15);
    const s3 = await reopenSession(fix.db, fix.owner.id, fix.org.id, dm.id, s1.id);
    if (!s3?.id) throw new Error("expected s3");
    await renameSession(fix.db, fix.owner.id, fix.org.id, dm.id, s3.id, "Carried Branch");
    await Bun.sleep(15);
    const m3 = await say("Continuing branch");
    await fix.db.update(schema.agentRuns).set({ status: "done" }).where(eq(schema.agentRuns.id, m3.run.id));

    // Empty reopening WITH a done summary -> must NOT collapse!
    const s4 = await reopenSession(fix.db, fix.owner.id, fix.org.id, dm.id, s1.id);
    if (!s4?.id) throw new Error("expected s4");
    await Bun.sleep(15);
    const s5 = await startSession(fix.db, fix.owner.id, fix.org.id, dm.id);
    if (!s5?.id) throw new Error("expected s5");
    await fix.db
      .update(schema.sessionSummaries)
      .set({ status: "done", title: "S4 Summary", summary: "Summary of s4" })
      .where(eq(schema.sessionSummaries.closedBy, s5.id));
    await Bun.sleep(15);
    const m5 = await say("Latest active session");
    await fix.db.update(schema.agentRuns).set({ status: "done" }).where(eq(schema.agentRuns.id, m5.run.id));

    // Compare full batched listSessions against calling { only: { id } } (unbatched reference) for every listed session
    const all = await listSessions(fix.db, fix.owner.id, fix.org.id, dm.id);
    expect(all.some((s) => s.id === s3Empty.id)).toBe(false); // empty reopening collapsed
    expect(all.some((s) => s.id === s2.id)).toBe(true); // plain startSession kept
    expect(all.some((s) => s.id === s4.id)).toBe(true); // empty reopening WITH done summary kept
    const s3View = all.find((s) => s.id === s3.id);
    expect(s3View?.name).toBe("Carried Branch");
    expect(s3View?.messages).toBeGreaterThan(s3View?.ownMessages ?? 0); // includes carried s1 messages
    expect(all.find((s) => s.id === s1.id)?.ownMessages).toBe(2); // prompt + late heldRunId reply!

    for (const item of all) {
      const [single] = await listSessions(fix.db, fix.owner.id, fix.org.id, dm.id, { only: { id: item.id } });
      expect(single).toBeDefined();
      expect(item).toEqual(single as (typeof all)[number]);
    }

    // Constant SQL <= 3 for 40 sessions and 200 messages
    const bulkAgent = await createAgent(
      fix.db,
      fix.owner.id,
      fix.org.id,
      {
        handle: "sess-bulk",
        name: "Sess Bulk",
        model: "claude-sonnet-5-6",
        instructions: "help",
      },
      AGENT_DEFAULTS,
    );
    const dmAgent2 = await openPersonAgentDm(fix.db, fix.org.id, fix.owner.id, bulkAgent.id);
    const baseMs = Date.now() - 600_000;
    const sessRows = Array.from({ length: 40 }, (_, i) => ({
      id: crypto.randomUUID(),
      orgId: fix.org.id,
      channelId: dmAgent2.id,
      startedAt: new Date(baseMs + i * 10_000),
      startedBy: fix.owner.id,
      spans: [],
      heldRunIds: [],
    }));
    await fix.db.insert(schema.conversationSessions).values(sessRows);
    await fix.db.insert(schema.messages).values(
      Array.from({ length: 200 }, (_, i) => ({
        orgId: fix.org.id,
        channelId: dmAgent2.id,
        authorType: (i % 2 === 0 ? "person" : "agent") as "person" | "agent",
        authorUserId: i % 2 === 0 ? fix.owner.id : null,
        authorAgentId: i % 2 === 1 ? fix.agent.id : null,
        body: `Message ${i}`,
        createdAt: new Date(baseMs + Math.floor(i / 5) * 10_000 + (i % 5) * 1_000 + 500),
      })),
    );
    enableCaches(false);
    const { result: bulkSessions, queries } = await countQueries(() =>
      listSessions(fix.db, fix.owner.id, fix.org.id, dmAgent2.id),
    );
    expect(bulkSessions).toHaveLength(40);
    expect(queries).toBeLessThanOrEqual(3);
  });
});

describe("listMembers batched null-handle backfill", () => {
  test("assigns unique valid handles to 60+ null-handle members in <= 5 SQL, avoids member/agent/previousHandle collisions, and is idempotent", async () => {
    const fix = await setup();
    f = fix;
    // Existing member with handle "alice"
    const alice = await addMember(fix.db, fix.org.id, "member");
    await fix.db
      .update(schema.organizationMembers)
      .set({ handle: "alice" })
      .where(eq(schema.organizationMembers.userId, alice.id));

    // Existing agent with handle "bob" and previousHandles ["carol"]
    const bobAgent = await createAgent(
      fix.db,
      fix.owner.id,
      fix.org.id,
      {
        handle: "bob",
        name: "Bob",
        model: "claude-sonnet-5-6",
        instructions: "help",
      },
      AGENT_DEFAULTS,
    );
    await fix.db
      .update(schema.agents)
      .set({ previousHandles: ["carol"] })
      .where(eq(schema.agents.id, bobAgent.id));

    // Insert 60 users with null handles, including colliding names, accents, and symbol-only names
    const names = [
      "Alice",
      "Alice",
      "Bob",
      "Carol",
      "José Silva",
      "!!!",
      ...Array.from({ length: 54 }, (_, i) => (i % 5 === 0 ? "Alice" : `Member ${i}`)),
    ];
    const createdUsers: { id: string }[] = [];
    for (let i = 0; i < names.length; i++) {
      const u = await addUser(fix.db, `null-handle-${i}`);
      await fix.db.update(schema.users).set({ name: names[i] }).where(eq(schema.users.id, u.id));
      createdUsers.push(u);
    }
    await fix.db.insert(schema.organizationMembers).values(
      createdUsers.map((u) => ({
        orgId: fix.org.id,
        userId: u.id,
        role: "member" as const,
        handle: null,
      })),
    );

    enableCaches(false);
    const { result: first, queries: firstQueries } = await countQueries(() => listMembers(fix.db, fix.org.id));
    expect(firstQueries).toBeLessThanOrEqual(5);
    expect(first.length).toBeGreaterThanOrEqual(62);

    const assignedForNew = first.filter((m) => createdUsers.some((u) => u.id === m.userId));
    expect(assignedForNew).toHaveLength(60);

    const allHandles = new Set<string>();
    for (const m of first) {
      expect(m.handle).toBeTruthy();
      expect(PERSON_HANDLE_PATTERN.test(m.handle)).toBe(true);
      expect(allHandles.has(m.handle)).toBe(false);
      allHandles.add(m.handle);
    }
    // None of the newly backfilled members may steal "alice", agent "bob", or previousHandle "carol"
    for (const m of assignedForNew) {
      expect(m.handle).not.toBe("alice");
      expect(m.handle).not.toBe("bob");
      expect(m.handle).not.toBe("carol");
    }

    // Second call is completely idempotent and runs 1 SQL (no more null handles!)
    const { result: second, queries: secondQueries } = await countQueries(() => listMembers(fix.db, fix.org.id));
    expect(secondQueries).toBe(1);
    expect(second.map((m) => [m.userId, m.handle])).toEqual(first.map((m) => [m.userId, m.handle]));
  });
});
