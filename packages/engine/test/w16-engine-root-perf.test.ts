import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { and, eq, schema, sql } from "@dougbot/db";
import { createTestDatabase, statementsDuring } from "@dougbot/db/testing";
import type { AnswerCard } from "@dougbot/ui/answer/cards";
import {
  answerPicture,
  answerScrollTest,
  createFileArtifact,
  createLocalAppsToolSource,
  createOrganization,
  createScrollTest,
  fileTwinLoopIncidents,
  forgetAnswerPictures,
  getCouncilBoard,
  getSeparateOperation,
  insertMessage,
  listPins,
  listScrollTests,
  memberPasswordLink,
  moveToBackground,
  namesFence,
  openPersonAgentDm,
  pinMessage,
  postPersonMessage,
  RIGHT_HAND,
  revokeScrollTest,
  sayTeamHello,
  summarizeScrollAnswers,
  syncLocalAppFromArtifact,
  updateArtifact,
} from "../src";
import { TWIN_LOOP_INCIDENT_KEY } from "../src/ai-governance/incidents";
import { TWIN_LOOP_KEY } from "../src/audit-chain";
import { lastPageHere } from "../src/browser/last-page";
import { firstTaskBlock, postFirstTask } from "../src/right-hand-welcome";
import { fold } from "../src/separate-operation";
import { workStatusReply } from "../src/work-status";
import { addMember, addUser, type Fixture, SECRET, setup } from "./fixtures";
import { pairMachine } from "./machine-fixtures";

setDefaultTimeout(30_000);

let activeFixture: Fixture | undefined;
let rawClose: (() => Promise<void>) | undefined;

afterEach(async () => {
  forgetAnswerPictures();
  const current = activeFixture;
  activeFixture = undefined;
  await current?.close();
  const close = rawClose;
  rawClose = undefined;
  await close?.();
});

async function setupTracked(opts?: Parameters<typeof setup>[0]): Promise<Fixture> {
  const fx = await setup(opts);
  activeFixture = fx;
  return fx;
}

function must<T>(value: T | null | undefined, label = "value"): T {
  if (value === null || value === undefined) throw new Error(`Expected ${label}`);
  return value;
}

async function ensureMonthlyPartitions(db: Fixture["db"], monthsBack = 12, monthsAhead = 2) {
  const now = new Date();
  const baseYear = now.getUTCFullYear();
  const baseMonth = now.getUTCMonth();
  for (let offset = -monthsBack; offset <= monthsAhead; offset++) {
    const start = new Date(Date.UTC(baseYear, baseMonth + offset, 1));
    const end = new Date(Date.UTC(baseYear, baseMonth + offset + 1, 1));
    const name = `messages_${start.getUTCFullYear()}_${String(start.getUTCMonth() + 1).padStart(2, "0")}`;
    await db.execute(
      sql.raw(
        `CREATE TABLE IF NOT EXISTS "${name}" PARTITION OF "messages" FOR VALUES FROM ('${start.toISOString()}') TO ('${end.toISOString()}')`,
      ),
    );
  }
}

describe("1. separate-operation.ts: ASCII fold, indexed foreignTo, merged namesOf, parallel getSeparateOperation", () => {
  test("fold ASCII fast-path matches Unicode normalization and namesFence catches single + multi-word names in 4 SQL queries", async () => {
    for (const [input, expected] of [
      ["", "  "],
      ["   ", "  "],
      ["Hello, World! 123", " hello world 123 "],
      ["foo---bar_baz", " foo bar baz "],
      ["Ação & Promoção — São Paulo (2026)", " acao promocao sao paulo 2026 "],
    ] as const) {
      expect(fold(input)).toBe(expected);
    }

    const fx = await setupTracked();
    const second = (await createOrganization(fx.db, fx.owner.id, { name: "Beta Corp", context: "Beta" })).organization;
    await fx.db
      .insert(schema.organizationSettings)
      .values({ orgId: second.id, separateOperation: true, keptNames: ["FG", "Projeto Orion"] })
      .onConflictDoUpdate({
        target: schema.organizationSettings.orgId,
        set: { separateOperation: true, keptNames: ["FG", "Projeto Orion"] },
      });
    await fx.db.insert(schema.contextItems).values([
      {
        orgId: second.id,
        kind: "entity_profile",
        scopeType: "org",
        title: "Delta Labs (client)",
        content: "Big profile body",
        reach: "here",
        status: "active",
      },
      {
        orgId: second.id,
        kind: "fact",
        scopeType: "org",
        title: "Local fact",
        content: "Reunião com cliente Estrela Azul sobre o plano anual.",
        reach: "here",
        status: "active",
      },
    ]);

    let fence: Awaited<ReturnType<typeof namesFence>> | undefined;
    const stmts = await statementsDuring(async () => {
      fence = await namesFence(fx.db, [fx.org.id, second.id]);
    });
    const resolvedFence = must(fence, "fence");
    // 4 parallel queries (orgs, merged context_items, members, agents) instead of 5 sequential ones.
    expect(stmts).toHaveLength(4);
    expect(stmts.filter((s) => s.includes('"context_items"'))).toHaveLength(1);

    expect(resolvedFence.foreignTo("Prepare weekly summary for FG team", fx.org.id)).toBe(true);
    expect(resolvedFence.foreignTo("Review Projeto Orion milestones", fx.org.id)).toBe(true);
    expect(resolvedFence.foreignTo("Update Delta Labs billing", fx.org.id)).toBe(true);
    expect(resolvedFence.foreignTo("Call Estrela Azul tomorrow", fx.org.id)).toBe(true);
    expect(resolvedFence.foreignTo("Review Projeto unrelated milestones", fx.org.id)).toBe(false);
    expect(resolvedFence.foreignTo("Keep replies concise and direct", fx.org.id)).toBe(false);
    // Own names are known inside second.id.
    expect(resolvedFence.foreignTo("Review Projeto Orion milestones", second.id)).toBe(false);
    // Repeated check hits cache identically.
    expect(resolvedFence.foreignTo("Review Projeto Orion milestones", fx.org.id)).toBe(true);

    const view = await getSeparateOperation(fx.db, fx.owner.id, second.id);
    expect(view).toMatchObject({ on: true, names: ["FG", "Projeto Orion"], canEdit: true, sharedSignIns: [] });
  });
});

