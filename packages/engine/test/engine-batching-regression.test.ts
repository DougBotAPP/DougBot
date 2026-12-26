import { afterEach, describe, expect, test } from "bun:test";
import { channelTopic, createMemoryPubSub, type RealtimeEvent, userTopic } from "@dougbot/adapters";
import { and, countQueries, eq, inArray, schema } from "@dougbot/db";
import {
  addRunStep,
  cancelOrgTasks,
  createAgent,
  createBrowserLive,
  createChannel,
  createLiveFile,
  createRole,
  createSetupToolSource,
  createToolGateway,
  enableOperatorEvents,
  expireBrowserHandoffs,
  fileCommentOf,
  handoffInfo,
  insertMessage,
  openFileConversation,
  openPersonAgentDm,
  postPersonMessage,
  pruneJoinRequests,
  reconcileMachineTasks,
  settleRunComments,
  type ToolContext,
} from "../src";
import { handoffInfos } from "../src/browser/handoff";
import { addMember, addUser, type Fixture, setup } from "./fixtures";
import { pairMachine } from "./machine-fixtures";

let f: Fixture;
afterEach(async () => {
  enableOperatorEvents(false);
  const current = f as Fixture | undefined;
  f = undefined as unknown as Fixture;
  await current?.close();
});

function must<T>(value: T | null | undefined, label = "value"): T {
  if (value === null || value === undefined) throw new Error(`Missing ${label}`);
  return value;
}

async function makeRunContext(fx: Fixture, agentId: string, userId: string, body = "do it"): Promise<ToolContext> {
  const trigger = await insertMessage(fx.db, {
    orgId: fx.org.id,
    channelId: fx.general.id,
    author: { type: "person", userId },
    body,
  });
  const [run] = await fx.db
    .insert(schema.agentRuns)
    .values({
      orgId: fx.org.id,
      agentId,
      channelId: fx.general.id,
      threadRootId: trigger.id,
      triggerMessageId: trigger.id,
      trigger: "mention",
      hop: 1,
      status: "running",
    })
    .returning();
  if (!run) throw new Error("no run");
  return {
    db: fx.db,
    orgId: fx.org.id,
    agentId,
    runId: run.id,
    channelId: fx.general.id,
    threadRootId: trigger.id,
    triggerMessageId: trigger.id,
  };
}

