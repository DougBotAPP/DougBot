import { afterEach, describe, expect, test } from "bun:test";
import { type RealtimeEvent, userTopic } from "@dougbot/adapters";
import { and, eq, schema, sql } from "@dougbot/db";
import { statementsDuring } from "@dougbot/db/testing";
import {
  askerSpeaksIn,
  createBoard,
  createCard,
  createCrmCompany,
  createCrmContact,
  createOrganization,
  createRoutine,
  flushReadyHandOffsForPersonTurn,
  grantScopes,
  insertContextItem,
  insertMessage,
  listBoards,
  listCrmCompanies,
  listCrmContacts,
  listRoutineRuns,
  listRoutines,
  notify,
  notifyRoutineAlerts,
  type RoutineAlert,
  remindNotifications,
  reportHandOffs,
  retargetNotifications,
  saveSkill,
  sendNote,
  sentOpen,
  setAgentSkills,
  setNoticePref,
  syncAllTwins,
  syncTwins,
  updateCard,
} from "../src";
import { addMember, type Fixture, setup } from "./fixtures";

let f: Fixture;
afterEach(async () => {
  const current = f;
  f = undefined as unknown as Fixture;
  await current?.close();
});

const person = (userId: string) => ({ type: "person" as const, userId });

const hear = (fx: Fixture, userId: string) => {
  const events: RealtimeEvent[] = [];
  fx.pubsub.subscribe(userTopic(fx.org.id, userId), (e) => events.push(e));
  return events;
};