describe("2. browser/last-page.ts: UNION cand_runs CTE + tool_call-driven lookup", () => {
  test("finds latest browser_* page across runs, ignores computer/error/profile mismatches, and skips non-browser results", async () => {
    const fx = await setupTracked();
    const now = Date.now();
    const oldRunId = Bun.randomUUIDv7();
    const recentRunId = Bun.randomUUIDv7();
    const currentRunId = Bun.randomUUIDv7();
    await fx.db.insert(schema.agentRuns).values([
      {
        id: oldRunId,
        orgId: fx.org.id,
        agentId: fx.agent.id,
        channelId: fx.general.id,
        threadRootId: Bun.randomUUIDv7(),
        triggerMessageId: Bun.randomUUIDv7(),
        trigger: "mention",
        hop: 0,
        status: "done",
        createdAt: new Date(now - 48 * 3600_000),
      },
      {
        id: recentRunId,
        orgId: fx.org.id,
        agentId: fx.agent.id,
        channelId: fx.general.id,
        threadRootId: Bun.randomUUIDv7(),
        triggerMessageId: Bun.randomUUIDv7(),
        trigger: "mention",
        hop: 0,
        status: "done",
        createdAt: new Date(now - 2 * 3600_000),
      },
      {
        id: currentRunId,
        orgId: fx.org.id,
        agentId: fx.agent.id,
        channelId: fx.general.id,
        threadRootId: Bun.randomUUIDv7(),
        triggerMessageId: Bun.randomUUIDv7(),
        trigger: "mention",
        hop: 0,
        status: "running",
        createdAt: new Date(now - 60_000),
      },
    ]);

    const t1 = new Date(now - 3600_000);
    const t2 = new Date(now - 1800_000);
    const t3 = new Date(now - 900_000);
    await fx.db.insert(schema.agentRunSteps).values([
      // Non-browser heavy step in current run (must not interfere).
      {
        orgId: fx.org.id,
        runId: currentRunId,
        seq: 1,
        kind: "tool_call",
        data: { name: "web_fetch", toolUseId: "tu-web", input: { url: "https://noise.example" } },
        createdAt: t3,
      },
      {
        orgId: fx.org.id,
        runId: currentRunId,
        seq: 2,
        kind: "tool_result",
        data: {
          name: "web_fetch",
          toolUseId: "tu-web",
          data: { url: "https://noise.example", body: "x".repeat(40_000) },
        },
        createdAt: t3,
      },
      // Valid browser_open in recentRunId.
      {
        orgId: fx.org.id,
        runId: recentRunId,
        seq: 1,
        kind: "tool_call",
        data: { name: "browser_open", toolUseId: "tu-ok", input: { url: "https://ok.example/dash" } },
        createdAt: t1,
      },
      {
        orgId: fx.org.id,
        runId: recentRunId,
        seq: 2,
        kind: "tool_result",
        data: { name: "browser_open", toolUseId: "tu-ok", data: { url: "https://ok.example/dash" } },
        createdAt: t1,
      },
      // Later browser_open on another computer: must be ignored.
      {
        orgId: fx.org.id,
        runId: recentRunId,
        seq: 3,
        kind: "tool_call",
        data: {
          name: "browser_open",
          toolUseId: "tu-comp",
          input: { url: "https://other.example", computer: "Mac" },
        },
        createdAt: t2,
      },
      {
        orgId: fx.org.id,
        runId: recentRunId,
        seq: 4,
        kind: "tool_result",
        data: { name: "browser_open", toolUseId: "tu-comp", data: { url: "https://other.example" } },
        createdAt: t2,
      },
    ]);

    const ctx = {
      db: fx.db,
      orgId: fx.org.id,
      agentId: fx.agent.id,
      runId: currentRunId,
      channelId: fx.general.id,
      threadRootId: "",
      triggerMessageId: "",
    };
    const url = await lastPageHere(ctx, null, now);
    expect(url).toBe("https://ok.example/dash");

    // Current run started >24h ago still matches via the UNION branch on r.id = ctx.runId.
    await fx.db.insert(schema.agentRunSteps).values([
      {
        orgId: fx.org.id,
        runId: oldRunId,
        seq: 1,
        kind: "tool_call",
        data: { name: "browser_open", toolUseId: "tu-old-cur", input: { url: "https://current.example/p" } },
        createdAt: t3,
      },
      {
        orgId: fx.org.id,
        runId: oldRunId,
        seq: 2,
        kind: "tool_result",
        data: { name: "browser_open", toolUseId: "tu-old-cur", data: { url: "https://current.example/p" } },
        createdAt: t3,
      },
    ]);
    expect(await lastPageHere({ ...ctx, runId: oldRunId }, null, now)).toBe("https://current.example/p");
  });
});