describe("engine batching and N+1 regressions", () => {
  test("setup-tools: propose_member_changes preloads members and custom roles once", async () => {
    f = await setup();
    await f.db.update(schema.agents).set({ builtin: "right_hand" }).where(eq(schema.agents.id, f.agent.id));
    const members: { id: string; name: string }[] = [];
    for (let i = 0; i < 30; i++) members.push(await addMember(f.db, f.org.id, "member", `TeamMember${i}`));
    const blocked = await addMember(f.db, f.org.id, "member", "BlockedPerson");
    await f.db.update(schema.users).set({ blockedAt: new Date() }).where(eq(schema.users.id, blocked.id));

    const r1 = await createRole(f.db, f.owner.id, f.org.id, { name: "Editor", permissions: ["read"] });
    const r2 = await createRole(f.db, f.owner.id, f.org.id, { name: "Reviewer", permissions: ["read"] });
    const gw = createToolGateway({ sources: [createSetupToolSource({ pubsub: f.pubsub })] });

    // Compare N=1 vs N=13 changes: preloading members once makes query count O(1) (identical for 1 vs 13 changes).
    const firstMember = must(members[0], "first member");
    const ctxSingle = await makeRunContext(f, f.agent.id, f.owner.id, "change one owner");
    const { result: resSingle, queries: qSingle } = await countQueries(() =>
      gw.invoke(ctxSingle, {
        toolUseId: "tu_owner_1",
        name: "propose_member_changes",
        input: { changes: [{ person: firstMember.name, owner: true }], why: "reorg" },
      }),
    );
    expect(resSingle.type).toBe("result");
    if (resSingle.type !== "result") throw new Error("unexpected");
    expect(resSingle.output.isError).toBeUndefined();

    const ctx1 = await makeRunContext(f, f.agent.id, f.owner.id, "change owners");
    const ownerChanges = [
      ...members.slice(0, 12).map((m) => ({ person: m.name, owner: true })),
      { person: blocked.name, remove: true },
    ];
    const { result: res1, queries: qOwner } = await countQueries(() =>
      gw.invoke(ctx1, {
        toolUseId: "tu_owner",
        name: "propose_member_changes",
        input: { changes: ownerChanges, why: "reorg" },
      }),
    );
    expect(res1.type).toBe("result");
    if (res1.type !== "result") throw new Error("unexpected");
    expect(res1.output.isError).toBeUndefined();
    expect(qOwner).toBe(qSingle);

    const cardMsgId = (res1.output.data as { actionCard?: { messageId: string } } | undefined)?.actionCard?.messageId;
    const [cardMsg] = await f.db
      .select()
      .from(schema.messages)
      .where(eq(schema.messages.id, cardMsgId ?? ""));
    const cardRows = ((cardMsg?.meta as { actionCard?: { params?: { rows?: unknown[] } } })?.actionCard?.params?.rows ??
      []) as { userId: string; role?: string; remove?: boolean }[];
    expect(cardRows).toHaveLength(13);
    expect(cardRows.find((r) => r.userId === blocked.id)).toMatchObject({ remove: true });

    // Unknown role fails on the last item after preloading members + custom roles once: O(1) vs N=1 error path.
    const ctxErr1 = await makeRunContext(f, f.agent.id, f.owner.id, "bad role 1");
    const { queries: qErr1 } = await countQueries(() =>
      gw.invoke(ctxErr1, {
        toolUseId: "tu_err_1",
        name: "propose_member_changes",
        input: {
          changes: [{ person: firstMember.name, add_roles: [r1.name], remove_roles: ["MissingRole"] }],
          why: "roles",
        },
      }),
    );
    const ctx2 = await makeRunContext(f, f.agent.id, f.owner.id, "bad role");
    const roleChanges = members.slice(0, 12).map((m, i) => ({
      person: m.name,
      add_roles: [r1.name],
      remove_roles: [i === 11 ? "MissingRole" : r2.name],
    }));
    const { result: res2, queries: qErr } = await countQueries(() =>
      gw.invoke(ctx2, {
        toolUseId: "tu_err",
        name: "propose_member_changes",
        input: { changes: roleChanges, why: "roles" },
      }),
    );
    expect(res2.type).toBe("result");
    if (res2.type !== "result") throw new Error("unexpected");
    expect(res2.output.isError).toBe(true);
    expect(res2.output.content).toContain("No role MissingRole");
    expect(qErr).toBe(qErr1);
  });

  test("setup-tools: wantedLines per-call cache avoids N+1 and never leaks across calls", async () => {
    f = await setup();
    const members: { id: string; name: string }[] = [];
    for (let i = 0; i < 8; i++) members.push(await addMember(f.db, f.org.id, "member", `OwnerUser${i}`));
    const teamAgents: { id: string; handle: string }[] = [];
    for (let i = 0; i < 8; i++) {
      teamAgents.push(
        await createAgent(
          f.db,
          f.owner.id,
          f.org.id,
          {
            name: `TeamAgent ${i}`,
            handle: `tagent${i}`,
            model: "claude-sonnet-5-5",
          },
          { model: "claude-sonnet-5-5" },
        ),
      );
    }
    const chNames: string[] = [];
    for (let i = 0; i < 8; i++) {
      chNames.push((await createChannel(f.db, f.owner.id, f.org.id, { name: `room-${i}` })).name);
    }
    for (let i = 0; i < 8; i++) {
      await f.db.insert(schema.skills).values({
        orgId: f.org.id,
        slug: `sk-${i}`,
        name: `sk-${i}`,
        description: `Skill ${i}`,
        body: `Body ${i}`,
        source: "manual",
      });
      await f.db.insert(schema.agentGroups).values({
        orgId: f.org.id,
        name: `Dept-${i}`,
        position: i,
      });
    }
    const paired = await pairMachine({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, { name: "Box" });
    await f.db.insert(schema.machineAccounts).values({
      id: crypto.randomUUID(),
      orgId: f.org.id,
      machineId: paired.machineId,
      kind: "claude_code",
      label: "Shared Claude",
      status: "active",
      shared: true,
      createdBy: f.owner.id,
    });

    const gw = createToolGateway({ sources: [createSetupToolSource({ pubsub: f.pubsub })] });
    const requester = must(members[7], "requester");
    const firstAgent = must(teamAgents[0], "first agent");
    const firstOwner = must(members[0], "first owner");
    const firstChannel = must(chNames[0], "first channel");
    // Compare N=1 vs N=8 agents in wantedLines resolution: O(1) queries (identical count regardless of batch size).
    const ctxOne = await makeRunContext(f, f.agent.id, requester.id, "update one");
    const { queries: qOne } = await countQueries(() =>
      gw.invoke(ctxOne, {
        toolUseId: "tu_settings_one",
        name: "propose_settings_change",
        input: {
          changes: [
            {
              agent: `@${firstAgent.handle}`,
              owner: firstOwner.name,
              ai_account: "Shared Claude",
              join: [firstChannel],
              add_skills: ["sk-0"],
              group: "dept-0",
              reports_to: "@ghost",
            },
          ],
          reason: "reorg",
        },
      }),
    );
    const ctx1 = await makeRunContext(f, f.agent.id, requester.id, "update team");
    const changes = teamAgents.map((a, i) => ({
      agent: `@${a.handle}`,
      owner: must(members[i], "member").name,
      ai_account: "Shared Claude",
      join: [must(chNames[i], "channel")],
      add_skills: [`sk-${i}`],
      group: `dept-${i}`,
      reports_to: i === 7 ? "@ghost" : `@${must(teamAgents[(i + 1) % 8], "supervisor").handle}`,
    }));
    const { result: r1, queries: q1 } = await countQueries(() =>
      gw.invoke(ctx1, {
        toolUseId: "tu_settings_1",
        name: "propose_settings_change",
        input: { changes, reason: "reorg" },
      }),
    );
    expect(r1.type).toBe("result");
    if (r1.type !== "result") throw new Error("unexpected");
    expect(r1.output.isError).toBe(true);
    expect(r1.output.content).toContain("No agent @ghost here");
    expect(q1).toBe(qOne);

    // Per-call cache isolation: adding a brand-new skill after call #1 is immediately visible in call #2.
    await f.db.insert(schema.skills).values({
      orgId: f.org.id,
      slug: "brand-new-skill",
      name: "brand-new-skill",
      description: "Fresh",
      body: "Fresh body",
      source: "manual",
    });
    const ctx2 = await makeRunContext(f, f.agent.id, requester.id, "use new skill");
    const r2 = await gw.invoke(ctx2, {
      toolUseId: "tu_settings_2",
      name: "propose_settings_change",
      input: {
        changes: [{ agent: `@${firstAgent.handle}`, add_skills: ["brand-new-skill"], group: "dept-0" }],
        reason: "new skill",
      },
    });
    expect(r2.type).toBe("result");
    if (r2.type !== "result") throw new Error("unexpected");
    expect(r2.output.isError).toBeUndefined();
  });

  test("browser/live connected + handoffInfos match handoffInfo and batch queries", async () => {
    f = await setup({ machines: true });
    const paired = await pairMachine({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, { name: "VPS" });
    const dm = await openPersonAgentDm(f.db, f.org.id, f.owner.id, f.agent.id);
    const threadRoot = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "person", userId: f.owner.id },
      body: "root",
    });

    const rows: (typeof schema.browserHandoffs.$inferSelect)[] = [];
    // 1) Ask in channel with controller, 2) Ask in DM, 3) Ask in thread, 4) Ask with missing message,
    // 5) Takeover without runId, 6) Desktop screen (skipped by connected), plus 6 more channel asks.
    for (let i = 0; i < 10; i++) {
      const ag = await createAgent(
        f.db,
        f.owner.id,
        f.org.id,
        {
          name: `Bot ${i}`,
          handle: `hbot${i}`,
          model: "claude-sonnet-5-5",
        },
        { model: "claude-sonnet-5-5" },
      );
      const ctrl = i % 2 === 0 ? await addMember(f.db, f.org.id, "admin", `Ctrl${i}`) : null;
      if (i === 3) {
        // Missing card message -> falls back to agentBrowserLink
        const [h] = await f.db
          .insert(schema.browserHandoffs)
          .values({
            orgId: f.org.id,
            agentId: ag.id,
            machineId: paired.machineId,
            screen: "browser",
            kind: "ask",
            status: "pending",
            instructions: "Missing card",
            expiresAt: new Date(Date.now() + 3600_000),
          })
          .returning();
        if (h) rows.push(h);
        continue;
      }
      if (i === 4) {
        const [h] = await f.db
          .insert(schema.browserHandoffs)
          .values({
            orgId: f.org.id,
            agentId: ag.id,
            machineId: paired.machineId,
            screen: "browser",
            kind: "takeover",
            status: "active",
            controllerUserId: ctrl?.id ?? null,
            instructions: "",
            expiresAt: new Date(Date.now() + 3600_000),
          })
          .returning();
        if (h) rows.push(h);
        continue;
      }
      const channelId = i === 1 ? dm.id : f.general.id;
      const threadId = i === 2 ? threadRoot.id : null;
      const card = await insertMessage(f.db, {
        orgId: f.org.id,
        channelId,
        threadId,
        author: { type: "agent", agentId: ag.id, runId: null, hop: 0, stretchId: null },
        body: `Help ${i}`,
        meta: {},
      });
      const [h] = await f.db
        .insert(schema.browserHandoffs)
        .values({
          id: card.id,
          orgId: f.org.id,
          agentId: ag.id,
          machineId: paired.machineId,
          screen: i === 5 ? "desktop" : "browser",
          kind: "ask",
          status: ctrl ? "active" : "pending",
          controllerUserId: ctrl?.id ?? null,
          instructions: `Step ${i}`,
          expiresAt: new Date(Date.now() + 3600_000),
        })
        .returning();
      if (h) rows.push(h);
    }

    // Empty input short-circuits with 0 queries
    const empty = await countQueries(() => handoffInfos(f.db, []));
    expect(empty.queries).toBe(0);
    expect(empty.result.size).toBe(0);

    // Batched handoffInfos matches single-row handoffInfo identically across all kinds/places
    const batched = await countQueries(() => handoffInfos(f.db, rows));
    expect(batched.queries).toBe(2);
    for (const row of rows) {
      expect(batched.result.get(row.id)).toEqual(await handoffInfo(f.db, row));
    }

    // connected() resyncs all 9 browser handoffs (skipping 1 desktop handoff) in 3 queries total
    const sent: { agentId: string; info: unknown }[] = [];
    let doneResolve!: () => void;
    const done = new Promise<void>((r) => {
      doneResolve = r;
    });
    const fakeHub = {
      isLocal: () => true,
      call: async () => ({}),
      sendBrowserHandoff: (_machineId: string, agentId: string, info: unknown) => {
        sent.push({ agentId, info });
        if (sent.length === 9) doneResolve();
      },
    } as never;
    const live = createBrowserLive({ db: f.db, pubsub: f.pubsub, hub: fakeHub });
    const resync = await countQueries(async () => {
      live.hubHooks.connected(paired.machineId);
      await done;
    });
    expect(sent).toHaveLength(9);
    expect(resync.queries).toBe(3);
  });

  test("browser/handoff: expireBrowserHandoffs batches card sync and notification resolution", async () => {
    f = await setup({ machines: true });
    const paired = await pairMachine({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, { name: "VPS" });
    await f.db.update(schema.agents).set({ builtin: "right_hand" }).where(eq(schema.agents.id, f.agent.id));
    const otherUser = await addMember(f.db, f.org.id, "admin", "AdminTwo");

    const now = new Date();
    const past = new Date(now.getTime() - 60_000);
    const future = new Date(now.getTime() + 3600_000);
    const expiredCardIds: string[] = [];

    // Right-hand shared seat expired ask (verifies batched agents.builtin sets seat: "shared")
    const rhCard = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "agent", agentId: f.agent.id, runId: null, hop: 0, stretchId: null },
      body: "RH help",
      meta: {},
    });
    await f.db.insert(schema.browserHandoffs).values({
      id: rhCard.id,
      orgId: f.org.id,
      agentId: f.agent.id,
      machineId: paired.machineId,
      screen: "browser",
      kind: "ask",
      status: "pending",
      seatUserId: null,
      instructions: "Shared seat login",
      expiresAt: past,
    });
    await f.db.insert(schema.notifications).values({
      orgId: f.org.id,
      userId: f.owner.id,
      kind: "browser_handoff",
      waiting: true,
      groupKey: `browser_handoff:${rhCard.id}`,
      source: { handoffId: rhCard.id },
      latest: { text: "Shared seat login" },
    });
    expiredCardIds.push(rhCard.id);

    // 14 regular agents' expired asks + 1 future ask (must stay pending)
    let futureCardId = "";
    for (let i = 0; i < 15; i++) {
      const ag = await createAgent(
        f.db,
        f.owner.id,
        f.org.id,
        {
          name: `ExpAgent ${i}`,
          handle: `expag${i}`,
          model: "claude-sonnet-5-5",
        },
        { model: "claude-sonnet-5-5" },
      );
      const card = await insertMessage(f.db, {
        orgId: f.org.id,
        channelId: f.general.id,
        author: { type: "agent", agentId: ag.id, runId: null, hop: 0, stretchId: null },
        body: `Help ${i}`,
        meta: {},
      });
      const isExpired = i < 14;
      await f.db.insert(schema.browserHandoffs).values({
        id: card.id,
        orgId: f.org.id,
        agentId: ag.id,
        machineId: paired.machineId,
        screen: "browser",
        kind: "ask",
        status: "pending",
        instructions: `Step ${i}`,
        expiresAt: isExpired ? past : future,
      });
      await f.db.insert(schema.notifications).values({
        orgId: f.org.id,
        userId: i % 2 === 0 ? f.owner.id : otherUser.id,
        kind: "browser_handoff",
        waiting: true,
        groupKey: `browser_handoff:${card.id}`,
        source: { handoffId: card.id },
        latest: { text: `Step ${i}` },
      });
      if (isExpired) expiredCardIds.push(card.id);
      else futureCardId = card.id;
    }

    const channelEvents: RealtimeEvent[] = [];
    const ownerEvents: RealtimeEvent[] = [];
    f.pubsub.subscribe(channelTopic(f.general.id), (e) => channelEvents.push(e));
    f.pubsub.subscribe(userTopic(f.org.id, f.owner.id), (e) => ownerEvents.push(e));

    const { result: expiredCount, queries } = await countQueries(() =>
      expireBrowserHandoffs({ db: f.db, pubsub: f.pubsub }, now),
    );
    expect(expiredCount).toBe(15);
    // Previously ~92+ queries for 15 expired handoffs; now constant (~7 queries).
    expect(queries).toBeLessThanOrEqual(10);

    // Every expired card has meta.browserHandoff synced, right-hand shared seat carries seat: "shared"
    const updatedMsgs = await f.db
      .select({ id: schema.messages.id, meta: schema.messages.meta })
      .from(schema.messages)
      .where(inArray(schema.messages.id, [...expiredCardIds, futureCardId]));
    const byId = new Map(updatedMsgs.map((m) => [m.id, m.meta as { browserHandoff?: Record<string, unknown> }]));
    expect(byId.get(rhCard.id)?.browserHandoff).toMatchObject({ status: "expired", seat: "shared" });
    for (const id of expiredCardIds.slice(1)) {
      expect(byId.get(id)?.browserHandoff).toMatchObject({ status: "expired" });
      expect(byId.get(id)?.browserHandoff?.seat).toBeUndefined();
    }
    expect(byId.get(futureCardId)?.browserHandoff).toBeUndefined();

    // Notifications for expired handoffs resolved; future handoff notification stays open
    const notifs = await f.db.select().from(schema.notifications);
    expect(notifs.filter((n) => n.groupKey === `browser_handoff:${futureCardId}`)[0]?.doneAt).toBeNull();
    expect(notifs.filter((n) => n.groupKey !== `browser_handoff:${futureCardId}`).every((n) => n.doneAt !== null)).toBe(
      true,
    );
    expect(channelEvents.filter((e) => e.type === "browser.handoff.updated")).toHaveLength(15);
    expect(ownerEvents.some((e) => e.type === "notification.removed")).toBe(true);
    expect(ownerEvents.some((e) => e.type === "notification.counts")).toBe(true);
  });

  test("machine-tasks: reconcileMachineTasks and cancelOrgTasks execute batched SQL", async () => {
    f = await setup({ machines: true });
    enableOperatorEvents(true);
    const paired = await pairMachine({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, { name: "VPS" });
    const taskEvents: RealtimeEvent[] = [];
    f.pubsub.subscribe(channelTopic(f.general.id), (e) => taskEvents.push(e));

    const existingStart = new Date("2026-01-01T00:00:00.000Z");
    const reportedStart = new Date("2026-01-02T00:00:00.000Z");
    const taskIds: string[] = [];
    for (let i = 0; i < 15; i++) {
      const [row] = await f.db
        .insert(schema.machineTasks)
        .values({
          orgId: f.org.id,
          agentId: f.agent.id,
          machineId: paired.machineId,
          channelId: f.general.id,
          title: `Task ${i}`,
          executor: "shell",
          command: "sleep 30",
          status: i < 12 ? "interrupted" : "queued",
          // Mix: first 6 already have startedAt (must be preserved); rest are null (backfilled from runner)
          startedAt: i < 6 ? existingStart : null,
          updatedAt: new Date(Date.now() - 10 * 60_000),
        })
        .returning({ id: schema.machineTasks.id });
      if (row) taskIds.push(row.id);
    }

    // Reconcile 12 interrupted + 3 queued -> all 15 reported running (note: i<6 keep existingStart; 6..11 are cutStart because status=interrupted && !startedAt -> make 6..11 queued so all 15 mark running!)
    await f.db
      .update(schema.machineTasks)
      .set({ status: "queued" })
      .where(inArray(schema.machineTasks.id, taskIds.slice(6)));

    const reported = taskIds.map((taskId, i) => ({
      taskId,
      agentId: f.agent.id,
      status: "running" as const,
      startedAt: i === 14 ? "not-a-date" : reportedStart.toISOString(),
    }));
    const rec = await countQueries(() =>
      reconcileMachineTasks({ db: f.db, pubsub: f.pubsub }, paired.machineId, reported),
    );
    expect(rec.queries).toBe(2);

    const afterRec = await f.db.select().from(schema.machineTasks).where(inArray(schema.machineTasks.id, taskIds));
    const recById = new Map(afterRec.map((r) => [r.id, r]));
    for (let i = 0; i < 15; i++) {
      const r = recById.get(must(taskIds[i], "taskId"));
      expect(r?.status).toBe("running");
      if (i < 6) expect(r?.startedAt?.toISOString()).toBe(existingStart.toISOString());
      else if (i < 14) expect(r?.startedAt?.toISOString()).toBe(reportedStart.toISOString());
      else expect(r?.startedAt).toBeNull();
    }
    expect(taskEvents.filter((e) => e.type === "machine.task")).toHaveLength(15);

    // cancelOrgTasks: mix of runner-canceled (first 3) and server-canceled (rest 12)
    taskEvents.length = 0;
    const runnerCanceledIds = new Set(taskIds.slice(0, 3));
    const cancel = await countQueries(() =>
      cancelOrgTasks(
        {
          db: f.db,
          pubsub: f.pubsub,
          call: (async (_mid: string, req: { op: string; taskId?: string }) => {
            if (req.op === "task.cancel") return { canceled: runnerCanceledIds.has(req.taskId ?? "") };
            throw new Error("unexpected op");
          }) as never,
        },
        f.org.id,
        "system",
      ),
    );
    expect(cancel.result).toBe(15);
    // 1 SELECT + 1 CASE WHEN UPDATE + 1 batched operator_events INSERT = 3 queries!
    expect(cancel.queries).toBe(3);

    const afterCancel = await f.db.select().from(schema.machineTasks).where(inArray(schema.machineTasks.id, taskIds));
    const cancelById = new Map(afterCancel.map((r) => [r.id, r]));
    for (const id of taskIds) {
      const r = cancelById.get(id);
      expect(r?.canceledBy).toBe("system");
      if (runnerCanceledIds.has(id)) {
        expect(r?.status).toBe("running");
        expect(r?.endedAt).toBeNull();
      } else {
        expect(r?.status).toBe("canceled");
        expect(r?.endedAt).not.toBeNull();
        expect(r?.wokeAt).not.toBeNull();
      }
    }
    const opEvents = await f.db
      .select()
      .from(schema.operatorEvents)
      .where(and(eq(schema.operatorEvents.orgId, f.org.id), eq(schema.operatorEvents.type, "task.finished")));
    expect(opEvents).toHaveLength(12);
    expect(taskEvents.filter((e) => e.type === "machine.task")).toHaveLength(12);
  });

  test("invite-requests: pruneJoinRequests settles many orgs in constant SQL queries", async () => {
    f = await setup();
    const now = new Date("2026-12-01T12:00:00.000Z");
    const past = new Date(now.getTime() - 10 * 86_400_000);
    const oldCutoff = new Date(now.getTime() - 95 * 86_400_000);
    const future = new Date(now.getTime() + 10 * 86_400_000);
    const pubsub = createMemoryPubSub();

    const settledOrgs: { orgId: string; adminId: string }[] = [];
    const waitingOrgs: { orgId: string; adminId: string }[] = [];
    const removedEvents: RealtimeEvent[] = [];
    const countEvents: RealtimeEvent[] = [];

    for (let i = 0; i < 15; i++) {
      const [orgRow] = await f.db
        .insert(schema.organizations)
        .values({ name: `PruneOrg ${i}` })
        .returning();
      const org = must(orgRow, "org");
      const admin = await addUser(f.db, `prune_adm_${i}`);
      await f.db.insert(schema.organizationMembers).values({
        orgId: org.id,
        userId: admin.id,
        role: "owner",
      });
      const stillWaiting = i >= 12;
      await f.db.insert(schema.organizationJoinRequests).values({
        orgId: org.id,
        email: `join-${i}@example.com`,
        name: `Join ${i}`,
        status: "pending",
        expiresAt: stillWaiting ? future : i < 3 ? oldCutoff : past,
      });
      await f.db.insert(schema.notifications).values({
        orgId: org.id,
        userId: admin.id,
        kind: "join_request",
        waiting: true,
        groupKey: `join_requests:${org.id}`,
        source: { label: org.name },
        latest: { title: `Join ${i}`, names: [`Join ${i}`] },
      });
      pubsub.subscribe(userTopic(org.id, admin.id), (e) => {
        if (e.type === "notification.removed") removedEvents.push(e);
        if (e.type === "notification.counts") countEvents.push(e);
      });
      if (stillWaiting) waitingOrgs.push({ orgId: org.id, adminId: admin.id });
      else settledOrgs.push({ orgId: org.id, adminId: admin.id });
    }

    const { result: deletedCount, queries } = await countQueries(() => pruneJoinRequests({ db: f.db, pubsub }, now));
    expect(deletedCount).toBe(3);
    // Previously 5 + 1 + 15 + 12 + 12 = 45 queries; now constant 7 queries regardless of org count.
    expect(queries).toBeLessThanOrEqual(8);

    const allNotifs = await f.db
      .select()
      .from(schema.notifications)
      .where(eq(schema.notifications.kind, "join_request"));
    const byOrg = new Map(allNotifs.map((n) => [n.orgId, n]));
    for (const s of settledOrgs) expect(byOrg.get(s.orgId)?.doneAt?.toISOString()).toBe(now.toISOString());
    for (const w of waitingOrgs) expect(byOrg.get(w.orgId)?.doneAt).toBeNull();
    expect(removedEvents).toHaveLength(12);
    expect(countEvents).toHaveLength(12);
  });

  test("live/comments: settleRunComments batches reads and updates while preserving order and guards", async () => {
    f = await setup();
    const deps = { db: f.db, pubsub: f.pubsub };
    const byDev = { type: "agent" as const, agentId: f.agent.id, channelId: f.general.id, threadId: null };
    const doc = await createLiveFile(f.artifactDeps, byDev, f.org.id, { kind: "document", title: "Spec" });
    const otherDoc = await createLiveFile(f.artifactDeps, byDev, f.org.id, { kind: "document", title: "Other" });
    const at = await openFileConversation(f.artifactDeps, f.owner.id, f.org.id, doc.id);

    const openIds: string[] = [];
    for (let i = 0; i < 12; i++) {
      const m = await postPersonMessage(deps, f.owner.id, f.org.id, at.channelId, {
        body: `Comment ${i}`,
        threadId: at.rootId,
        liveRef: { artifactId: doc.id, selection: { label: `Sec ${i}`, block: `b${i}` } },
        comment: true,
      });
      openIds.push(m.id);
    }
    // Add an already-done comment and a comment pointing at another artifact (both must stay untouched)
    const doneMsg = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: at.channelId,
      threadId: at.rootId,
      author: { type: "person", userId: f.owner.id },
      body: "Already done",
      meta: {
        liveRef: { artifactId: doc.id, kind: "document", title: "Spec" },
        comment: { state: "done", doneAt: new Date().toISOString() },
      },
    });
    const wrongArtifactMsg = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: at.channelId,
      threadId: at.rootId,
      author: { type: "person", userId: f.owner.id },
      body: "Wrong doc",
      meta: {
        liveRef: { artifactId: otherDoc.id, kind: "document", title: "Other" },
        comment: { state: "open" },
      },
    });

    const firstOpenId = must(openIds[0], "first open comment");
    const [run] = await f.db
      .insert(schema.agentRuns)
      .values({
        orgId: f.org.id,
        agentId: f.agent.id,
        channelId: at.channelId,
        threadRootId: at.rootId,
        triggerMessageId: firstOpenId,
        trigger: "mention",
        hop: 1,
        status: "done",
      })
      .returning();
    if (!run) throw new Error("no run");

    // Failed edit step must not close anything
    await addRunStep(f.db, run, "tool_result", { name: "edit_document", isError: true });
    expect(await settleRunComments(deps, run, [...openIds, doneMsg.id, wrongArtifactMsg.id])).toEqual([]);

    // Valid edit step closes all 12 open comments in 4 SQL queries total (3 concurrent reads + 1 bulk update)
    await addRunStep(f.db, run, "tool_result", { name: "edit_document", isError: false });
    const heard: RealtimeEvent[] = [];
    f.pubsub.subscribe(channelTopic(at.channelId), (e) => heard.push(e));
    const settled = await countQueries(() =>
      settleRunComments(deps, run, [...openIds, firstOpenId, doneMsg.id, wrongArtifactMsg.id]),
    );
    expect(settled.queries).toBe(4);
    expect(settled.result.sort()).toEqual([...openIds].sort());
    expect(heard.filter((e) => e.type === "message.comment")).toHaveLength(12);

    // Wrong-artifact comment stays open; re-running settle is idempotent
    const [wrongAfter] = await f.db.select().from(schema.messages).where(eq(schema.messages.id, wrongArtifactMsg.id));
    expect(fileCommentOf(wrongAfter?.meta)?.state).toBe("open");
    expect(await settleRunComments(deps, run, openIds)).toEqual([]);
  });
});