describe("consultations partition pruning and keyset deduplication", () => {
  test("headsUpSql prunes monthly messages partitions and preserves heads-up filtering", async () => {
    f = await setup({});
    await f.db.execute(sql`select dougbot_ensure_message_partitions(26)`);

    const [helper] = await f.db
      .insert(schema.agents)
      .values({
        orgId: f.org.id,
        name: "Helper",
        handle: "helper",
        role: "Helper",
        instructions: "Help",
        model: f.agent.model,
        ownerUserId: f.owner.id,
      })
      .returning();
    if (!helper) throw new Error("helper missing");

    const trigger = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "person", userId: f.owner.id },
      body: "Coordinate with helper",
    });
    const [askerRun] = await f.db
      .insert(schema.agentRuns)
      .values({
        orgId: f.org.id,
        agentId: f.agent.id,
        channelId: f.general.id,
        threadRootId: trigger.id,
        triggerMessageId: trigger.id,
        trigger: "mention",
        hop: 0,
        status: "done",
      })
      .returning();
    if (!askerRun) throw new Error("askerRun missing");

    // A heads-up note must NOT count as an open consultation expecting an answer.
    const headsUp = await sendNote(f.db, {
      orgId: f.org.id,
      agentId: f.agent.id,
      targetAgentId: helper.id,
      runId: askerRun.id,
      hop: 1,
      chain: [f.agent.id],
      body: "FYI only",
      headsUp: true,
      deferStart: true,
    });
    expect(headsUp).not.toBeNull();
    // Simulate a legacy heads-up row where expects_reply defaulted to true and only message meta marks headsUp.
    await f.db
      .update(schema.agentConsultations)
      .set({ expectsReply: true })
      .where(eq(schema.agentConsultations.id, headsUp?.consultationId ?? ""));
    expect(await sentOpen(f.db, askerRun)).toBe(false);

    // A normal note expecting a reply must count as open and emit partition-pruning predicates.
    const workNote = await sendNote(f.db, {
      orgId: f.org.id,
      agentId: f.agent.id,
      targetAgentId: helper.id,
      runId: askerRun.id,
      hop: 1,
      chain: [f.agent.id],
      body: "Please inspect metrics",
      deferStart: true,
    });
    if (!workNote) throw new Error("workNote missing");

    const sentOpenStmts = await statementsDuring(async () => {
      expect(await sentOpen(f.db, askerRun)).toBe(true);
    });
    const sentSql = sentOpenStmts.find((s) => s.includes("agent_consultations")) ?? "";
    expect(sentSql).toContain("channel_id");
    expect(sentSql).toContain("interval '1 day'");

    // Verify PostgreSQL runtime partition pruning scans at most 2 partitions out of 28.
    const explain = await f.db.execute(
      sql`explain (analyze, costs off) select c.id from agent_consultations c
        where c.org_id = ${f.org.id}::uuid and c.asker_run_id = ${askerRun.id}::uuid
          and not exists (select 1 from messages hm
            where hm.org_id = c.org_id and hm.channel_id = c.channel_id and hm.id = c.message_id
              and hm.created_at >= c.created_at - interval '1 day'
              and hm.created_at <= c.created_at + interval '1 day'
              and hm.meta -> 'agentNote' ->> 'headsUp' = 'true')`,
    );
    const planLines = ((explain as unknown as { rows?: { "QUERY PLAN": string }[] }).rows ?? []).map(
      (r) => r["QUERY PLAN"],
    );
    const executedPartitions = planLines.filter(
      (line) => /Scan .* on messages_/.test(line) && !line.includes("(never executed)"),
    );
    expect(executedPartitions.length).toBeGreaterThanOrEqual(1);
    expect(executedPartitions.length).toBeLessThanOrEqual(2);

    // Exercise reportHandOffs, flushReadyHandOffsForPersonTurn, and askerSpeaksIn with the pruned predicate.
    await f.db
      .update(schema.agentConsultations)
      .set({ status: "answered", answer: "All green", answeredAt: new Date() })
      .where(eq(schema.agentConsultations.id, workNote.consultationId));
    const flushStmts = await statementsDuring(async () => {
      const drained = await flushReadyHandOffsForPersonTurn(f.db, askerRun);
      expect(drained?.consultationIds).toEqual([workNote.consultationId]);
    });
    expect(flushStmts.some((s) => s.includes("channel_id") && s.includes("interval '1 day'"))).toBe(true);

    // Re-open report state on a second work note and confirm reportHandOffs uses pruned headsUpSql.
    const secondNote = await sendNote(f.db, {
      orgId: f.org.id,
      agentId: f.agent.id,
      targetAgentId: helper.id,
      runId: askerRun.id,
      hop: 1,
      chain: [f.agent.id],
      body: "Second task",
      deferStart: true,
    });
    await f.db
      .update(schema.agentConsultations)
      .set({ status: "answered", answer: "Done", answeredAt: new Date() })
      .where(eq(schema.agentConsultations.id, secondNote?.consultationId ?? ""));
    const reportStmts = await statementsDuring(async () => {
      const delivered = await reportHandOffs({ db: f.db, pubsub: f.pubsub }, askerRun);
      expect(delivered).toHaveLength(1);
    });
    expect(reportStmts.some((s) => s.includes('update "agent_consultations"') && s.includes("interval '1 day'"))).toBe(
      true,
    );

    const [targetRun] = await f.db
      .insert(schema.agentRuns)
      .values({
        orgId: f.org.id,
        agentId: helper.id,
        channelId: workNote?.message.channelId ?? f.general.id,
        threadRootId: workNote?.message.id ?? trigger.id,
        triggerMessageId: workNote?.message.id ?? trigger.id,
        trigger: "dm",
        hop: 1,
        status: "running",
      })
      .returning();
    await f.db
      .update(schema.agentConsultations)
      .set({ targetRunId: targetRun?.id })
      .where(eq(schema.agentConsultations.id, workNote?.consultationId ?? ""));
    expect(await askerSpeaksIn(f.db, f.org.id, targetRun?.id ?? "", f.general.id)).toBe(true);
  });

  test("sameNoteSent uses keyset pagination without OFFSET and batches candidate authority reads", async () => {
    f = await setup({});
    const [helper] = await f.db
      .insert(schema.agents)
      .values({
        orgId: f.org.id,
        name: "Helper",
        handle: "helper",
        role: "Helper",
        instructions: "Help",
        model: f.agent.model,
        ownerUserId: f.owner.id,
      })
      .returning();
    if (!helper) throw new Error("helper missing");

    const ownerMsg = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "person", userId: f.owner.id },
      body: "Start",
    });
    const [ownerRun] = await f.db
      .insert(schema.agentRuns)
      .values({
        orgId: f.org.id,
        agentId: f.agent.id,
        channelId: f.general.id,
        threadRootId: ownerMsg.id,
        triggerMessageId: ownerMsg.id,
        trigger: "mention",
        hop: 0,
        status: "done",
      })
      .returning();
    if (!ownerRun) throw new Error("ownerRun missing");

    const seed = await sendNote(f.db, {
      orgId: f.org.id,
      agentId: f.agent.id,
      targetAgentId: helper.id,
      runId: ownerRun.id,
      hop: 1,
      chain: [f.agent.id],
      body: "Deep duplicate across pages",
      deferStart: true,
    });
    if (!seed) throw new Error("seed missing");
    const dmId = seed.message.channelId;

    // Add 10 distinct candidate runs from other people with the same text, plus 60 filler notes on newer timestamps
    // so the owner's original note sits on page 2 (past the 50-row page boundary).
    for (let i = 0; i < 10; i++) {
      const member = await addMember(f.db, f.org.id, "member", `m${i}`);
      const m = await insertMessage(f.db, {
        orgId: f.org.id,
        channelId: f.general.id,
        author: { type: "person", userId: member.id },
        body: `Request ${i}`,
      });
      const [run] = await f.db
        .insert(schema.agentRuns)
        .values({
          orgId: f.org.id,
          agentId: f.agent.id,
          channelId: f.general.id,
          threadRootId: m.id,
          triggerMessageId: m.id,
          trigger: "mention",
          hop: 0,
          status: "done",
        })
        .returning();
      if (!run) throw new Error("run missing");
      await insertMessage(f.db, {
        orgId: f.org.id,
        channelId: dmId,
        author: { type: "agent", agentId: f.agent.id, runId: run.id, hop: 1 },
        body: "Shared note body",
        meta: { agentNote: { runId: run.id }, consultation: { id: Bun.randomUUIDv7() } },
      });
    }
    for (let i = 0; i < 60; i++) {
      await insertMessage(f.db, {
        orgId: f.org.id,
        channelId: dmId,
        author: { type: "agent", agentId: f.agent.id, runId: ownerRun.id, hop: 1 },
        body: `Unrelated filler ${i}`,
        meta: { agentNote: { runId: ownerRun.id }, consultation: { id: Bun.randomUUIDv7() } },
      });
    }

    // 1) A second run for the same owner must still detect the page-2 duplicate without OFFSET.
    const ownerMsg2 = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "person", userId: f.owner.id },
      body: "Follow-up",
    });
    const [ownerRun2] = await f.db
      .insert(schema.agentRuns)
      .values({
        orgId: f.org.id,
        agentId: f.agent.id,
        channelId: f.general.id,
        threadRootId: ownerMsg2.id,
        triggerMessageId: ownerMsg2.id,
        trigger: "mention",
        hop: 0,
        status: "running",
      })
      .returning();

    const dupStmts = await statementsDuring(async () => {
      const dup = await sendNote(f.db, {
        orgId: f.org.id,
        agentId: f.agent.id,
        targetAgentId: helper.id,
        runId: ownerRun2?.id ?? "",
        hop: 1,
        chain: [f.agent.id],
        body: "deep duplicate across pages!",
        deferStart: true,
      });
      expect(dup).toBeNull();
    });
    expect(dupStmts.some((s) => /\boffset\b/i.test(s))).toBe(false);

    // 2) A fresh member sending "Shared note body" checks all 10 other-user candidates in batched queries (no N+1).
    const outsider = await addMember(f.db, f.org.id, "member", "outsider");
    const outsiderMsg = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "person", userId: outsider.id },
      body: "Outsider ask",
    });
    const [outsiderRun] = await f.db
      .insert(schema.agentRuns)
      .values({
        orgId: f.org.id,
        agentId: f.agent.id,
        channelId: f.general.id,
        threadRootId: outsiderMsg.id,
        triggerMessageId: outsiderMsg.id,
        trigger: "mention",
        hop: 0,
        status: "running",
      })
      .returning();

    const freshStmts = await statementsDuring(async () => {
      const delivered = await sendNote(f.db, {
        orgId: f.org.id,
        agentId: f.agent.id,
        targetAgentId: helper.id,
        runId: outsiderRun?.id ?? "",
        hop: 1,
        chain: [f.agent.id],
        body: "Shared note body",
        deferStart: true,
      });
      expect(delivered).not.toBeNull();
    });
    expect(freshStmts.some((s) => /\boffset\b/i.test(s))).toBe(false);
    // Batched: 1 agent_runs header read across all 10 candidate runs + sender (instead of 11 sequential reads).
    const runHeaderReads = freshStmts.filter((s) =>
      s.includes(
        'select "id", "org_id", "agent_id", "channel_id", "thread_root_id", "trigger_message_id", "background" from "agent_runs"',
      ),
    );
    expect(runHeaderReads).toHaveLength(1);
  });
});