describe("3. pins.ts: VALUES join with partition bounds and message reuse in pinMessage", () => {
  test("listPins uses VALUES join with channel_id + static created_at bounds and pinMessage skips re-reading messages", async () => {
    const fx = await setupTracked();
    await ensureMonthlyPartitions(fx.db, 6, 2);

    const m1 = await postPersonMessage({ db: fx.db, pubsub: fx.pubsub }, fx.owner.id, fx.org.id, fx.general.id, {
      body: "First pin",
    });
    const m2 = await postPersonMessage({ db: fx.db, pubsub: fx.pubsub }, fx.owner.id, fx.org.id, fx.general.id, {
      body: "Second pin",
    });
    const m3 = await postPersonMessage({ db: fx.db, pubsub: fx.pubsub }, fx.owner.id, fx.org.id, fx.general.id, {
      body: "Deleted pin",
    });

    // pinMessage should not run a second SELECT on messages after requireMessageIn.
    const pinStmts = await statementsDuring(() =>
      pinMessage({ db: fx.db }, fx.owner.id, fx.org.id, fx.general.id, m1.id),
    );
    const messageSelects = pinStmts.filter((s) => /select\b[\s\S]*\bfrom\s+"messages"/i.test(s));
    expect(messageSelects).toHaveLength(1);

    // Idempotent re-pin also reuses the already-loaded message.
    const repinStmts = await statementsDuring(() =>
      pinMessage({ db: fx.db }, fx.owner.id, fx.org.id, fx.general.id, m1.id),
    );
    expect(repinStmts.filter((s) => /select\b[\s\S]*\bfrom\s+"messages"/i.test(s))).toHaveLength(1);

    await pinMessage({ db: fx.db }, fx.owner.id, fx.org.id, fx.general.id, m2.id);
    await pinMessage({ db: fx.db }, fx.owner.id, fx.org.id, fx.general.id, m3.id);
    await fx.db.update(schema.messages).set({ deletedAt: new Date() }).where(eq(schema.messages.id, m3.id));

    let listed: Awaited<ReturnType<typeof listPins>> = [];
    const listStmts = await statementsDuring(async () => {
      listed = await listPins(fx.db, fx.owner.id, fx.org.id, fx.general.id);
    });
    expect(listed.map((p) => p.messageId)).toEqual([m2.id, m1.id]);
    const msgQuery = listStmts.find((s) => /\(values\b/i.test(s) && s.includes('"messages"'));
    expect(msgQuery).toBeDefined();
    expect(msgQuery).toContain('"channel_id"');
    expect(msgQuery).toContain('"created_at" >=');
    expect(msgQuery).toContain('"created_at" <');
  });
});

describe("4. local-apps/tools.ts & sync.ts: metadata-only projection avoids TOAST html fetch", () => {
  test("read_app summary/errors/scan, write_app, and no-op syncLocalAppFromArtifact never fetch local_app_versions.html", async () => {
    const fx = await setupTracked();
    const trigger = await postPersonMessage({ db: fx.db, pubsub: fx.pubsub }, fx.owner.id, fx.org.id, fx.general.id, {
      body: "build app",
    });
    const [run] = await fx.db
      .insert(schema.agentRuns)
      .values({
        orgId: fx.org.id,
        agentId: fx.agent.id,
        channelId: fx.general.id,
        threadRootId: trigger.id,
        triggerMessageId: trigger.id,
        trigger: "mention",
        hop: 0,
        status: "running",
      })
      .returning();
    const ctx = {
      db: fx.db,
      orgId: fx.org.id,
      agentId: fx.agent.id,
      channelId: fx.general.id,
      runId: must(run, "run").id,
      threadRootId: trigger.id,
      triggerMessageId: trigger.id,
    };
    const tools = new Map(
      (await createLocalAppsToolSource({ artifacts: fx.artifactDeps }).tools(ctx)).map((t) => [t.name, t]),
    );
    const createTool = must(tools.get("create_app"), "create_app");
    const readTool = must(tools.get("read_app"), "read_app");
    const writeTool = must(tools.get("write_app"), "write_app");

    const bigHtml = `<!doctype html><html><body><h1>Tracker</h1><p>${"a".repeat(20_000)}</p></body></html>`;
    const created = await createTool.execute({ name: "Tracker", html: bigHtml }, ctx);
    expect(created.isError).toBeUndefined();
    const { appId, artifactId } = created.data as { appId: string; artifactId: string };

    const selectsHtml = (stmts: string[]) =>
      stmts.filter(
        (s) =>
          s.includes('"local_app_versions"') &&
          /^select\b/i.test(s.trim()) &&
          /\b"html"\b/.test(s.slice(0, s.toLowerCase().indexOf(" from "))),
      );

    for (const part of ["summary", "errors", "scan"] as const) {
      let out: Awaited<ReturnType<typeof readTool.execute>> | undefined;
      const stmts = await statementsDuring(async () => {
        out = await readTool.execute({ appId, part }, ctx);
      });
      expect(must(out, "read_app output").isError).toBeUndefined();
      expect(selectsHtml(stmts)).toEqual([]);
    }

    // write_app overwrites HTML without reading latest.html from local_app_versions.
    const nextHtml = `<!doctype html><html><body><h1>Tracker v2</h1><p>${"b".repeat(20_000)}</p></body></html>`;
    const writeStmts = await statementsDuring(() => writeTool.execute({ appId, html: nextHtml, baseRev: 1 }, ctx));
    expect(selectsHtml(writeStmts)).toEqual([]);

    // No-op sync with identical HTML matches sha256 without reading local_app_versions.html.
    const syncStmts = await statementsDuring(async () => {
      const changed = await syncLocalAppFromArtifact(fx.db, undefined, fx.org.id, artifactId, 3, {
        kind: "html",
        html: nextHtml,
        uses: ["state"],
      });
      expect(changed).toBe(false);
    });
    expect(selectsHtml(syncStmts)).toEqual([]);

    // Removing a dougbot-uses marker in HTML still resets uses when prior.uses was non-empty.
    const saved2 = await createTool.execute(
      { name: "Marked", html: '<!-- dougbot-uses:["state"] --><html><body>hi</body></html>' },
      ctx,
    );
    const { appId: markedAppId, artifactId: markedArtId } = saved2.data as { appId: string; artifactId: string };
    await updateArtifact(
      fx.artifactDeps,
      { type: "agent", agentId: ctx.agentId, channelId: ctx.channelId, threadId: ctx.threadRootId },
      fx.org.id,
      markedArtId,
      {
        baseVersion: 1,
        content: { kind: "html", html: "<html><body>no marker</body></html>" },
      },
    );
    const [latestRev] = await fx.db
      .select({ uses: schema.localAppVersions.uses })
      .from(schema.localAppVersions)
      .where(eq(schema.localAppVersions.appId, markedAppId))
      .orderBy(sql`${schema.localAppVersions.rev} desc`)
      .limit(1);
    expect(latestRev?.uses).toEqual([]);
  });
});

describe("5. scroll-tests.ts: batched CTE aggregate in listScrollTests", () => {
  test("matches summarizeScrollAnswers across edge cases (0 answers, odd/even .5 median, unknown seen) in 2 SQL queries", async () => {
    const fx = await setupTracked();
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
    const art = await createFileArtifact(fx.artifactDeps, { type: "person", userId: fx.owner.id }, fx.org.id, {
      title: "hero.png",
      name: "hero.png",
      contentType: "image/png",
      channelId: fx.general.id,
      bytes: png,
    });
    const deps = { db: fx.db, blobs: fx.artifactDeps.blobs, secret: SECRET, publicUrl: "https://app.example" };
    const created = [];
    for (let i = 0; i < 6; i++) {
      created.push(await createScrollTest(deps, fx.owner.id, fx.org.id, art.id, { offer: `Offer ${i}` }));
    }

    const tEmpty = must(created[0], "tEmpty");
    const tOdd = must(created[1], "tOdd");
    const tEvenHalf = must(created[2], "tEvenHalf");
    const tNullDwell = must(created[3], "tNullDwell");
    const tWeirdSeen = must(created[4], "tWeirdSeen");

    const testRows = await fx.db.select().from(schema.scrollTests).where(eq(schema.scrollTests.artifactId, art.id));
    const rowById = new Map(testRows.map((r) => [r.id, r]));

    for (const [idx, dwellMs] of [900, 100, 300].entries()) {
      await answerScrollTest(fx.db, must(rowById.get(tOdd.id), "tOdd row"), {
        respondent: `resp_odd_${idx}_${"a".repeat(16)}`,
        seen: idx === 0 ? "yes" : idx === 1 ? "no" : "unsure",
        recall: idx === 0 ? "Blue banner" : null,
        understood: idx < 2 ? "Fast reports" : "",
        dwellMs,
      });
    }
    // Even dwells [101, 102] -> avg 101.5 -> Math.round(101.5) = 102.
    for (const [idx, dwellMs] of [101, 102].entries()) {
      await answerScrollTest(fx.db, must(rowById.get(tEvenHalf.id), "tEvenHalf row"), {
        respondent: `resp_even_${idx}_${"b".repeat(16)}`,
        seen: "yes",
        recall: "Headline",
        understood: null,
        dwellMs,
      });
    }
    await answerScrollTest(fx.db, must(rowById.get(tNullDwell.id), "tNullDwell row"), {
      respondent: `resp_null_${"c".repeat(16)}`,
      seen: "no",
      recall: null,
      understood: null,
      dwellMs: null,
    });
    // Non-standard seen value maps to unsure.
    await fx.db.insert(schema.scrollTestAnswers).values({
      id: Bun.randomUUIDv7(),
      orgId: fx.org.id,
      testId: tWeirdSeen.id,
      respondent: `resp_weird_${"d".repeat(16)}`,
      seen: "unexpected_val",
      recall: "",
      understood: "Got it",
      dwellMs: 0,
    });

    let listed: Awaited<ReturnType<typeof listScrollTests>> = [];
    const stmts = await statementsDuring(async () => {
      listed = await listScrollTests(deps, fx.owner.id, fx.org.id, art.id);
    });
    // Only 1 batched CTE query on scroll_test_answers regardless of test count.
    const answerQueries = stmts.filter((s) => s.includes("scroll_test_answers"));
    expect(answerQueries).toHaveLength(1);
    expect(listed).toHaveLength(6);

    const byId = new Map(listed.map((v) => [v.id, v.summary]));
    expect(byId.get(tEmpty.id)).toEqual(summarizeScrollAnswers([]));
    expect(byId.get(tOdd.id)).toEqual({
      answers: 3,
      seen: { yes: 1, no: 1, unsure: 1 },
      recalled: 1,
      understood: 2,
      medianDwellMs: 300,
      dwellMeasured: 3,
    });
    expect(byId.get(tEvenHalf.id)).toEqual({
      answers: 2,
      seen: { yes: 2, no: 0, unsure: 0 },
      recalled: 2,
      understood: 0,
      medianDwellMs: 102,
      dwellMeasured: 2,
    });
    expect(byId.get(tNullDwell.id)).toEqual({
      answers: 1,
      seen: { yes: 0, no: 1, unsure: 0 },
      recalled: 0,
      understood: 0,
      medianDwellMs: null,
      dwellMeasured: 0,
    });
    expect(byId.get(tWeirdSeen.id)).toEqual({
      answers: 1,
      seen: { yes: 0, no: 0, unsure: 1 },
      recalled: 0,
      understood: 1,
      medianDwellMs: 0,
      dwellMeasured: 1,
    });

    const revoked = await revokeScrollTest(deps, fx.owner.id, fx.org.id, tEvenHalf.id);
    expect(revoked.summary).toEqual(must(byId.get(tEvenHalf.id), "revoked summary"));
  });
});

describe("6. team-templates.ts: partition-pruned sayTeamHello check", () => {
  test("bounds messages greeting check by org_id and created_at and stays idempotent", async () => {
    const fx = await setupTracked({ rightHand: true });
    await ensureMonthlyPartitions(fx.db, 12, 2);
    const [lodiRow] = await fx.db
      .select({ id: schema.agents.id })
      .from(schema.agents)
      .where(and(eq(schema.agents.orgId, fx.org.id), eq(schema.agents.builtin, RIGHT_HAND)));
    const lodi = must(lodiRow, "right_hand");

    const payload = { agentId: lodi.id, userId: fx.owner.id, how: "created" };
    const stmts = await statementsDuring(() => sayTeamHello({ db: fx.db }, fx.org.id, payload));
    const greetingCheck = stmts.find((s) => s.includes("greeting") && /^select\b/i.test(s.trim()));
    expect(greetingCheck).toBeDefined();
    expect(greetingCheck).toContain('"org_id"');
    expect(greetingCheck).toContain('"created_at" >=');
    expect(greetingCheck).toContain('"created_at" <=');

    // Calling again is a no-op because the bounded query finds the greeting just posted.
    await sayTeamHello({ db: fx.db }, fx.org.id, payload);
    const msgs = await fx.db
      .select({ id: schema.messages.id })
      .from(schema.messages)
      .where(and(eq(schema.messages.channelId, fx.general.id), eq(schema.messages.authorAgentId, lodi.id)));
    expect(msgs).toHaveLength(1);
  });
});

describe("7. work-status.ts: single anchor_pos CTE + static partition bounds", () => {
  test("prunes monthly partitions on anchor, outer messages, intervening, and answer checks while preserving exact semantics", async () => {
    const dbCtx = await createTestDatabase();
    rawClose = dbCtx.close;
    const { db } = dbCtx;
    const pglite = must(dbCtx.pglite, "pglite");

    // Seed 14 monthly partitions.
    const now = new Date();
    const baseYear = now.getUTCFullYear();
    const baseMonth = now.getUTCMonth();
    for (let offset = -12; offset <= 2; offset++) {
      const start = new Date(Date.UTC(baseYear, baseMonth + offset, 1));
      const end = new Date(Date.UTC(baseYear, baseMonth + offset + 1, 1));
      const name = `messages_${start.getUTCFullYear()}_${String(start.getUTCMonth() + 1).padStart(2, "0")}`;
      await pglite.exec(
        `CREATE TABLE IF NOT EXISTS "${name}" PARTITION OF "messages" FOR VALUES FROM ('${start.toISOString()}') TO ('${end.toISOString()}')`,
      );
    }

    const userId = "u-ws-owner";
    const orgId = Bun.randomUUIDv7();
    const agentId = Bun.randomUUIDv7();
    const channelId = Bun.randomUUIDv7();
    await db.insert(schema.users).values({ id: userId, email: "ws@example.com", name: "Owner", locale: "pt-BR" });
    await db.insert(schema.organizations).values({ id: orgId, name: "WS Org" });
    await db.insert(schema.organizationMembers).values({ orgId, userId, role: "owner" });
    await db.insert(schema.agents).values({
      id: agentId,
      orgId,
      name: "Dev",
      handle: "dev",
      role: "Dev",
      model: "anthropic/claude-sonnet-4-5",
    });
    await db.insert(schema.channels).values({ id: channelId, orgId, name: "general", kind: "channel" });
    await db.insert(schema.channelMembers).values([
      { orgId, channelId, userId },
      { orgId, channelId, agentId },
    ]);

    const askMsg = await insertMessage(db, {
      orgId,
      channelId,
      author: { type: "person", userId },
      body: "envia o relatório",
      origin: "app",
    });
    const [workRunRow] = await db
      .insert(schema.agentRuns)
      .values({
        orgId,
        agentId,
        channelId,
        threadRootId: askMsg.id,
        triggerMessageId: askMsg.id,
        trigger: "mention",
        hop: 0,
        status: "running",
      })
      .returning();
    const moved = must(
      await moveToBackground({ db }, must(workRunRow, "workRun").id, {
        how: "agent",
        title: "Enviar relatório",
        say: "Vou cuidar disso.",
      }),
      "moved work",
    );
    const anchorAt = new Date(Date.now() - 30_000);
    const finishedAt = new Date(Date.now() - 20_000);
    await db.update(schema.messages).set({ createdAt: anchorAt }).where(eq(schema.messages.id, moved.anchor.id));
    await db
      .update(schema.agentWorks)
      .set({ status: "done", createdAt: anchorAt, startedAt: anchorAt, finishedAt })
      .where(eq(schema.agentWorks.id, moved.work.id));

    // Intervening status question answered by a workStatusMs reply: must NOT block follow-up email check!
    const prevQ = await insertMessage(db, {
      orgId,
      channelId,
      author: { type: "person", userId },
      body: "como está?",
      origin: "app",
      createdAt: new Date(finishedAt.getTime() + 2_000),
    });
    const prevAns = await insertMessage(db, {
      orgId,
      channelId,
      author: { type: "agent", agentId, runId: null, hop: 1, stretchId: null },
      body: "Em andamento.",
      meta: { workStatusMs: 12 },
      origin: "agent",
      createdAt: new Date(finishedAt.getTime() + 3_000),
    });
    await db.insert(schema.agentRuns).values({
      orgId,
      agentId,
      channelId,
      threadRootId: prevQ.id,
      triggerMessageId: prevQ.id,
      replyMessageId: prevAns.id,
      trigger: "mention",
      hop: 0,
      status: "done",
    });

    const trigger = await insertMessage(db, {
      orgId,
      channelId,
      author: { type: "person", userId },
      body: "Já enviou o e-mail?",
      origin: "app",
      createdAt: new Date(finishedAt.getTime() + 5_000),
    });
    const [statusRunRow] = await db
      .insert(schema.agentRuns)
      .values({
        orgId,
        agentId,
        channelId,
        threadRootId: trigger.id,
        triggerMessageId: trigger.id,
        trigger: "mention",
        hop: 0,
        status: "running",
      })
      .returning();

    let reply: string | null = null;
    const stmts = await statementsDuring(async () => {
      reply = await workStatusReply(db, must(statusRunRow, "statusRun"), trigger);
    });
    expect(reply as string | null).toContain("Ainda não tenho confirmação do envio");
    const workQuery = stmts.find((s) => s.includes('"anchor_pos"') && s.includes('"agent_works"'));
    expect(workQuery).toBeDefined();
    expect(workQuery).toContain("answer.org_id");
    expect(workQuery).toContain("answer.channel_id");
    expect(workQuery).toContain("intervening.created_at >=");
  });
});

describe("8. doug-council.ts: batched candidate brain resolution", () => {
  test("resolves right-hand candidates across 8 workspaces in 3 batched queries instead of N*4 fanout", async () => {
    const fx = await setupTracked({ rightHand: true });
    const extraOrgIds: string[] = [];
    for (let i = 0; i < 7; i++) {
      const { organization } = await createOrganization(fx.db, fx.owner.id, {
        name: `Council WS ${i}`,
        context: `Workspace ${i}`,
      });
      extraOrgIds.push(organization.id);
    }
    const firstExtraOrgId = must(extraOrgIds[0], "firstExtraOrgId");
    // Add a personal right-hand brain override in one workspace and verify parity.
    const { machineId } = await pairMachine({ db: fx.db, pubsub: fx.pubsub }, fx.owner.id, firstExtraOrgId, {
      name: "Workstation",
      exec: true,
    });
    const accId = Bun.randomUUIDv7();
    await fx.db.insert(schema.machineAccounts).values({
      id: accId,
      orgId: firstExtraOrgId,
      machineId,
      kind: "codex",
      label: "Owner Codex",
      status: "active",
      serves: "everyone",
      createdBy: fx.owner.id,
    });
    await fx.db.insert(schema.rightHandBrains).values({
      orgId: firstExtraOrgId,
      userId: fx.owner.id,
      brain: "codex",
      brainAccountId: accId,
    });

    let board: Awaited<ReturnType<typeof getCouncilBoard>> | undefined;
    const stmts = await statementsDuring(async () => {
      board = await getCouncilBoard({ db: fx.db }, fx.owner.id);
    });
    const resolvedBoard = must(board, "board");
    // Should batch right_hand_brains, provider_credentials, and machine_accounts in 1 query each.
    expect(stmts.filter((s) => s.includes('"right_hand_brains"'))).toHaveLength(1);
    expect(stmts.filter((s) => s.includes('"provider_credentials"'))).toHaveLength(1);
    expect(stmts.filter((s) => s.includes('"machine_accounts"'))).toHaveLength(1);

    // Override org should expose Doug with model "Codex".
    const overridden = resolvedBoard.candidates.find((c) => c.orgId === firstExtraOrgId && c.name === "Doug");
    expect(overridden?.model).toBe("Codex");
    // All 8 orgs' Doug agents present.
    expect(resolvedBoard.candidates.filter((c) => c.name === "Doug")).toHaveLength(8);
  });
});

describe("9. password-link.ts: single NOT EXISTS anti-join for other-workspace check", () => {
  test("verifies ownership across many shared orgs in 1 SQL anti-join and rejects when any org is unowned", async () => {
    const fx = await setupTracked();
    const member = await addMember(fx.db, fx.org.id, "member", "shared-target");
    for (let i = 0; i < 8; i++) {
      const { organization } = await createOrganization(fx.db, fx.owner.id, {
        name: `Owned ${i}`,
        context: `Owned ${i}`,
      });
      await fx.db.insert(schema.organizationMembers).values({
        orgId: organization.id,
        userId: member.id,
        role: "member",
      });
    }

    const stmts = await statementsDuring(() =>
      memberPasswordLink(
        fx.db,
        { publicUrl: "https://app.example", emailDelivers: false },
        fx.owner.id,
        fx.org.id,
        member.id,
      ),
    );
    const antiJoin = stmts.filter((s) => /not exists/i.test(s) && s.includes('"organization_members"'));
    expect(antiJoin).toHaveLength(1);
    // Total organization_members queries should stay tiny (not 8+ per-org getMembership calls).
    expect(stmts.filter((s) => s.includes('"organization_members"')).length).toBeLessThanOrEqual(4);

    // Add member to an org owned by someone else -> rejected with password_link.other_workspace.
    const outsider = await addUser(fx.db, "outsider");
    const { organization: otherOrg } = await createOrganization(fx.db, outsider.id, {
      name: "Outsider Org",
      context: "Other",
    });
    await fx.db.insert(schema.organizationMembers).values({
      orgId: otherOrg.id,
      userId: member.id,
      role: "member",
    });
    await expect(
      memberPasswordLink(
        fx.db,
        { publicUrl: "https://app.example", emailDelivers: false },
        fx.owner.id,
        fx.org.id,
        member.id,
      ),
    ).rejects.toMatchObject({ code: "password_link.other_workspace" });
  });
});

describe("10. ai-governance/twin-loop.ts: NOT EXISTS filters already-filed orgs on boot", () => {
  test("skips already-filed orgs in 1 SQL query and still files pending orgs", async () => {
    const fx = await setupTracked();
    const orgIds = [fx.org.id];
    for (let i = 0; i < 6; i++) {
      const { organization } = await createOrganization(fx.db, fx.owner.id, {
        name: `Boot Org ${i}`,
        context: `Boot ${i}`,
      });
      orgIds.push(organization.id);
    }
    for (const oid of orgIds) {
      await fx.db.insert(schema.auditLog).values({
        orgId: oid,
        actorType: "system",
        action: "audit.annotated",
        targetType: "org",
        targetId: oid,
        details: {
          key: TWIN_LOOP_KEY,
          from: "2026-11-17T00:00:00Z",
          to: "2026-11-17T01:00:00Z",
          rows: [{ fromId: Bun.randomUUIDv7(), toId: Bun.randomUUIDv7(), count: 3 }],
        },
      });
      await fx.db.insert(schema.aiIncidents).values({
        orgId: oid,
        title: "Twin loop",
        severity: "medium",
        status: "closed",
        systemKey: TWIN_LOOP_INCIDENT_KEY,
      });
    }

    let filed = -1;
    const stmts = await statementsDuring(async () => {
      filed = await fileTwinLoopIncidents(fx.db);
    });
    expect(filed).toBe(0);
    expect(stmts).toHaveLength(1);
    expect(stmts[0]).toMatch(/not exists/i);
  });
});

describe("11. answer-pictures.ts: bounded cache cap (4096) and single-flight deduplication", () => {
  test("deduplicates concurrent outbound fetches to 1 and caps null-miss cache entries at 4096", async () => {
    const PNG = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6,
      0, 0, 0, 0x1f, 0x15, 0xc4, 0x89,
    ]);
    let fetches = 0;
    const card: AnswerCard = {
      id: "p1",
      kind: "page",
      title: "Example",
      url: "https://cdn.example.com/page",
      image: "https://cdn.example.com/photo.png",
    };
    const deps = {
      resolveHost: async () => ["93.184.216.34"],
      fetch: async () => {
        fetches++;
        await Bun.sleep(15);
        return new Response(PNG, { headers: { "content-type": "image/png" } });
      },
    };

    // 40 concurrent viewers hit 1 single outbound fetch.
    const results = await Promise.all(Array.from({ length: 40 }, () => answerPicture("herd:p1", card, deps)));
    expect(fetches).toBe(1);
    for (const r of results) expect(r?.contentType).toBe("image/png");

    // Insert 4,200 distinct null misses (no outbound fetch because image/url are empty):
    // oldest key "miss:0" must be evicted once cache exceeds MAX_ENTRIES (4096).
    const emptyCard: AnswerCard = { id: "w0", kind: "page", title: "Empty", url: "" };
    for (let i = 0; i < 4200; i++) {
      await answerPicture(`miss:${i}`, emptyCard, deps);
    }
    // Requesting evicted key "miss:0" with a real image card triggers a fresh fetch (proving eviction).
    let evictedRefetched = 0;
    const refetched = await answerPicture("miss:0", card, {
      resolveHost: async () => ["93.184.216.34"],
      fetch: async () => {
        evictedRefetched++;
        return new Response(PNG, { headers: { "content-type": "image/png" } });
      },
    });
    expect(evictedRefetched).toBe(1);
    expect(refetched?.contentType).toBe("image/png");

    // Meanwhile a recent null-miss key ("miss:4199") is still cached (returns null without fetching).
    let recentRefetched = 0;
    const stillCached = await answerPicture("miss:4199", card, {
      resolveHost: async () => ["93.184.216.34"],
      fetch: async () => {
        recentRefetched++;
        return new Response(PNG, { headers: { "content-type": "image/png" } });
      },
    });
    expect(recentRefetched).toBe(0);
    expect(stillCached).toBeNull();
  });
});

