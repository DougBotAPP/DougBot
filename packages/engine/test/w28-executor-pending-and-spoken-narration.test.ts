import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { asc, eq, schema, sql } from "@dougbot/db";
import { statementsDuring } from "@dougbot/db/testing";
import {
  askAgentToImplement,
  caches,
  createAgent,
  createIssue,
  createSayNowToolSource,
  decideApproval,
  drainOutbox,
  enableCaches,
  executeRun,
  insertMessage,
  inTaskRoom,
  movableRun,
  openAgentDm,
  openDm,
  postPersonMessage,
  sayNowApplies,
  sayNowConversation,
  sayOnTheWay,
  type ToolContext,
  type ToolSource,
} from "../src";
import { notRunAfter, notRunAfterBatch } from "../src/approval-order";
import { createSpokenNarration } from "../src/spoken-narration";
import { actionHash } from "../src/tools/gateway";
import { type Fixture, setup } from "./fixtures";

setDefaultTimeout(30_000);

let f: Fixture;
afterEach(async () => {
  enableCaches(false);
  const current = f;
  f = undefined as unknown as Fixture;
  await current?.close();
});

const WHY = "A pessoa pediu para enviar os e-mails de acompanhamento.";

function largeTranscript(bytes = 128 * 1024, extra: Record<string, unknown> = {}) {
  return {
    messages: [
      { role: "user", content: "long run" },
      { role: "assistant", content: [{ type: "text", text: "a".repeat(bytes) }] },
    ],
    system: [],
    postedUpTo: 0,
    postedCount: 0,
    ...extra,
  };
}