describe("routines non-TOAST run views and UUIDv7 partition pruning", () => {
  test("listRoutines and listRoutineRuns skip routine_runs.event blobs, preserve gathered state, and prune messages", async () => {
    f = await setup({});
    await f.db.execute(sql`select dougbot_ensure_message_partitions(26)`);

    const routineDeps = { db: f.db, pubsub: f.pubsub, context: f.context };
    const rGathered = await createRoutine(routineDeps, f.owner.id, f.org.id, {
      name: "Webhook gathered",
      agentId: f.agent.id,
      prompt: "Process events",
      target: { type: "channel", channelId: f.general.id },
      trigger: { type: "schedule", phrase: "Todo dia às 9h", timezone: "America/Sao_Paulo" },
    });
    const rQueued = await createRoutine(routineDeps, f.owner.id, f.org.id, {
      name: "Regular queued",
      agentId: f.agent.id,
      prompt: "Process work",
      target: { type: "channel", channelId: f.general.id },
      trigger: { type: "schedule", phrase: "0 10 * * *", timezone: "America/Sao_Paulo" },
    });

    const reportMsg = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "agent", agentId: f.agent.id, runId: null, hop: 0, stretchId: null },
      body: "Routine report",
    });

    // Large payload + gathered queued run must keep routine state "active" (not "running").
    await f.db.insert(schema.routineRuns).values([
      {
        orgId: f.org.id,
        routineId: rGathered.id,
        at: new Date(Date.now() - 3600_000),
        createdAt: new Date(Date.now() - 3600_000),
        trigger: "event",
        status: "reported",
        summary: "Earlier run",
        event: { payload: "a".repeat(20_000), gathered: false },
        messageId: reportMsg.id,
      },
      {
        orgId: f.org.id,
        routineId: rGathered.id,
        at: new Date(),
        createdAt: new Date(),
        trigger: "event",
        status: "queued",
        summary: "",
        event: { payload: "b".repeat(20_000), gathered: true },
      },
      {
        orgId: f.org.id,
        routineId: rQueued.id,
        at: new Date(),
        createdAt: new Date(),
        trigger: "schedule",
        status: "queued",
        summary: "",
        event: null,
      },
    ]);

    let listed: Awaited<ReturnType<typeof listRoutines>> = [];
    const listStmts = await statementsDuring(async () => {
      listed = await listRoutines(f?.db ?? (f as never), f?.owner.id ?? "", f?.org.id ?? "");
    });
    const byId = new Map(listed.map((r) => [r.id, r]));
    expect(byId.get(rGathered.id)?.state).toBe("active");
    expect(byId.get(rGathered.id)?.recentRuns.find((r) => r.status === "reported")?.link?.messageId).toBe(reportMsg.id);
    expect(byId.get(rQueued.id)?.state).toBe("running");

    // Lateral query projects explicit columns + gathered boolean without shipping full event jsonb.
    const lateral = listStmts.find((s) => s.includes("inner join lateral")) ?? "";
    expect(lateral).toContain('"gathered"');
    expect(lateral).not.toContain('"latest"."event"');

    // runDetails message query includes created_at bounds derived from UUIDv7 ids.
    const msgQuery = listStmts.find((s) => s.includes('from "messages"')) ?? "";
    expect(msgQuery).toContain('"messages"."created_at" >=');
    expect(msgQuery).toContain('"messages"."created_at" <=');

    // Non-v7 (UUIDv4) message id falls back cleanly without created_at bounds and still resolves the link.
    const v4Id = crypto.randomUUID();
    await f.db.insert(schema.messages).values({
      id: v4Id,
      orgId: f.org.id,
      channelId: f.general.id,
      authorType: "agent",
      authorAgentId: f.agent.id,
      body: "Legacy v4 report",
      hop: 0,
    });
    await f.db.insert(schema.routineRuns).values({
      orgId: f.org.id,
      routineId: rQueued.id,
      at: new Date(Date.now() - 7200_000),
      createdAt: new Date(Date.now() - 7200_000),
      trigger: "schedule",
      status: "reported",
      summary: "Legacy run",
      messageId: v4Id,
    });
    let history: Awaited<ReturnType<typeof listRoutineRuns>> = [];
    const historyStmts = await statementsDuring(async () => {
      history = await listRoutineRuns(f?.db ?? (f as never), f?.owner.id ?? "", f?.org.id ?? "", rQueued.id);
    });
    expect(history.find((r) => r.link?.messageId === v4Id)).toBeDefined();
    const historyRunSelect = historyStmts.find((s) => s.includes('from "routine_runs"')) ?? "";
    expect(historyRunSelect.split(' from "routine_runs"')[0]).not.toContain('"event"');
    const v4MsgQuery = historyStmts.find((s) => s.includes('from "messages"')) ?? "";
    expect(v4MsgQuery).not.toContain('"messages"."created_at" >=');
  });
});