describe("12. right-hand-welcome.ts: channel-first check avoids message partitions and bounds askedFirstTask", () => {
  test("firstTaskBlock touches 0 message partitions when no DM exists and bounds created_at on both ends once DM exists", async () => {
    const fx = await setupTracked({ rightHand: true });
    await ensureMonthlyPartitions(fx.db, 12, 2);
    const [lodiRow] = await fx.db
      .select({ id: schema.agents.id })
      .from(schema.agents)
      .where(and(eq(schema.agents.orgId, fx.org.id), eq(schema.agents.builtin, RIGHT_HAND)));
    const lodi = must(lodiRow, "right_hand");

    // No DM channel exists yet: must touch zero queries on messages!
    let blockBefore = "";
    const noDmStmts = await statementsDuring(async () => {
      blockBefore = await firstTaskBlock(fx.db, { orgId: fx.org.id, agentId: lodi.id, personId: fx.owner.id });
    });
    expect(blockBefore).toBe("");
    expect(noDmStmts.filter((s) => s.includes('"messages"'))).toEqual([]);

    // Post first task -> creates DM and message -> firstTaskBlock now returns prompt using bounded channel_id query.
    await postFirstTask(fx.jobDeps, fx.org.id, { userId: fx.owner.id });
    let blockAfter = "";
    const withDmStmts = await statementsDuring(async () => {
      blockAfter = await firstTaskBlock(fx.db, { orgId: fx.org.id, agentId: lodi.id, personId: fx.owner.id });
    });
    expect(blockAfter).toContain("# Their first task");
    const msgSelect = withDmStmts.find((s) => s.includes('"messages"'));
    expect(msgSelect).toBeDefined();
    expect(msgSelect).toContain('"channel_id"');
    expect(msgSelect).toContain('"created_at" >');
    expect(msgSelect).toContain('"created_at" <=');
    // Should NOT join channels when querying messages directly by dm.id.
    expect(msgSelect).not.toContain('join "channels"');

    // Existing DM with no first-task message returns "".
    const member = await addMember(fx.db, fx.org.id, "member", "quiet");
    await openPersonAgentDm(fx.db, fx.org.id, member.id, lodi.id);
    expect(await firstTaskBlock(fx.db, { orgId: fx.org.id, agentId: lodi.id, personId: member.id })).toBe("");
  });
});