describe("approval-order: single-table notRunAfter and notRunAfterBatch", () => {
  async function seedRunAndCard() {
    const dm = await openDm(f.db, f.owner.id, f.org.id, { agentId: f.agent.id });
    const trigger = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: dm.id,
      author: { type: "person", userId: f.owner.id },
      body: "envia tudo",
    });
    const [run] = await f.db
      .insert(schema.agentRuns)
      .values({
        orgId: f.org.id,
        agentId: f.agent.id,
        channelId: dm.id,
        threadRootId: trigger.id,
        triggerMessageId: trigger.id,
        trigger: "dm",
        hop: 1,
        status: "waiting_approval",
      })
      .returning();
    if (!run) throw new Error("expected run");
    const card = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: dm.id,
      author: { type: "agent", agentId: f.agent.id, runId: run.id, hop: 1 },
      body: "approval card",
    });
    return { dm, trigger, run, card };
  }

  test("notRunAfter avoids self-join and notRunAfterBatch checks a 10-item card in 1 query with exact parity", async () => {
    f = await setup();
    const { dm, trigger, run, card } = await seedRunAndCard();
    const otherCard = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: dm.id,
      author: { type: "agent", agentId: f.agent.id, runId: run.id, hop: 1 },
      body: "second card",
    });

    const base = Date.now() - 60_000;
    const insertApproval = async (
      idx: number,
      patch: Partial<typeof schema.approvals.$inferInsert> = {},
    ): Promise<typeof schema.approvals.$inferSelect> => {
      const [row] = await f.db
        .insert(schema.approvals)
        .values({
          orgId: f.org.id,
          runId: run.id,
          agentId: f.agent.id,
          channelId: dm.id,
          threadRootId: trigger.id,
          messageId: card.id,
          toolUseId: `tu_${idx}`,
          tool: "send_email",
          scope: "",
          params: { idx, to: `u${idx}@example.com` },
          actionHash: `h_${idx}`,
          title: `Send email ${idx}`,
          status: "approved",
          decidedByUserId: f.owner.id,
          decidedAt: new Date(base + 1_000 + idx),
          expiresAt: new Date(base + 120_000),
          createdAt: new Date(base + idx * 100),
          ...patch,
        })
        .returning();
      if (!row) throw new Error("expected approval");
      return row;
    };

    // #0: refused LATER (after #2..#9 were approved) -> blocks #2..#9
    const a0RefusedLate = await insertApproval(0, { status: "refused", decidedAt: new Date(base + 10_000) });
    // #1: expired even later -> still after #0, so #0 must win as earliest blocker
    const a1ExpiredLate = await insertApproval(1, {
      status: "expired",
      decidedAt: null,
      expiresAt: new Date(base + 15_000),
    });
    // #2: approved BEFORE #0 was refused -> blocked by #0
    const a2Blocked = await insertApproval(2, { decidedAt: new Date(base + 2_000) });
    // #3: approved AFTER #0 and #1 ended -> NOT blocked (decided knowing the refusal/expiry)
    const a3AfterRefusal = await insertApproval(3, { decidedAt: new Date(base + 20_000) });
    // #4: Google Doc edit -> stands on its own, never blocked
    const a4DocEdit = await insertApproval(4, {
      tool: "google_docs_edit",
      decidedAt: new Date(base + 2_500),
      preview: {
        target: { kind: "google_doc", title: "Spec", url: null, account: null },
        changes: [],
      },
    });
    // #5: approved ahead (runAt set) -> outside card ordering, never blocked
    const a5Ahead = await insertApproval(5, {
      runAt: new Date(base + 300_000),
      decidedAt: new Date(base + 2_600),
    });
    // #6..#9: more approved items before #0 was refused -> blocked by #0
    const a6Blocked = await insertApproval(6, { decidedAt: new Date(base + 3_000) });
    const a7Blocked = await insertApproval(7, { decidedAt: new Date(base + 3_100) });
    // #8: on a separate card where nothing was refused -> NOT blocked by card 1's #0
    const a8OtherCard = await insertApproval(8, { messageId: otherCard.id, decidedAt: new Date(base + 3_200) });
    // #9: refused BEFORE #10 was approved, on otherCard -> #10 is approved after, so not blocked;
    //     #11 approved before #9 expired -> blocked by #9 on otherCard.
    const a9OtherExpired = await insertApproval(9, {
      messageId: otherCard.id,
      status: "expired",
      decidedAt: null,
      expiresAt: new Date(base + 12_000),
      createdAt: new Date(base + 50),
    });
    const a10OtherBlocked = await insertApproval(10, {
      messageId: otherCard.id,
      decidedAt: new Date(base + 4_000),
      createdAt: new Date(base + 900),
    });

    const all = [
      a0RefusedLate,
      a1ExpiredLate,
      a2Blocked,
      a3AfterRefusal,
      a4DocEdit,
      a5Ahead,
      a6Blocked,
      a7Blocked,
      a8OtherCard,
      a9OtherExpired,
      a10OtherBlocked,
    ];

    // Verify single-call `notRunAfter` executes 1 single-table query with zero self-join
    const singleStmts = await statementsDuring(() => notRunAfter(f.db, a2Blocked));
    expect(singleStmts).toHaveLength(1);
    expect(singleStmts[0]).not.toMatch(/\bjoin\s+"?approvals"?\b/i);

    // Verify batch call executes exactly 1 SQL query for all items across both cards
    let batchResult!: Map<string, Awaited<ReturnType<typeof notRunAfter>>>;
    const batchStmts = await statementsDuring(async () => {
      batchResult = await notRunAfterBatch(f.db, all);
    });
    expect(batchStmts).toHaveLength(1);
    expect(batchStmts[0]).not.toMatch(/\bjoin\s+"?approvals"?\b/i);

    // Verify 100% exact parity between `notRunAfter` and `notRunAfterBatch` on every single item
    for (const item of all) {
      const single = await notRunAfter(f.db, item);
      const batched = batchResult.get(item.id) ?? null;
      expect(batched, item.toolUseId).toEqual(single);
    }
    expect(batchResult.get(a2Blocked.id)?.id).toBe(a0RefusedLate.id);
    expect(batchResult.get(a6Blocked.id)?.id).toBe(a0RefusedLate.id);
    expect(batchResult.get(a7Blocked.id)?.id).toBe(a0RefusedLate.id);
    expect(batchResult.get(a3AfterRefusal.id)).toBeUndefined();
    expect(batchResult.get(a4DocEdit.id)).toBeUndefined();
    expect(batchResult.get(a5Ahead.id)).toBeUndefined();
    expect(batchResult.get(a8OtherCard.id)?.id).toBe(a9OtherExpired.id);
    expect(batchResult.get(a10OtherBlocked.id)?.id).toBe(a9OtherExpired.id);

    // Zero eligible items -> 0 SQL queries
    const zeroStmts = await statementsDuring(() =>
      notRunAfterBatch(f.db, [a0RefusedLate, a1ExpiredLate, a4DocEdit, a5Ahead]),
    );
    expect(zeroStmts).toHaveLength(0);
  });

  test("sub-millisecond Postgres created_at ordering stays consistent with JS Date truncation", async () => {
    f = await setup();
    const { dm, trigger, run, card } = await seedRunAndCard();
    const id1 = Bun.randomUUIDv7();
    const id2 = Bun.randomUUIDv7();
    const decidedFirst = new Date("2026-12-29T10:00:01.000Z");
    const refusedLater = new Date("2026-12-29T10:00:05.000Z");
    const expires = new Date("2026-12-29T11:00:00.000Z");

    await f.db.insert(schema.approvals).values([
      {
        id: id1,
        orgId: f.org.id,
        runId: run.id,
        agentId: f.agent.id,
        channelId: dm.id,
        threadRootId: trigger.id,
        messageId: card.id,
        toolUseId: "tu_subms_1",
        tool: "send_email",
        scope: "",
        params: { n: 1 },
        actionHash: "h1",
        title: "First",
        status: "refused",
        decidedByUserId: f.owner.id,
        decidedAt: refusedLater,
        expiresAt: expires,
      },
      {
        id: id2,
        orgId: f.org.id,
        runId: run.id,
        agentId: f.agent.id,
        channelId: dm.id,
        threadRootId: trigger.id,
        messageId: card.id,
        toolUseId: "tu_subms_2",
        tool: "send_email",
        scope: "",
        params: { n: 2 },
        actionHash: "h2",
        title: "Second",
        status: "approved",
        decidedByUserId: f.owner.id,
        decidedAt: decidedFirst,
        expiresAt: expires,
      },
    ]);
    // Set microsecond-apart timestamps inside the same millisecond directly in Postgres.
    await f.db.execute(
      sql`update approvals set created_at = '2026-12-29 10:00:00.123456+00'::timestamptz where id = ${id1}::uuid`,
    );
    await f.db.execute(
      sql`update approvals set created_at = '2026-12-29 10:00:00.123789+00'::timestamptz where id = ${id2}::uuid`,
    );

    const [a2] = await f.db.select().from(schema.approvals).where(eq(schema.approvals.id, id2));
    if (!a2) throw new Error("expected a2");
    const single = await notRunAfter(f.db, a2);
    const batch = await notRunAfterBatch(f.db, [a2]);
    expect(single?.id).toBe(id1);
    expect(batch.get(id2)).toEqual(single ?? undefined);
  });
});