describe("agent twins batched fingerprinting", () => {
  test("syncAllTwins runs 2 SQL queries across 15 idle groups and syncs only dirty groups", async () => {
    f = await setup({});
    const { organization: org2 } = await createOrganization(f.db, f.owner.id, { name: "Org Two" });
    const twinDeps = {
      db: f.db,
      carry: {
        connectors: { db: f.db, keyWrappers: [f.keyWrapper], publicUrl: "https://chat.example.com", oauthApps: {} },
        skills: () => ({ db: f.db, blobs: f.artifactDeps.blobs }),
      },
    };

    const groups: { twinId: string; a1: string; a2: string }[] = [];
    const skill = await saveSkill({ db: f.db, blobs: f.artifactDeps.blobs }, f.owner.id, f.org.id, {
      name: "craft-check",
      description: "Check",
      body: "Always verify.",
      metadata: {},
      source: "manual",
    });

    for (let i = 0; i < 15; i++) {
      const [twin] = await f.db.insert(schema.agentTwins).values({ createdByUserId: f.owner.id }).returning();
      if (!twin) throw new Error("twin missing");
      const [a1, a2] = await f.db
        .insert(schema.agents)
        .values([
          {
            orgId: f.org.id,
            name: `Twin ${i}`,
            handle: `tw_${i}`,
            role: "Role",
            instructions: `Instructions ${i}`,
            model: f.agent.model,
            ownerUserId: f.owner.id,
            twinId: twin.id,
          },
          {
            orgId: org2.id,
            name: `Twin ${i}`,
            handle: `tw_${i}`,
            role: "Role",
            instructions: `Instructions ${i}`,
            model: f.agent.model,
            ownerUserId: f.owner.id,
            twinId: twin.id,
          },
        ])
        .returning();
      if (!a1 || !a2) throw new Error("agents missing");
      // Populate memories, skills, and scopes on the first group to cover every UNION branch.
      if (i === 0) {
        await insertContextItem(f.db, {
          orgId: f.org.id,
          agentId: a1.id,
          kind: "lesson",
          scopeType: "agent",
          content: "Verify numbers twice.",
          subject: "verification",
        });
        await setAgentSkills(f.db, f.owner.id, f.org.id, a1.id, [{ skillId: skill.id, enabled: true }]);
        await grantScopes(f.db, f.org.id, a1.id, [{ scope: "web:search", connectionId: null }], f.owner.id);
      }
      await syncTwins(twinDeps, twin.id);
      groups.push({ twinId: twin.id, a1: a1.id, a2: a2.id });
    }

    // All 15 groups idle: exactly 2 SQL queries (group list + batched fingerprintsOf) and 0 writes.
    let synced = -1;
    const idleStmts = await statementsDuring(async () => {
      synced = await syncAllTwins(twinDeps);
    });
    expect(synced).toBe(0);
    expect(idleStmts).toHaveLength(2);
    expect(idleStmts.some((s) => /^\s*(insert|update|delete)\b/i.test(s))).toBe(false);

    // Mutate 3 groups (profile, memory, and forced null fingerprint) -> syncs exactly those 3, then returns to 2 idle queries.
    await f.db
      .update(schema.agents)
      .set({ instructions: "Updated profile instructions" })
      .where(eq(schema.agents.id, groups[2]?.a1 ?? ""));
    await insertContextItem(f.db, {
      orgId: f.org.id,
      agentId: groups[5]?.a1 ?? "",
      kind: "lesson",
      scopeType: "agent",
      content: "New craft lesson",
      subject: "craft",
    });
    await f.db
      .update(schema.agentTwins)
      .set({ fingerprint: null })
      .where(eq(schema.agentTwins.id, groups[9]?.twinId ?? ""));

    expect(await syncAllTwins(twinDeps)).toBe(3);

    const afterDirtyStmts = await statementsDuring(async () => {
      expect(await syncAllTwins(twinDeps)).toBe(0);
    });
    expect(afterDirtyStmts).toHaveLength(2);
  });
});

describe("kanban and crm grouped aggregations", () => {
  test("listBoards computes list/card/done counts via GROUP BY scoped to visible boards", async () => {
    f = await setup({});
    const deps = { db: f.db, pubsub: f.pubsub };
    const ana = person(f.owner.id);
    const bia = person((await addMember(f.db, f.org.id, "member", "bia")).id);

    const publicBoard = await createBoard(deps, ana, f.org.id, {
      name: "Public Board",
      lists: ["Todo", "Done"],
    });
    const privateBoard = await createBoard(deps, ana, f.org.id, {
      name: "Owner Only Board",
      lists: ["Secret"],
      audience: { mode: "owner" },
    });
    const pubList = publicBoard.lists[0];
    const privList = privateBoard.lists[0];
    if (!pubList || !privList) throw new Error("lists missing");

    const c1 = await createCard(deps, ana, f.org.id, publicBoard.id, { listId: pubList.id, title: "Open card" });
    const c2 = await createCard(deps, ana, f.org.id, publicBoard.id, { listId: pubList.id, title: "Done card" });
    await updateCard(deps, ana, f.org.id, c2.id, { done: true });
    const c3 = await createCard(deps, ana, f.org.id, publicBoard.id, { listId: pubList.id, title: "Archived card" });
    await f.db.update(schema.kanbanCards).set({ archivedAt: new Date() }).where(eq(schema.kanbanCards.id, c3.id));
    expect(c1.id).toBeTruthy();

    await createCard(deps, ana, f.org.id, privateBoard.id, { listId: privList.id, title: "Secret card" });

    let biaBoards: Awaited<ReturnType<typeof listBoards>> = [];
    const biaStmts = await statementsDuring(async () => {
      biaBoards = await listBoards(f?.db ?? (f as never), bia, f?.org.id ?? "");
    });
    expect(biaBoards).toHaveLength(1);
    expect(biaBoards[0]).toMatchObject({
      id: publicBoard.id,
      lists: 2,
      cards: 2,
      done: 1,
      canManageAccess: false,
    });
    // Zero correlated subqueries on kanban_boards.
    const boardSelect = biaStmts.find((s) => s.includes('from "kanban_boards"')) ?? "";
    expect(boardSelect).not.toContain('from "kanban_lists"');
    expect(boardSelect).not.toContain('from "kanban_cards"');
    expect(biaStmts.some((s) => s.includes('from "kanban_cards"') && s.includes("group by"))).toBe(true);

    // Owner sees both boards with canManageAccess: true.
    const anaBoards = await listBoards(f.db, ana, f.org.id);
    expect(anaBoards).toHaveLength(2);
    expect(anaBoards.every((b) => b.canManageAccess)).toBe(true);
  });

  test("listCrmCompanies and listCrmContacts use SQL GROUP BY card counts and skip count(*) on short first pages", async () => {
    f = await setup({});
    const deps = { db: f.db, pubsub: f.pubsub };
    const ana = person(f.owner.id);
    const bia = person((await addMember(f.db, f.org.id, "member", "bia")).id);

    const visibleBoard = await createBoard(deps, ana, f.org.id, { name: "Sales", lists: ["Leads"] });
    const hiddenBoard = await createBoard(deps, ana, f.org.id, {
      name: "Exec",
      lists: ["Private"],
      audience: { mode: "owner" },
    });
    const visList = visibleBoard.lists[0];
    const hidList = hiddenBoard.lists[0];
    if (!visList || !hidList) throw new Error("lists missing");

    const co1 = await createCrmCompany(deps, ana, f.org.id, { name: "Acme" });
    const co2 = await createCrmCompany(deps, ana, f.org.id, { name: "Beta" });
    const ct1 = await createCrmContact(deps, ana, f.org.id, { name: "Alice", companyId: co1.id });
    const ct2 = await createCrmContact(deps, ana, f.org.id, { name: "Bob", companyId: co2.id });

    await createCard(deps, ana, f.org.id, visibleBoard.id, {
      listId: visList.id,
      title: "Visible deal 1",
      companyId: co1.id,
      contactId: ct1.id,
    });
    await createCard(deps, ana, f.org.id, visibleBoard.id, {
      listId: visList.id,
      title: "Visible deal 2",
      companyId: co1.id,
      contactId: ct1.id,
    });
    const archivedCard = await createCard(deps, ana, f.org.id, visibleBoard.id, {
      listId: visList.id,
      title: "Archived deal",
      companyId: co1.id,
      contactId: ct1.id,
    });
    await f.db
      .update(schema.kanbanCards)
      .set({ archivedAt: new Date() })
      .where(eq(schema.kanbanCards.id, archivedCard.id));
    // Private board card should count for Ana, NOT for Bia.
    await createCard(deps, ana, f.org.id, hiddenBoard.id, {
      listId: hidList.id,
      title: "Secret deal",
      companyId: co1.id,
      contactId: ct1.id,
    });

    // Short first page (limit 50 > 2 rows): skips SELECT count(*) and aggregates cards in SQL.
    let biaCompanies: Awaited<ReturnType<typeof listCrmCompanies>> | undefined;
    const coShortStmts = await statementsDuring(async () => {
      biaCompanies = await listCrmCompanies(f?.db ?? (f as never), bia, f?.org.id ?? "", { limit: 50, offset: 0 });
    });
    expect(biaCompanies?.total).toBe(2);
    expect(biaCompanies?.hasMore).toBe(false);
    expect(biaCompanies?.companies.find((c) => c.id === co1.id)?.cardCount).toBe(2);
    expect(biaCompanies?.companies.find((c) => c.id === co2.id)?.cardCount).toBe(0);
    expect(coShortStmts.some((s) => s.includes('count(*)::int from "crm_companies"'))).toBe(false);
    expect(coShortStmts.some((s) => s.includes('from "kanban_cards"') && s.includes("group by"))).toBe(true);

    // Owner sees the private board's card too (3 cards).
    const anaCompanies = await listCrmCompanies(f.db, ana, f.org.id, { limit: 1, offset: 0 });
    expect(anaCompanies.total).toBe(2);
    expect(anaCompanies.hasMore).toBe(true);
    const anaAll = await listCrmCompanies(f.db, ana, f.org.id, { limit: 50, offset: 0 });
    expect(anaAll.companies.find((c) => c.id === co1.id)?.cardCount).toBe(3);

    // Contacts: short first page skips count(*), groups cards in SQL, respects ACL; offset > 0 computes exact total.
    let biaContacts: Awaited<ReturnType<typeof listCrmContacts>> | undefined;
    const ctShortStmts = await statementsDuring(async () => {
      biaContacts = await listCrmContacts(f?.db ?? (f as never), bia, f?.org.id ?? "", { limit: 50, offset: 0 });
    });
    expect(biaContacts?.total).toBe(2);
    expect(biaContacts?.hasMore).toBe(false);
    expect(biaContacts?.contacts.find((c) => c.id === ct1.id)?.cardCount).toBe(2);
    expect(biaContacts?.contacts.find((c) => c.id === ct2.id)?.cardCount).toBe(0);
    expect(ctShortStmts.some((s) => s.includes('count(*)::int from "crm_contacts"'))).toBe(false);
    expect(ctShortStmts.some((s) => s.includes('from "kanban_cards"') && s.includes("group by"))).toBe(true);

    const ctPage2 = await listCrmContacts(f.db, bia, f.org.id, { limit: 1, offset: 1 });
    expect(ctPage2.total).toBe(2);
    expect(ctPage2.hasMore).toBe(false);
    expect(ctPage2.contacts).toHaveLength(1);
  });
});