describe("executor: pending.calls batch resume, autoMove projection, and aloud.silent locale cache", () => {
  test("10-approval pause card resume batches approval/user/notRunAfter queries and preserves exact behavior", async () => {
    const executed: number[] = [];
    const mail: ToolSource = {
      name: "mail",
      tools: async () => [
        {
          name: "send_mail",
          description: "Send mail",
          scope: "",
          sensitive: true,
          inputSchema: { type: "object", properties: { idx: { type: "number" }, why: { type: "string" } } },
          execute: async (input) => {
            executed.push((input as { idx: number }).idx);
            return { content: "sent" };
          },
        },
      ],
    };

    f = await setup({
      toolSources: [mail],
      reply: (_req, call) => {
        if (call === 1) {
          return {
            chunks: ["Vou enviar os 10 e-mails."],
            toolUses: Array.from({ length: 10 }, (_, idx) => ({
              id: `toolu_mail_${idx}`,
              name: "send_mail",
              input: { idx, why: WHY },
            })),
          };
        }
        return { chunks: ["Entendido, nenhum e-mail foi enviado."] };
      },
    });

    await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
      body: "@dev manda os 10 e-mails",
    });
    await drainOutbox(f.db, f.handlers);

    const rows = await f.db
      .select()
      .from(schema.approvals)
      .orderBy(asc(schema.approvals.createdAt), asc(schema.approvals.id));
    expect(rows).toHaveLength(10);

    for (let i = 1; i < 10; i++) {
      await decideApproval({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, rows[i]?.id as string, {
        decision: "approve",
      });
    }
    await decideApproval({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, rows[0]?.id as string, {
      decision: "refuse",
    });

    const stmts = await statementsDuring(() => drainOutbox(f.db, f.handlers));

    // Exact functional outcome: none of the 9 later approvals ran, all 9 recorded notRunAfter pointing to rows[0].id
    expect(executed).toEqual([]);
    const after = await f.db
      .select()
      .from(schema.approvals)
      .orderBy(asc(schema.approvals.createdAt), asc(schema.approvals.id));
    for (let i = 1; i < 10; i++) {
      expect(after[i]?.executedAt).toBeNull();
      expect(after[i]?.result).toMatchObject({ isError: true, notRunAfter: rows[0]?.id });
    }
    const [run] = await f.db
      .select()
      .from(schema.agentRuns)
      .where(eq(schema.agentRuns.id, rows[0]?.runId as string));
    expect(run?.status).toBe("done");

    // Structural SQL invariants: zero self-joins, batched user & approval prefetch (not 10 per-call SELECTs)
    expect(stmts.filter((s) => /from approvals a\s+join approvals b/i.test(s))).toHaveLength(0);
    // Decider name lookup runs once via batched promptNames (not 10 sequential deciderName calls).
    const userSelects = stmts.filter((s) => /select .* from "users"/i.test(s));
    expect(userSelects.length).toBeLessThanOrEqual(2);
    // Pending approvals prefetch is a single IN query instead of 10 individual WHERE id = $1 reads.
    const singleApprovalByIdReads = stmts.filter((s) =>
      /select .* from "approvals" where "approvals"\."id" = \$1$/i.test(s),
    );
    expect(singleApprovalByIdReads).toHaveLength(0);
  });

  test("pending.calls resume batches mixed question, secret, and covering approval in exact loop order", async () => {
    const executed: string[] = [];
    const ops: ToolSource = {
      name: "ops",
      tools: async () => [
        {
          name: "deploy_app",
          description: "Deploy",
          scope: "",
          sensitive: true,
          inputSchema: { type: "object", properties: { env: { type: "string" }, why: { type: "string" } } },
          execute: async (input) => {
            executed.push((input as { env: string }).env);
            return { content: "deployed" };
          },
        },
      ],
    };

    f = await setup({
      toolSources: [ops],
      reply: () => ({ chunks: ["Tudo resolvido."] }),
    });

    const coverId = `u_cover_${crypto.randomUUID()}`;
    await f.db.insert(schema.users).values({
      id: coverId,
      name: "Bruno",
      email: `bruno_${crypto.randomUUID()}@example.com`,
      emailVerified: true,
    });
    const dm = await openDm(f.db, f.owner.id, f.org.id, { agentId: f.agent.id });
    const trigger = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: dm.id,
      author: { type: "person", userId: f.owner.id },
      body: "faz o deploy",
    });
    const [run] = await f.db
      .insert(schema.agentRuns)
      .values({
        orgId: f.org.id,
        agentId: f.agent.id,
        channelId: dm.id,
        threadRootId: trigger.id,
        triggerMessageId: trigger.id,
        trigger: "dm",
        hop: 1,
        status: "queued",
      })
      .returning();
    if (!run) throw new Error("expected run");

    const now = new Date();
    const expires = new Date(now.getTime() + 60_000);
    const [secretReq] = await f.db
      .insert(schema.secretRequests)
      .values({
        orgId: f.org.id,
        runId: run.id,
        agentId: f.agent.id,
        channelId: dm.id,
        toolUseId: "tu_secret",
        requestedForUserId: f.owner.id,
        name: "API_TOKEN",
        purpose: "Deploy token",
        targetKind: "env",
        publicKey: "pk",
        status: "declined",
        expiresAt: expires,
      })
      .returning();
    const [question] = await f.db
      .insert(schema.agentQuestions)
      .values({
        orgId: f.org.id,
        runId: run.id,
        agentId: f.agent.id,
        channelId: dm.id,
        toolUseId: "tu_question",
        text: "Qual ambiente?",
        status: "answered",
        answer: "staging",
        answeredByUserId: f.owner.id,
        answeredAt: now,
        expiresAt: expires,
      })
      .returning();
    const [approval] = await f.db
      .insert(schema.approvals)
      .values({
        orgId: f.org.id,
        runId: run.id,
        agentId: f.agent.id,
        channelId: dm.id,
        threadRootId: trigger.id,
        toolUseId: "tu_approval",
        tool: "deploy_app",
        scope: "",
        params: { env: "staging", why: WHY },
        actionHash: actionHash({
          tool: "deploy_app",
          scope: "",
          connectionId: null,
          params: { env: "staging", why: WHY },
        }),
        title: "Deploy staging",
        status: "approved",
        decidedByUserId: coverId,
        decidedForUserId: f.owner.id,
        decidedAt: now,
        expiresAt: expires,
      })
      .returning();
    if (!secretReq || !question || !approval) throw new Error("expected pending rows");

    await f.db
      .update(schema.agentRuns)
      .set({
        transcript: {
          system: [{ text: "system" }],
          messages: [
            { role: "user", content: "faz o deploy" },
            {
              role: "assistant",
              content: [
                { type: "tool_use", id: "tu_secret", name: "request_secret", input: {} },
                { type: "tool_use", id: "tu_question", name: "ask_user", input: {} },
                { type: "tool_use", id: "tu_approval", name: "deploy_app", input: { env: "staging", why: WHY } },
              ],
            },
          ],
          pending: {
            calls: [
              { toolUseId: "tu_secret", name: "request_secret", secretRequestId: secretReq.id },
              { toolUseId: "tu_question", name: "ask_user", questionId: question.id },
              { toolUseId: "tu_approval", name: "deploy_app", approvalId: approval.id },
            ],
          },
          postedUpTo: 0,
          postedCount: 0,
        },
      })
      .where(eq(schema.agentRuns.id, run.id));

    await executeRun(f.jobDeps, run.id, { finalAttempt: true });

    expect(executed).toEqual(["staging"]);
    // Steps recorded in exact pending.calls order (secret -> question -> approval tool_result)
    const steps = await f.db
      .select()
      .from(schema.agentRunSteps)
      .where(eq(schema.agentRunSteps.runId, run.id))
      .orderBy(asc(schema.agentRunSteps.seq));
    const toolResults = steps.filter((s) => s.kind === "tool_result").map((s) => s.data.toolUseId);
    expect(toolResults.slice(0, 2)).toEqual(["tu_secret", "tu_question"]);

    // Covering decider format matches deciderName ("Bruno (covering Ana)") and preserves decider order
    const reqJson = JSON.stringify(f.provider.calls[0]?.request.messages ?? []);
    expect(reqJson).toContain(`Decided by ${f.owner.name} and Bruno (covering ${f.owner.name})`);
  });

  test("autoMove projects scalar columns and transcriptKeys without selecting full TOASTed transcript", async () => {
    let releaseTool!: () => void;
    const toolDone = new Promise<void>((r) => {
      releaseTool = r;
    });
    const slowTool: ToolSource = {
      name: "slow",
      tools: async () => [
        {
          name: "long_step",
          description: "Long step",
          scope: "",
          inputSchema: { type: "object", properties: {} },
          execute: async () => {
            await toolDone;
            return { content: "ok" };
          },
        },
      ],
    };

    f = await setup({
      toolSources: [slowTool],
      reply: (_req, call) => {
        if (call === 1) return { chunks: [], toolUses: [{ id: "tu_1", name: "long_step", input: {} }] };
        return { chunks: ["Terminado."] };
      },
    });

    const dm = await openDm(f.db, f.owner.id, f.org.id, { agentId: f.agent.id });
    const trigger = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: dm.id,
      author: { type: "person", userId: f.owner.id },
      body: "faz um trabalho longo",
    });
    const [run] = await f.db
      .insert(schema.agentRuns)
      .values({
        orgId: f.org.id,
        agentId: f.agent.id,
        channelId: dm.id,
        threadRootId: trigger.id,
        triggerMessageId: trigger.id,
        trigger: "dm",
        hop: 1,
        status: "queued",
        transcript: largeTranscript(128 * 1024),
      })
      .returning();
    if (!run) throw new Error("expected run");

    setTimeout(() => releaseTool(), 180);
    const stmts = await statementsDuring(() =>
      executeRun(
        {
          ...f.jobDeps,
          workAutoAfterMs: 1,
          workAutoAfterCalls: 0,
          workAutoMinMs: 0,
          workTickMs: 25,
        },
        run.id,
        { finalAttempt: true },
      ),
    );

    const [after] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, run.id));
    expect(after?.workId).not.toBeNull();
    expect(after?.status).toBe("done");

    // Verify autoMove used the projected CASE + transcriptKeys SELECT and never ran a full-row SELECT * by id
    const autoMoveProjected = stmts.filter(
      (s) =>
        /^select /i.test(s) &&
        /from "agent_runs" where "agent_runs"\."id" = \$\d+$/i.test(s) &&
        /jsonb_to_record|jsonb_build_object/.test(s),
    );
    const fullRowById = stmts.filter(
      (s) =>
        /^select /i.test(s) &&
        /from "agent_runs" where "agent_runs"\."id" = \$\d+$/i.test(s) &&
        /"transcript"/.test(s) &&
        !/jsonb_to_record|jsonb_build_object/.test(s),
    );
    expect(autoMoveProjected.length).toBeGreaterThanOrEqual(1);
    expect(fullRowById).toHaveLength(0);
  });

  test("askerLocale uses caches.userLocales and skips users query when trigger.authorUserId is null", async () => {
    f = await setup({
      contextTools: true,
      quietMs: 80,
      judge: (kind) => (kind === "quick_ack" ? 1 : undefined),
      reply: () => ({
        before: new Promise((r) => setTimeout(r, 5_150)),
        chunks: ["Feito."],
      }),
    });

    // Case 1: warm caches.userLocales -> both quickAck and aloud.silent read locale from cache (0 users.locale DB queries)
    enableCaches(true);
    caches.userLocales.set(f.owner.id, "pt-BR");
    const dm = await openDm(f.db, f.owner.id, f.org.id, { agentId: f.agent.id });
    const ask = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: dm.id,
      author: { type: "person", userId: f.owner.id },
      body: "Monta uma planilha com as vendas da semana",
    });
    const [run1] = await f.db
      .insert(schema.agentRuns)
      .values({
        orgId: f.org.id,
        agentId: f.agent.id,
        channelId: dm.id,
        threadRootId: ask.id,
        triggerMessageId: ask.id,
        trigger: "dm",
        hop: 1,
        status: "queued",
      })
      .returning();
    if (!run1) throw new Error("expected run1");

    const stmtsCached = await statementsDuring(() =>
      executeRun({ ...f.jobDeps, quickAck: true }, run1.id, { finalAttempt: true }),
    );
    const localeSelectsCached = stmtsCached.filter((s) =>
      /select "locale" from "users" where "users"\."id" = \$1/i.test(s),
    );
    expect(localeSelectsCached).toHaveLength(0);
    // Verify silence line was actually posted (meaning aloud.silent fired and resolved locale via cache)
    const run1Msgs = await f.db.select().from(schema.messages).where(eq(schema.messages.channelId, dm.id));
    expect(run1Msgs.some((m) => m.meta.sayNow !== undefined)).toBe(true);

    // Case 2: person message with authorUserId = null -> aloud.silent fires without querying users with ""
    const [orphanMsg] = await f.db
      .insert(schema.messages)
      .values({
        orgId: f.org.id,
        channelId: dm.id,
        authorType: "person",
        authorUserId: null,
        body: "Monta uma planilha com as vendas do mês",
      })
      .returning();
    if (!orphanMsg) throw new Error("expected orphanMsg");
    const [run2] = await f.db
      .insert(schema.agentRuns)
      .values({
        orgId: f.org.id,
        agentId: f.agent.id,
        channelId: dm.id,
        threadRootId: orphanMsg.id,
        triggerMessageId: orphanMsg.id,
        trigger: "dm",
        hop: 1,
        status: "queued",
      })
      .returning();
    if (!run2) throw new Error("expected run2");

    const stmtsNullAuthor = await statementsDuring(() =>
      executeRun({ ...f.jobDeps, quickAck: true }, run2.id, { finalAttempt: true }),
    );
    const localeSelectsNull = stmtsNullAuthor.filter((s) =>
      /select "locale" from "users" where "users"\."id" = \$1/i.test(s),
    );
    expect(localeSelectsNull).toHaveLength(0);
  });
});

describe("spoken-narration: .unref() and dropSilence() on speak() and messageRead()", () => {
  test("unrefs both silence and opening timers and clears silence immediately on speak() and messageRead()", async () => {
    const origSetTimeout = globalThis.setTimeout;
    const origClearTimeout = globalThis.clearTimeout;
    const active = new Map<unknown, { delay: number; unrefd: boolean }>();

    (globalThis as unknown as Record<string, unknown>).setTimeout = (fn: (...args: unknown[]) => void, delay = 0) => {
      const handle = origSetTimeout(fn, delay);
      const rec = { delay, unrefd: false };
      active.set(handle, rec);
      const origUnref = (handle as unknown as { unref?: () => unknown }).unref?.bind(handle);
      (handle as unknown as { unref?: () => unknown }).unref = () => {
        rec.unrefd = true;
        return origUnref?.();
      };
      return handle;
    };
    (globalThis as unknown as Record<string, unknown>).clearTimeout = (handle: unknown) => {
      active.delete(handle);
      return origClearTimeout(handle as ReturnType<typeof setTimeout>);
    };

    const instances: ReturnType<typeof createSpokenNarration>[] = [];
    try {
      for (let i = 0; i < 1000; i++) {
        let text = "Vou rodar os testes agora.";
        const s = createSpokenNarration({
          since: Date.now(),
          holdMs: 3_000,
          silenceMs: 15_000,
          skip: false,
          words: () => ({ text, from: 0, to: text.length }),
          say: async () => true,
          silent: async () => "Já estou vendo.",
        });
        if (i % 2 === 0) {
          s.callStarts();
        } else {
          text = "";
          s.messageRead();
        }
        instances.push(s);
      }

      // Every silence timer (15s) was immediately cleared on callStarts() or messageRead() — 0 remain armed.
      const armedSilenceTimers = [...active.values()].filter((t) => t.delay >= 10_000);
      expect(armedSilenceTimers).toHaveLength(0);
      // Only the 500 opening hold timers remain, and ALL of them are unref'd (0 ref'd timers).
      expect(active.size).toBe(500);
      expect([...active.values()].filter((t) => !t.unrefd)).toHaveLength(0);

      for (const s of instances) await s.end();
      expect(active.size).toBe(0);
    } finally {
      globalThis.setTimeout = origSetTimeout;
      globalThis.clearTimeout = origClearTimeout;
    }
  });

  test("narrated() also clears silence timer immediately and preserves silence firing when nothing is spoken", async () => {
    const origSetTimeout = globalThis.setTimeout;
    const origClearTimeout = globalThis.clearTimeout;
    const active = new Map<unknown, { delay: number; unrefd: boolean }>();

    (globalThis as unknown as Record<string, unknown>).setTimeout = (fn: (...args: unknown[]) => void, delay = 0) => {
      const handle = origSetTimeout(fn, delay);
      const rec = { delay, unrefd: false };
      active.set(handle, rec);
      const origUnref = (handle as unknown as { unref?: () => unknown }).unref?.bind(handle);
      (handle as unknown as { unref?: () => unknown }).unref = () => {
        rec.unrefd = true;
        return origUnref?.();
      };
      return handle;
    };
    (globalThis as unknown as Record<string, unknown>).clearTimeout = (handle: unknown) => {
      active.delete(handle);
      return origClearTimeout(handle as ReturnType<typeof setTimeout>);
    };

    try {
      const s1 = createSpokenNarration({
        since: Date.now(),
        holdMs: 3_000,
        silenceMs: 15_000,
        skip: false,
        words: () => ({ text: "", from: 0, to: 0 }),
        say: async () => true,
        silent: async () => "Já estou vendo.",
      });
      expect(active.size).toBe(1);
      expect([...active.values()][0]?.unrefd).toBe(true);
      await s1.narrated("Vou buscar os dados agora.");
      expect([...active.values()].filter((t) => t.delay >= 10_000)).toHaveLength(0);
      await s1.end();
      expect(active.size).toBe(0);

      // Silence still fires normally when nothing is spoken or read
      const said: string[] = [];
      const s2 = createSpokenNarration({
        since: 0,
        holdMs: 60_000,
        silenceMs: 10,
        skip: false,
        words: () => ({ text: "", from: 0, to: 0 }),
        say: async (text) => said.push(text) > 0,
        silent: async () => "Já vou ver.",
      });
      await new Promise((r) => origSetTimeout(r, 35));
      await s2.end();
      expect(said).toEqual(["Já vou ver."]);
    } finally {
      globalThis.setTimeout = origSetTimeout;
      globalThis.clearTimeout = origClearTimeout;
    }
  });
});