describe("notifications and routine alerts batching", () => {
  test("retargetNotifications and remindNotifications batch reads, updates, pushes, and counts", async () => {
    f = await setup({});
    const notifDeps = { db: f.db, pubsub: f.pubsub };
    const members = [];
    for (let i = 0; i < 8; i++) members.push(await addMember(f.db, f.org.id, "member", `n${i}`));
    const allUsers = [f.owner.id, ...members.map((m) => m.id)];

    // Register push devices for the first 6 users; mute waiting notices for user[1].
    for (const uid of allUsers.slice(0, 6)) {
      await f.db.insert(schema.pushDevices).values({
        userId: uid,
        platform: "ios",
        token: `tok_${uid}`,
        locale: "pt-BR",
      });
    }
    await setNoticePref(f.db, f.org.id, allUsers[1] ?? "", "waiting", false);

    await notify(notifDeps, {
      orgId: f.org.id,
      userIds: allUsers,
      kind: "browser_handoff",
      groupKey: "batch-retarget",
      waiting: true,
      source: { channelId: f.general.id },
      latest: { title: "Initial title" },
    });

    const eventsByUser = new Map(allUsers.map((u) => [u, hear(f as Fixture, u)]));

    // Retarget: update first 7 users, resolve last 2 users in batched queries.
    const retargetStmts = await statementsDuring(async () => {
      await retargetNotifications(notifDeps, f?.org.id ?? "", "batch-retarget", (uid) => {
        const idx = allUsers.indexOf(uid);
        if (idx >= 7) return null;
        return { source: { label: `Label ${idx}` }, latest: { title: `Next ${idx}` } };
      });
    });
    // 1 select + 1 batched jsonb_to_recordset update + 1 resolve update + 1 batched counts read = 4 queries total.
    expect(retargetStmts.length).toBeLessThanOrEqual(5);

    const rowsAfterRetarget = await f.db
      .select()
      .from(schema.notifications)
      .where(and(eq(schema.notifications.orgId, f.org.id), eq(schema.notifications.groupKey, "batch-retarget")));
    const openAfter = rowsAfterRetarget.filter((r) => !r.doneAt);
    const doneAfter = rowsAfterRetarget.filter((r) => r.doneAt !== null);
    expect(openAfter).toHaveLength(7);
    expect(doneAfter).toHaveLength(2);
    expect(eventsByUser.get(allUsers[0] ?? "")?.some((e) => e.type === "notification.upserted")).toBe(true);
    expect(eventsByUser.get(allUsers[8] ?? "")?.some((e) => e.type === "notification.removed")).toBe(true);

    // Clear outbox before testing remindNotifications.
    await f.db.delete(schema.outbox).where(eq(schema.outbox.kind, "push.send"));
    for (const list of eventsByUser.values()) list.length = 0;

    // Remind all 7 open rows in constant O(1) queries.
    let reminded = 0;
    const remindStmts = await statementsDuring(async () => {
      reminded = await remindNotifications(notifDeps, f?.org.id ?? "", "batch-retarget", { reminder: true }, "r1");
    });
    expect(reminded).toBe(7);
    // 1 update + 1 prefs + 1 pushDevices + 1 counts + 1 batched outbox insert = 5 queries.
    expect(remindStmts).toHaveLength(5);

    // Pushes enqueued for users 0,2,3,4,5 (5 users: user[1] muted waiting, user[6] has no device, 7-8 are done).
    const pushJobs = await f.db
      .select()
      .from(schema.outbox)
      .where(and(eq(schema.outbox.orgId, f.org.id), eq(schema.outbox.kind, "push.send")));
    expect(pushJobs).toHaveLength(5);

    // User[1] got upserted with alert: false; user[0] got alert: true; both got notification.counts.
    const u0Events = eventsByUser.get(allUsers[0] ?? "") ?? [];
    const u1Events = eventsByUser.get(allUsers[1] ?? "") ?? [];
    expect(u0Events.some((e) => e.type === "notification.upserted" && e.alert === true)).toBe(true);
    expect(u1Events.some((e) => e.type === "notification.upserted" && e.alert === false)).toBe(true);
    // Also verify countsForUsers accuracy when a reminded user also has an open approval notification.
    const [approvalRow] = await f.db
      .insert(schema.approvals)
      .values({
        orgId: f.org.id,
        agentId: f.agent.id,
        channelId: f.general.id,
        threadRootId: Bun.randomUUIDv7(),
        toolUseId: "tu_1",
        tool: "github_create_pr",
        scope: "github:write",
        title: "Open PR",
        detail: "Create PR",
        params: {},
        actionHash: `h_${crypto.randomUUID().slice(0, 8)}`,
        ownerUserId: f.owner.id,
        expiresAt: new Date(Date.now() + 3600_000),
      })
      .returning();
    await notify(notifDeps, {
      orgId: f.org.id,
      userIds: [f.owner.id, allUsers[2] ?? ""],
      kind: "approval",
      groupKey: `approval:${approvalRow?.id}`,
      waiting: true,
      source: { approvalId: approvalRow?.id, channelId: f.general.id },
      latest: { title: "Open PR" },
    });
    for (const list of eventsByUser.values()) list.length = 0;
    await remindNotifications(notifDeps, f.org.id, "batch-retarget", { reminder: true }, "r2");
    // Owner can decide the approval (waiting = 2: handoff + approval), while plain member allUsers[2] cannot (waiting = 1).
    expect(
      (eventsByUser.get(f.owner.id) ?? []).some(
        (e) => e.type === "notification.counts" && e.unread === 2 && e.waiting === 2,
      ),
    ).toBe(true);
    expect(
      (eventsByUser.get(allUsers[2] ?? "") ?? []).some(
        (e) => e.type === "notification.counts" && e.unread === 1 && e.waiting === 1,
      ),
    ).toBe(true);
  });

  test("notifyRoutineAlerts batches gone resolutions, executor agent checks, place updates, and settled checks", async () => {
    f = await setup({});
    const notifDeps = { db: f.db, pubsub: f.pubsub };
    const [activeExec, archivedExec] = await f.db
      .insert(schema.agents)
      .values([
        {
          orgId: f.org.id,
          name: "Active Exec",
          handle: "active_exec",
          role: "Exec",
          instructions: "Work",
          model: f.agent.model,
          ownerUserId: f.owner.id,
        },
        {
          orgId: f.org.id,
          name: "Archived Exec",
          handle: "archived_exec",
          role: "Exec",
          instructions: "Work",
          model: f.agent.model,
          ownerUserId: f.owner.id,
          archivedAt: new Date(),
        },
      ])
      .returning();
    if (!activeExec || !archivedExec) throw new Error("exec agents missing");

    const routine = await createRoutine({ db: f.db, pubsub: f.pubsub, context: f.context }, f.owner.id, f.org.id, {
      name: "Daily Ops",
      agentId: f.agent.id,
      prompt: "Check ops",
      target: { type: "channel", channelId: f.general.id },
      trigger: { type: "schedule", phrase: "Todo dia às 9h", timezone: "America/Sao_Paulo" },
    });
    const reportMsg = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "agent", agentId: f.agent.id, runId: null, hop: 0, stretchId: null },
      body: "Ops summary",
    });

    // Seed 6 gone + 6 unchanged + 6 settled alerts.
    const seedAlerts: RoutineAlert[] = [];
    for (let i = 0; i < 6; i++) {
      seedAlerts.push({ key: `gone-${i}`, title: `Gone ${i}` });
      seedAlerts.push({ key: `same-${i}`, title: `Same ${i}`, executorAgentId: activeExec.id });
      seedAlerts.push({ key: `settled-${i}`, title: `Settled ${i}` });
    }
    await notifyRoutineAlerts(notifDeps, { orgId: f.org.id, routineId: routine.id, alerts: seedAlerts });
    await f.db
      .update(schema.notifications)
      .set({ doneAt: new Date(), doneByUser: true })
      .where(
        and(
          eq(schema.notifications.orgId, f.org.id),
          sql`${schema.notifications.groupKey} like ${`routine-alert:${routine.id}:settled-%`}`,
        ),
      );

    // Sync: 6 gone disappear, 6 same get placed to reportMsg, 6 settled stay skipped, 1 new drops archived executor.
    const nextAlerts: RoutineAlert[] = [];
    for (let i = 0; i < 6; i++) {
      nextAlerts.push({ key: `same-${i}`, title: `Same ${i}`, executorAgentId: activeExec.id });
      nextAlerts.push({ key: `settled-${i}`, title: `Settled ${i}`, executorAgentId: activeExec.id });
    }
    nextAlerts.push({ key: "brand-new", title: "Brand new alert", executorAgentId: archivedExec.id });

    let result = { raised: -1, resolved: -1 };
    const stmts = await statementsDuring(async () => {
      result = await notifyRoutineAlerts(notifDeps, {
        orgId: f?.org.id ?? "",
        routineId: routine.id,
        alerts: nextAlerts,
        said: { channelId: f?.general.id ?? "", threadId: null, messageId: reportMsg.id },
      });
    });
    expect(result).toEqual({ raised: 1, resolved: 6 });
    // Batched: far below the ~50+ queries N+1 loops would issue for 6+6+6+1 alerts.
    expect(stmts.length).toBeLessThanOrEqual(18);

    const rows = await f.db
      .select()
      .from(schema.notifications)
      .where(and(eq(schema.notifications.orgId, f.org.id), eq(schema.notifications.kind, "routine_alert")));
    const open = rows.filter((r) => !r.doneAt);
    expect(open).toHaveLength(7); // 6 unchanged + 1 brand-new
    for (const r of open.filter((o) => o.groupKey.includes(":same-"))) {
      expect((r.source as { messageId?: string }).messageId).toBe(reportMsg.id);
    }
    const brandNew = open.find((o) => o.groupKey.endsWith(":brand-new"));
    expect(brandNew).toBeDefined();
    // Archived executor agent must have been stripped.
    expect((brandNew?.latest as { executorAgentId?: string } | undefined)?.executorAgentId).toBeUndefined();
  });
});