describe("say-now: projected FOR UPDATE, single messages scan, guarded answerOwed, and single-pass sayNowApplies", () => {
  test("sayOnTheWay avoids full TOAST read, scans sayNow messages once, and skips UPDATE agent_runs when answerOwed is already true", async () => {
    f = await setup({ sayNow: true });
    const dm = await openDm(f.db, f.owner.id, f.org.id, { agentId: f.agent.id });
    const trigger = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: dm.id,
      author: { type: "person", userId: f.owner.id },
      body: "monta o relatório",
    });
    const [run] = await f.db
      .insert(schema.agentRuns)
      .values({
        orgId: f.org.id,
        agentId: f.agent.id,
        channelId: dm.id,
        threadRootId: trigger.id,
        triggerMessageId: trigger.id,
        trigger: "dm",
        hop: 1,
        status: "running",
        startedAt: new Date(),
        transcript: largeTranscript(128 * 1024, { harnessTried: ["WebFetch(https://example.com)"] }),
      })
      .returning();
    if (!run) throw new Error("expected run");

    // Call 1 (opening): answerOwed is unset -> 1 UPDATE agent_runs, 1 sayNow scan, 0 full-transcript SELECTs
    let openOutcome!: Awaited<ReturnType<typeof sayOnTheWay>>;
    const openStmts = await statementsDuring(async () => {
      openOutcome = await sayOnTheWay({ db: f.db, pubsub: f.pubsub }, run, "Bora! Vou montar o relatório.");
    });
    expect(openOutcome.kind).toBe("posted");
    expect(openStmts.filter((s) => /sayNow/i.test(s) && /^select /i.test(s))).toHaveLength(1);
    expect(openStmts.filter((s) => /^update "agent_runs"/i.test(s))).toHaveLength(1);
    expect(
      openStmts.filter(
        (s) => /from "agent_runs"/i.test(s) && /"transcript"/.test(s) && !/jsonb_to_record|jsonb_build_object/.test(s),
      ),
    ).toHaveLength(0);

    // harnessTried projected accurately -> readOutside propagated onto posted message
    const [openingMsg] = await f.db
      .select()
      .from(schema.messages)
      .where(eq(schema.messages.id, openOutcome.kind === "posted" ? openOutcome.said.messageId : ""));
    expect(openingMsg?.meta.readOutside).toBe(true);

    // Call 2 (mid-work answer 1): answerOwed is ALREADY true -> 0 UPDATE agent_runs, 1 sayNow scan, 0 full-transcript SELECTs
    const mid1 = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: dm.id,
      author: { type: "person", userId: f.owner.id },
      body: "qual a capital da Austrália?",
    });
    let ans1!: Awaited<ReturnType<typeof sayOnTheWay>>;
    const ans1Stmts = await statementsDuring(async () => {
      ans1 = await sayOnTheWay({ db: f.db, pubsub: f.pubsub }, run, "Camberra.");
    });
    expect(ans1.kind).toBe("posted");
    if (ans1.kind === "posted") expect(ans1.line).toBe("answer");
    expect(ans1Stmts.filter((s) => /sayNow/i.test(s) && /^select /i.test(s))).toHaveLength(1);
    expect(ans1Stmts.filter((s) => /^update "agent_runs"/i.test(s))).toHaveLength(0);
    expect(
      ans1Stmts.filter(
        (s) => /from "agent_runs"/i.test(s) && /"transcript"/.test(s) && !/jsonb_to_record|jsonb_build_object/.test(s),
      ),
    ).toHaveLength(0);

    // Duplicate call without a new person message -> "already" returning the newest body ("Camberra.")
    const dup = await sayOnTheWay({ db: f.db, pubsub: f.pubsub }, run, "Camberra de novo.");
    expect(dup).toEqual({ kind: "already", body: "Camberra." });

    // Call 3 (mid-work answer 2) through the say_now tool -> runOf(ctx) ALSO projects transcriptKeys (0 full-transcript reads)
    await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: dm.id,
      author: { type: "person", userId: f.owner.id },
      body: "e a do Canadá?",
    });
    const ctx: ToolContext = {
      db: f.db,
      orgId: run.orgId,
      agentId: run.agentId,
      runId: run.id,
      channelId: run.channelId,
      threadRootId: run.threadRootId,
      triggerMessageId: run.triggerMessageId,
    };
    const [tool] = await createSayNowToolSource({ pubsub: f.pubsub }).tools(ctx);
    if (!tool) throw new Error("expected say_now tool");
    let toolOut!: Awaited<ReturnType<typeof tool.execute>>;
    const toolStmts = await statementsDuring(async () => {
      toolOut = await tool.execute({ text: "Ottawa." }, ctx);
    });
    expect(toolOut.isError).toBeFalsy();
    expect(toolOut.content).toStartWith("Posted.");
    expect(toolStmts.filter((s) => /^update "agent_runs"/i.test(s))).toHaveLength(0);
    expect(
      toolStmts.filter(
        (s) => /from "agent_runs"/i.test(s) && /"transcript"/.test(s) && !/jsonb_to_record|jsonb_build_object/.test(s),
      ),
    ).toHaveLength(0);

    // Verify stored answer metadata and answerOwed remained true
    const sayNowMsgs = (await f.db.select().from(schema.messages).orderBy(asc(schema.messages.createdAt))).filter(
      (m) => m.meta.sayNow !== undefined,
    );
    expect(sayNowMsgs.map((m) => m.body)).toEqual(["Bora! Vou montar o relatório.", "Camberra.", "Ottawa."]);
    expect(sayNowMsgs[1]?.meta.sayNow).toEqual({ runId: run.id, answers: mid1.id });
    const [finalRun] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, run.id));
    expect((finalRun?.transcript as { answerOwed?: boolean } | null)?.answerOwed).toBe(true);
  });

  test("sayNowApplies / sayNowConversation executes a single channel lookup in task rooms, agents DMs, and mission threads", async () => {
    f = await setup({ sayNow: true });
    enableCaches(false);

    // 1. Task room (person run)
    const task = await createIssue({ db: f.db, pubsub: f.pubsub }, { type: "person", userId: f.owner.id }, f.org.id, {
      title: "Relatório mensal",
      description: "Montar relatório mensal",
    });
    await askAgentToImplement({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, task.id, f.agent.id);
    const [taskRun] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.issueId, task.id));
    if (!taskRun) throw new Error("expected task run");

    let appliesTask = false;
    const taskStmts = await statementsDuring(async () => {
      appliesTask = await sayNowApplies(f.db, taskRun);
    });
    expect(appliesTask).toBe(true);
    expect(await movableRun(f.db, taskRun)).toBe(false);
    expect(await inTaskRoom(f.db, taskRun)).toBe(true);
    expect(await sayNowConversation(f.db, taskRun)).toBe(true);
    // Single pass: only 1 channels query (down from 2 when movableRun + inTaskRoom ran sequentially)
    expect(taskStmts.filter((s) => /from "channels"/i.test(s))).toHaveLength(1);

    // 2. Agents-only DM (non-eligible)
    const qa = await createAgent(
      f.db,
      f.owner.id,
      f.org.id,
      { name: "QA", handle: "qa", role: "Testes", credentialId: f.credential.id },
      { model: "claude-sonnet-5-5" },
    );
    const agentsDm = await openAgentDm(f.db, f.org.id, f.agent.id, qa.id);
    const agentMsg = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: agentsDm.id,
      author: { type: "agent", agentId: qa.id, runId: null, hop: 1, stretchId: null },
      body: "oi",
    });
    const [agentDmRun] = await f.db
      .insert(schema.agentRuns)
      .values({
        orgId: f.org.id,
        agentId: f.agent.id,
        channelId: agentsDm.id,
        threadRootId: agentMsg.id,
        triggerMessageId: agentMsg.id,
        trigger: "mention",
        hop: 2,
        status: "running",
      })
      .returning();
    if (!agentDmRun) throw new Error("expected agentDmRun");

    let appliesAgentsDm = true;
    const agentsDmStmts = await statementsDuring(async () => {
      appliesAgentsDm = await sayNowApplies(f.db, agentDmRun);
    });
    expect(appliesAgentsDm).toBe(false);
    expect(agentsDmStmts.filter((s) => /from "channels"/i.test(s))).toHaveLength(1);

    // 3. Mission thread (non-eligible)
    const missionRoot = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "person", userId: f.owner.id },
      body: "Migrar o login",
    });
    await f.db.insert(schema.missions).values({
      orgId: f.org.id,
      agentId: f.agent.id,
      channelId: f.general.id,
      threadRootId: missionRoot.id,
      ownerId: f.owner.id,
      title: "Migrar o login",
      goal: "Trocar sessão",
      status: "active",
      brain: "model",
      mainSessionId: crypto.randomUUID(),
    });
    const missionReply = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      threadId: missionRoot.id,
      author: { type: "person", userId: f.owner.id },
      body: "segue",
    });
    const [missionRun] = await f.db
      .insert(schema.agentRuns)
      .values({
        orgId: f.org.id,
        agentId: f.agent.id,
        channelId: f.general.id,
        threadRootId: missionRoot.id,
        triggerMessageId: missionReply.id,
        trigger: "mention",
        hop: 1,
        status: "running",
      })
      .returning();
    if (!missionRun) throw new Error("expected missionRun");

    let appliesMission = true;
    const missionStmts = await statementsDuring(async () => {
      appliesMission = await sayNowApplies(f.db, missionRun);
    });
    expect(appliesMission).toBe(false);
    expect(missionStmts.filter((s) => /from "channels"/i.test(s))).toHaveLength(1);
    expect(missionStmts.filter((s) => /from "missions"/i.test(s))).toHaveLength(1);
  });
});
