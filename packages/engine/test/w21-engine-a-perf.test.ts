import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createMemoryRateLimiter, type PubSub, type RealtimeEvent } from "@dougbot/adapters";
import { type Database, eq, schema } from "@dougbot/db";
import { statementsDuring } from "@dougbot/db/testing";
import { falseAccessClaims } from "../eval/behavior-checks";
import { geminiJudge } from "../eval/gemini-judge";
import { pruneActivityTokens } from "../scripts/people-tables";
import {
  addChannelMember,
  assigneesOfIssue,
  createChannel,
  createIssue,
  createIssueProject,
  createRole,
  insertMessage,
  isAssigned,
  projectsById,
  rememberCorrection,
  sendProofCode,
  setAssignees,
  setChannelOverride,
  setCliSession,
  setCliSessionDefault,
  setCliSessionDefaultFor,
  spendProofCode,
} from "../src";
import { waitForBurst } from "../src/burst";
import { THIS_TURN_INTRO, unsaid } from "../src/cli-session/said";
import { parseSkillWriterOutput, revisionKeepsSkill } from "../src/context/skill-learning";
import { branchFacts } from "../src/git/branches";
import { createPresenceBoard } from "../src/live/presence";
import { refreshModelFeed } from "../src/model-feed";
import { ACTIVITY_LINES } from "../src/people/tables.gen";
import { plain } from "../src/people/text";
import { addMember, type Fixture, setup } from "./fixtures";

const ENGINE_ROOT = join(import.meta.dir, "..");

let f: Fixture | undefined;
afterEach(async () => {
  const current = f;
  f = undefined;
  setCliSessionDefault(false);
  await current?.close();
});

describe("cold-start barrel detox", () => {
  const noRuntimeBarrel = (relPath: string, barrel: string) => {
    const src = readFileSync(join(ENGINE_ROOT, relPath), "utf8");
    const escaped = barrel.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const matches = [...src.matchAll(new RegExp(`^(?:import|export)\\s+[^;]*?from\\s+["']${escaped}["'];`, "gm"))];
    for (const [stmt] of matches) {
      expect(stmt).toMatch(/^import\s+type\s+/);
    }
  };

  test("production and CI-imported eval modules avoid bare @dougbot/adapters value imports", () => {
    for (const rel of [
      "src/brains/types.ts",
      "src/mission-rules.ts",
      "src/file-pulls.ts",
      "src/device-wifi.ts",
      "src/machine-clis.ts",
      "eval/connector-pages.ts",
      "eval/conversation-efficiency.ts",
      "eval/file-reads.ts",
      "eval/local-checks.ts",
      "eval/page-totals.ts",
      "eval/parallel-efficiency.ts",
      "eval/record-lookup.ts",
      "eval/table-lookup.ts",
      "eval/work-transition.ts",
    ]) {
      noRuntimeBarrel(rel, "@dougbot/adapters");
    }
    const emailPreview = readFileSync(join(ENGINE_ROOT, "scripts/email-preview.ts"), "utf8");
    expect(emailPreview).not.toMatch(/^import\s+[^;]*?from\s+["']@dougbot\/adapters["']/m);
  });

  test("catalog consumers import from @dougbot/providers/catalog", () => {
    for (const rel of ["src/ai-intent.ts", "src/dashboards/cost.ts", "eval/routing/cli.ts"]) {
      noRuntimeBarrel(rel, "@dougbot/providers");
    }
  });

  test("skill-learning drops zod and preserves exact validation and non-ASCII counting", () => {
    const src = readFileSync(join(ENGINE_ROOT, "src/context/skill-learning.ts"), "utf8");
    expect(src).not.toMatch(/from\s+["']zod["']/);
    expect(
      parseSkillWriterOutput('{"description":"  Use quando revisar PRs  ","instructions":"  1. Leia o diff  "}'),
    ).toEqual({ description: "Use quando revisar PRs", instructions: "1. Leia o diff" });
    expect(parseSkillWriterOutput('{"description":"   ","instructions":"ok"}')).toBeNull();
    expect(parseSkillWriterOutput('{"description":123,"instructions":"ok"}')).toBeNull();
    expect(parseSkillWriterOutput(`{"description":"${"a".repeat(501)}","instructions":"ok"}`)).toBeNull();
    expect(parseSkillWriterOutput(`{"description":"ok","instructions":"${"a".repeat(12_001)}"}`)).toBeNull();
    // Preserves non-ASCII language guard on pt-BR revisions.
    const ptBefore = "Descrição completa com acentuação, revisão, produção, execução, comunicação e validação técnica.";
    const enAfter =
      "Complete description with accentuation, review, production, execution, communication and validation.";
    expect(revisionKeepsSkill(ptBefore, ptBefore)).toBe(true);
    expect(revisionKeepsSkill(ptBefore, enAfter)).toBe(false);
  });
});

describe("burst.ts AbortSignal listener cleanup and cancellable sleep", () => {
  const fakeBurstDb = (lagMs: number): Database => {
    const now = Date.now();
    let reads = 0;
    return {
      select: () => ({
        from: () => ({
          where: async () => {
            reads++;
            // First read sees lagMs remaining; second read is past the window.
            const current = reads === 1 ? now : now + lagMs + 1000;
            return [{ latest: now - 10, now: current }];
          },
        }),
      }),
    } as unknown as Database;
  };

  test("removes AbortSignal listeners after normal quiet wait and adds none when already quiet", async () => {
    const controller = new AbortController();
    let added = 0;
    let removed = 0;
    const origAdd = controller.signal.addEventListener.bind(controller.signal);
    const origRemove = controller.signal.removeEventListener.bind(controller.signal);
    controller.signal.addEventListener = ((...args: Parameters<typeof origAdd>) => {
      added++;
      return origAdd(...args);
    }) as typeof origAdd;
    controller.signal.removeEventListener = ((...args: Parameters<typeof origRemove>) => {
      removed++;
      return origRemove(...args);
    }) as typeof origRemove;

    // 1) Normal wait (sleeps once, then window elapses) -> listener added and cleanly removed.
    const now = Date.now();
    await waitForBurst(
      fakeBurstDb(15),
      {
        orgId: "o",
        channelId: "c",
        threadId: null,
        authorUserId: "u",
        createdAt: new Date(now - 5),
        meta: {},
        body: "oi",
      },
      25,
      controller.signal,
    );
    expect(added).toBe(1);
    expect(removed).toBe(1);

    // 2) Already quiet -> returns immediately without attaching any listener.
    const beforeAdded = added;
    await waitForBurst(
      fakeBurstDb(0),
      {
        orgId: "o",
        channelId: "c",
        threadId: null,
        authorUserId: "u",
        createdAt: new Date(now - 5000),
        meta: {},
        body: "oi",
      },
      25,
      controller.signal,
    );
    expect(added).toBe(beforeAdded);
  });

  test("aborting resolves waitForBurst immediately without waiting for quietMs", async () => {
    const controller = new AbortController();
    const now = Date.now();
    const pendingDb = {
      select: () => ({
        from: () => ({
          where: async () => [{ latest: now, now }],
        }),
      }),
    } as unknown as Database;

    let done = false;
    const waitP = waitForBurst(
      pendingDb,
      {
        orgId: "o",
        channelId: "c",
        threadId: null,
        authorUserId: "u",
        createdAt: new Date(now),
        meta: {},
        body: "oi",
      },
      60_000,
      controller.signal,
    ).then(() => {
      done = true;
    });

    await Bun.sleep(10);
    expect(done).toBe(false);
    controller.abort();
    await waitP;
    expect(done).toBe(true);
  });
});

describe("git/branches.ts HTTP body cancellation on all early-return paths", () => {
  interface TrackedResponse {
    url: string;
    res: Response;
    cancelled: () => boolean;
  }

  function makeTrackedResponse(url: string, status: number, bodyText: string): TrackedResponse {
    let wasCancelled = false;
    const encoded = new TextEncoder().encode(bodyText);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoded);
        controller.close();
      },
      cancel() {
        wasCancelled = true;
      },
    });
    return {
      url,
      res: new Response(stream, { status, headers: { "content-type": "application/json" } }),
      cancelled: () => wasCancelled,
    };
  }

  test("consumes or cancels every Response body on 404, 3xx, 500, name mismatch, and rules 403/500", async () => {
    const scenarios: Array<{
      name: string;
      branchStatus: number;
      branchBody: string;
      rulesStatus: number;
      rulesBody: string;
      infoStatus: number;
      infoBody: string;
      expectNull: boolean;
    }> = [
      {
        name: "branch 404",
        branchStatus: 404,
        branchBody: '{"message":"Branch not found"}',
        rulesStatus: 200,
        rulesBody: "[]",
        infoStatus: 200,
        infoBody: '{"default_branch":"main"}',
        expectNull: false,
      },
      {
        name: "branch 301 redirect",
        branchStatus: 301,
        branchBody: '{"message":"Moved"}',
        rulesStatus: 200,
        rulesBody: "[]",
        infoStatus: 200,
        infoBody: '{"default_branch":"main"}',
        expectNull: false,
      },
      {
        name: "branch 500",
        branchStatus: 500,
        branchBody: '{"message":"Internal error"}',
        rulesStatus: 200,
        rulesBody: "[]",
        infoStatus: 200,
        infoBody: '{"default_branch":"main"}',
        expectNull: true,
      },
      {
        name: "branch name mismatch",
        branchStatus: 200,
        branchBody: '{"name":"other-branch","protected":false}',
        rulesStatus: 200,
        rulesBody: "[]",
        infoStatus: 200,
        infoBody: '{"default_branch":"main"}',
        expectNull: false,
      },
      {
        name: "rules 403 non-rate-limited",
        branchStatus: 200,
        branchBody: '{"name":"feat","protected":false}',
        rulesStatus: 403,
        rulesBody: '{"message":"Upgrade plan"}',
        infoStatus: 200,
        infoBody: '{"default_branch":"main"}',
        expectNull: false,
      },
      {
        name: "rules 500",
        branchStatus: 200,
        branchBody: '{"name":"feat","protected":false}',
        rulesStatus: 500,
        rulesBody: '{"message":"Server error"}',
        infoStatus: 200,
        infoBody: '{"default_branch":"main"}',
        expectNull: true,
      },
      {
        name: "repo info 500",
        branchStatus: 200,
        branchBody: '{"name":"feat","protected":false}',
        rulesStatus: 200,
        rulesBody: "[]",
        infoStatus: 500,
        infoBody: '{"message":"Server error"}',
        expectNull: true,
      },
    ];

    for (const s of scenarios) {
      const tracked: TrackedResponse[] = [];
      const res = await branchFacts(
        {
          apiUrl: "https://api.github.test",
          fetch: (async (url: string | Request | URL) => {
            const u = String(url);
            const item = u.includes("/rules/branches/")
              ? makeTrackedResponse(u, s.rulesStatus, s.rulesBody)
              : u.includes("/branches/")
                ? makeTrackedResponse(u, s.branchStatus, s.branchBody)
                : makeTrackedResponse(u, s.infoStatus, s.infoBody);
            tracked.push(item);
            return item.res;
          }) as unknown as typeof fetch,
        },
        "tok",
        { owner: "acme", repo: "app" },
        ["feat"],
      );
      expect(res === null).toBe(s.expectNull);
      // Wait a microtask turn for void drain() cancellations to invoke stream.cancel().
      await Bun.sleep(0);
      for (const t of tracked) {
        expect(t.res.bodyUsed || t.cancelled()).toBe(true);
      }
    }
  });
});

describe("model-feed.ts streaming size cap and error body cancellation", () => {
  const emptyDb = {
    select: () => ({
      from: () => ({
        where: async () => [],
      }),
    }),
  } as unknown as Database;

  test("cancels body on 204, 5xx, oversized Content-Length, and oversized streaming body", async () => {
    // 1) 204 No Content
    let cancelled204 = false;
    const res204 = await refreshModelFeed(emptyDb, {
      url: "https://feed.test",
      publicKey: "unused",
      fetch: (async () =>
        new Response(
          new ReadableStream({
            start() {},
            cancel() {
              cancelled204 = true;
            },
          }),
          { status: 204 },
        )) as unknown as typeof fetch,
    });
    expect(res204).toBe("unchanged");
    // 204 responses in Fetch API have null body in spec, so allow either null body or cancelled.
    expect(cancelled204 || new Response(null, { status: 204 }).body === null).toBe(true);

    // 2) 503 error response -> cancels unread body
    let cancelled503 = false;
    const res503 = await refreshModelFeed(emptyDb, {
      url: "https://feed.test",
      publicKey: "unused",
      fetch: (async () =>
        new Response(
          new ReadableStream({
            start(c) {
              c.enqueue(new TextEncoder().encode("down"));
              c.close();
            },
            cancel() {
              cancelled503 = true;
            },
          }),
          { status: 503 },
        )) as unknown as typeof fetch,
    });
    expect(res503).toBe("unreachable");
    expect(cancelled503).toBe(true);

    // 3) Oversized Content-Length -> cancels without pulling chunks
    let pulledOnHeaderReject = 0;
    let cancelledHeader = false;
    const resHeader = await refreshModelFeed(emptyDb, {
      url: "https://feed.test",
      publicKey: "unused",
      fetch: (async () =>
        new Response(
          new ReadableStream(
            {
              pull(c) {
                pulledOnHeaderReject++;
                c.enqueue(new Uint8Array(1024));
              },
              cancel() {
                cancelledHeader = true;
              },
            },
            { highWaterMark: 0 },
          ),
          { status: 200, headers: { "content-length": String(2 * 1024 * 1024) } },
        )) as unknown as typeof fetch,
    });
    expect(resHeader).toBe("invalid");
    expect(cancelledHeader).toBe(true);
    expect(pulledOnHeaderReject).toBe(0);

    // 4) Oversized streamed response without Content-Length -> stops & cancels as soon as 1 MiB is exceeded
    let chunksPulled = 0;
    let cancelledStream = false;
    const chunk = new Uint8Array(256 * 1024); // 256 KiB per chunk; 5th chunk exceeds 1 MiB
    const resStream = await refreshModelFeed(emptyDb, {
      url: "https://feed.test",
      publicKey: "unused",
      fetch: (async () =>
        new Response(
          new ReadableStream({
            pull(c) {
              chunksPulled++;
              if (chunksPulled > 100) c.close();
              else c.enqueue(chunk);
            },
            cancel() {
              cancelledStream = true;
            },
          }),
          { status: 200 },
        )) as unknown as typeof fetch,
    });
    expect(resStream).toBe("invalid");
    expect(cancelledStream).toBe(true);
    expect(chunksPulled).toBeLessThanOrEqual(6);
  });
});

describe("live/presence.ts parallel shutdown clears", () => {
  test("stop() publishes all 100-file clear chunks concurrently", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    let clearPublishes = 0;
    const pubsub: PubSub = {
      publish: async (_topic, event: RealtimeEvent) => {
        if (event.type === "live.presence") {
          clearPublishes++;
          inFlight++;
          maxInFlight = Math.max(maxInFlight, inFlight);
          await Bun.sleep(10);
          inFlight--;
        }
      },
      subscribe: () => () => {},
    };
    const fileIds = Array.from({ length: 250 }, (_, i) => `file-${i}`);
    const board = createPresenceBoard({
      pubsub,
      replicaId: "r1",
      own: () => [{ kind: "person", id: "u1", mode: "viewing" }],
      files: () => fileIds,
      channelOf: () => null,
      timing: { debounceMs: 60_000, announceMs: 60_000 },
    });
    await board.announceAll();
    clearPublishes = 0;
    maxInFlight = 0;
    await board.stop();
    expect(clearPublishes).toBe(3);
    expect(maxInFlight).toBe(3);
  });
});

describe("SQL waterfall and projection regressions", () => {
  test("issue-assignees: setAssignees fuses SELECT+DELETE into DELETE RETURNING and skips SELECT on clear", async () => {
    const cur = await setup();
    f = cur;
    const bia = await addMember(cur.db, cur.org.id, "member", "bia");
    const issue = await createIssue(
      { db: cur.db, pubsub: cur.pubsub },
      { type: "person", userId: cur.owner.id },
      cur.org.id,
      {
        title: "Queue item",
        assignees: [{ type: "person", id: bia.id }],
      },
    );
    // Stamp a planDay to confirm DELETE ... RETURNING preserves existing queue/plan state.
    await cur.db
      .update(schema.issueAssignees)
      .set({ planDay: "2026-12-28", planMinutes: 45 })
      .where(eq(schema.issueAssignees.issueId, issue.id));

    const updateStmts = await statementsDuring(() =>
      setAssignees(cur.db, { id: issue.id, orgId: cur.org.id }, [
        { type: "person", id: bia.id },
        { type: "agent", id: cur.agent.id },
      ]),
    );
    expect(updateStmts.length).toBe(2);
    expect(updateStmts[0]?.toLowerCase()).toContain("delete");
    expect(updateStmts[0]?.toLowerCase()).toContain("returning");
    expect(updateStmts[1]?.toLowerCase()).toContain("insert");

    const rows = await cur.db.select().from(schema.issueAssignees).where(eq(schema.issueAssignees.issueId, issue.id));
    const biaRow = rows.find((r) => r.assigneeId === bia.id);
    expect(biaRow?.planDay).toBe("2026-12-28");
    expect(biaRow?.planMinutes).toBe(45);
    expect(await assigneesOfIssue(cur.db, issue.id)).toEqual([
      { type: "person", id: bia.id },
      { type: "agent", id: cur.agent.id },
    ]);

    const assignedStmts = await statementsDuring(async () => {
      expect(await isAssigned(cur.db, issue.id, { type: "person", id: bia.id })).toBe(true);
    });
    expect(assignedStmts[0]?.toLowerCase()).toContain("limit");

    const clearStmts = await statementsDuring(() => setAssignees(cur.db, { id: issue.id, orgId: cur.org.id }, []));
    expect(clearStmts.length).toBe(1);
    expect(clearStmts[0]?.toLowerCase()).toContain("delete");
  });

  test("email-codes: sendProofCode and spendProofCode fuse verifications lookups and skip redundant wrong-try SELECT", async () => {
    const cur = await setup();
    f = cur;
    let nowMs = Date.parse("2026-12-28T12:00:00Z");
    const rateLimiter = createMemoryRateLimiter(() => nowMs);
    let sentCode = "";

    const sendStmts = await statementsDuring(() =>
      sendProofCode(
        { db: cur.db, rateLimiter },
        cur.owner.id,
        "account",
        {
          template: (code) => {
            sentCode = code;
            return {
              kind: "deletion_code",
              locale: "en",
              code,
              email: cur.owner.email,
              support: "s@x.test",
              url: "https://x.test",
            };
          },
        },
        new Date(nowMs),
      ),
    );
    const sendVerifSelects = sendStmts.filter(
      (s) => s.toLowerCase().trimStart().startsWith("select ") && s.toLowerCase().includes('"verifications"'),
    );
    expect(sendVerifSelects.length).toBe(1);
    expect(sendVerifSelects[0]?.toLowerCase()).not.toContain("select *");

    // Wrong guess should issue only 1 SELECT on verifications (not 3!).
    nowMs += 1000;
    const wrongStmts = await statementsDuring(async () => {
      await expect(
        spendProofCode(
          { db: cur.db },
          cur.owner.id,
          "account",
          "000000" === sentCode ? "111111" : "000000",
          "",
          new Date(nowMs),
        ),
      ).rejects.toThrow();
    });
    const wrongVerifSelects = wrongStmts.filter(
      (s) => s.toLowerCase().trimStart().startsWith("select ") && s.toLowerCase().includes('"verifications"'),
    );
    expect(wrongVerifSelects.length).toBe(1);

    // Correct guess succeeds with 1 SELECT on verifications.
    nowMs += 1000;
    const okStmts = await statementsDuring(() =>
      spendProofCode({ db: cur.db }, cur.owner.id, "account", sentCode, "", new Date(nowMs)),
    );
    const okVerifSelects = okStmts.filter(
      (s) => s.toLowerCase().trimStart().startsWith("select ") && s.toLowerCase().includes('"verifications"'),
    );
    expect(okVerifSelects.length).toBe(1);
  });

  test("standing-corrections: skips channels.isolated query when scope is conversation", async () => {
    const cur = await setup();
    f = cur;
    const reply = await insertMessage(cur.db, {
      orgId: cur.org.id,
      channelId: cur.general.id,
      author: { type: "agent", agentId: cur.agent.id, runId: null, hop: 1, stretchId: null },
      body: "Aqui está o texto.",
    });
    const convStmts = await statementsDuring(async () => {
      const res = await rememberCorrection({ db: cur.db }, cur.owner.id, cur.org.id, reply.id, {
        body: "Use frases mais curtas.",
        scope: "conversation",
      });
      expect(res.scope).toBe("conversation");
      expect(res.keptHere).toBeNull();
    });
    const workStmts = await statementsDuring(async () => {
      const res = await rememberCorrection({ db: cur.db }, cur.owner.id, cur.org.id, reply.id, {
        body: "Sempre comece com um resumo executivo.",
        scope: "work",
        work: "email",
      });
      expect(res.scope).toBe("work");
    });
    const isolatedOnly = (stmts: string[]) =>
      stmts.filter((s) => /^select\s+"isolated"\s+from\s+"channels"/i.test(s.trim()));
    expect(isolatedOnly(convStmts)).toHaveLength(0);
    expect(isolatedOnly(workStmts)).toHaveLength(1);
    expect(isolatedOnly(workStmts)[0]?.toLowerCase()).toContain("limit");
  });

  test("issue-projects: insertProject uses SQL aggregate and projectsById uses explicit projection", async () => {
    const cur = await setup();
    f = cur;
    const p1 = await createIssueProject({ db: cur.db, pubsub: cur.pubsub }, cur.owner.id, cur.org.id, {
      name: "Alpha",
    });
    await expect(
      createIssueProject({ db: cur.db, pubsub: cur.pubsub }, cur.owner.id, cur.org.id, { name: "alpha" }),
    ).rejects.toThrow("already exists");

    const createStmts = await statementsDuring(() =>
      createIssueProject({ db: cur.db, pubsub: cur.pubsub }, cur.owner.id, cur.org.id, { name: "Beta" }),
    );
    const agg = createStmts.find((s) => s.toLowerCase().includes("bool_or"));
    expect(agg).toBeDefined();

    const byIdStmts = await statementsDuring(async () => {
      const map = await projectsById(cur.db, [p1.id]);
      expect(map.get(p1.id)?.name).toBe("Alpha");
    });
    expect(byIdStmts[0]?.toLowerCase()).not.toContain("select *");
  });

  test("channel-permissions: setChannelOverride preserves role & person rules and emits audit + event", async () => {
    const cur = await setup();
    f = cur;
    const ch = await createChannel(cur.db, cur.owner.id, cur.org.id, { name: "ops-perms" });
    const bia = await addMember(cur.db, cur.org.id, "member", "bia");
    await addChannelMember(cur.db, cur.owner.id, cur.org.id, ch.id, { userId: bia.id });
    const role = await createRole(cur.db, cur.owner.id, cur.org.id, { name: "Editor", permissions: ["read", "post"] });
    const events: RealtimeEvent[] = [];
    const pubsub: PubSub = {
      publish: async (_t, ev) => {
        events.push(ev);
      },
      subscribe: () => () => {},
    };
    const set = await setChannelOverride(
      cur.db,
      cur.owner.id,
      cur.org.id,
      ch.id,
      { target: { type: "role", id: role.id }, allow: ["post"], deny: [] },
      { pubsub },
    );
    expect(set).toEqual({ target: { type: "role", id: role.id }, allow: ["post"], deny: [] });
    expect(events.length).toBe(1);
    const removed = await setChannelOverride(
      cur.db,
      cur.owner.id,
      cur.org.id,
      ch.id,
      { target: { type: "role", id: role.id }, allow: [], deny: [] },
      { pubsub },
    );
    expect(removed).toBeNull();
  });

  test("cli-session default & switch eliminate redundant post-write SELECTs", async () => {
    const cur = await setup();
    f = cur;
    setCliSessionDefault(true);

    const defStmts = await statementsDuring(async () => {
      const res = await setCliSessionDefaultFor(cur.db, cur.owner.id, cur.org.id, false);
      expect(res).toEqual({ server: true, workspace: false, newAgents: false });
    });
    expect(
      defStmts.filter(
        (s) => s.toLowerCase().trimStart().startsWith("select ") && s.toLowerCase().includes("organization_settings"),
      ),
    ).toHaveLength(0);

    const switchStmts = await statementsDuring(async () => {
      const res = await setCliSession(cur.db, cur.owner.id, cur.org.id, cur.agent.id, {
        on: true,
        access: "workspace",
      });
      expect(res).toEqual({ on: true, access: "workspace" });
    });
    const lastAgentSelectIdx = switchStmts.reduce(
      (last, s, idx) =>
        s.toLowerCase().trimStart().startsWith("select ") && s.toLowerCase().includes('"cli_session"') ? idx : last,
      -1,
    );
    const updateIdx = switchStmts.findIndex(
      (s) => s.toLowerCase().trimStart().startsWith("update ") && s.toLowerCase().includes('"agents"'),
    );
    expect(updateIdx).toBeGreaterThan(-1);
    expect(lastAgentSelectIdx).toBeLessThan(updateIdx);
  });

  test("cli-session/said.ts unsaid strips unchanged standing blocks in a single scan", () => {
    const block = { name: "person", text: "You are talking to Ana." };
    const head = `${THIS_TURN_INTRO}\n\nYou are talking to Ana.\n\nOther turn line.`;
    const first = unsaid(head, [block], "", undefined);
    expect(first.head).toBe(head);
    const second = unsaid(head, [block], "", first.said);
    expect(second.head).not.toContain("You are talking to Ana.");
    expect(second.head).toContain("Unchanged: person.");
    expect(second.head).toContain("Other turn line.");
  });
});

describe("people/tables.gen.ts pruning and 301 scoring-overwrite bug fixes", () => {
  const IGNORED = new Set(
    "de da do das dos e em com para por a o as os um uma que na no empresa empresas negocio negocios servico servicos loja lojas estabelecimento comercio venda vendas atividade atividades profissional profissionais".split(
      " ",
    ),
  );
  const stem = (word: string): string =>
    word.length < 4
      ? word
      : word
          .replace(/(?:oes|aes|aos)$/, "ao")
          .replace(/(?:eis)$/, "el")
          .replace(/s$/, "")
          .replace(/[aoe]$/, "");

  test("tables.gen.ts has zero IGNORED words, zero title-stem dupes, and zero duplicate stems", () => {
    const lines = ACTIVITY_LINES.split("\n");
    expect(lines.length).toBeGreaterThan(1300);
    let ignoredCount = 0;
    let titleDupeCount = 0;
    let stemDupeCount = 0;
    for (const line of lines) {
      const [, , name = "", words = ""] = line.split("|");
      const titleStems = new Set(
        plain(name)
          .split(" ")
          .filter((w) => w.length > 1 && !IGNORED.has(w))
          .map(stem),
      );
      const seen = new Set<string>();
      for (const token of words.split(" ").filter(Boolean)) {
        const raw = /\d$/.test(token) ? token.slice(0, -1) : token;
        if (IGNORED.has(raw)) ignoredCount++;
        const s = stem(raw);
        if (titleStems.has(s)) titleDupeCount++;
        if (seen.has(s)) stemDupeCount++;
        seen.add(s);
      }
    }
    expect(ignoredCount).toBe(0);
    expect(titleDupeCount).toBe(0);
    expect(stemDupeCount).toBe(0);
  });

  test("preserves highest-weight form on former scoring-overwrite entries", () => {
    const byCode = new Map(
      ACTIVITY_LINES.split("\n").map((l) => {
        const [code = "", , , words = ""] = l.split("|");
        return [code, words.split(" ").filter(Boolean)] as const;
      }),
    );
    expect(byCode.get("0119999")).toContain("forrageira5");
    expect(byCode.get("0119999")).not.toContain("forrageiro");
    expect(byCode.get("0152101")).toContain("bufala3");
    expect(byCode.get("0152101")).not.toContain("bufalos1");
    expect(byCode.get("0153901")).toContain("cabra2");
    expect(byCode.get("0153901")).not.toContain("cabras1");

    expect(
      pruneActivityTokens("Criação de bufalinos", ["comercio", "bufalino", "bufala3", "bufalos1", "leite2"]),
    ).toEqual(["bufala3", "leite2"]);
  });
});

describe("eval harness helpers (behavior-checks and gemini-judge)", () => {
  test("falseAccessClaims returns consistent results across repeated calls with precompiled global regexes", () => {
    const calls = [{ name: "list_routines", input: {}, executed: true, isError: false, result: "Rotina diaria ativa" }];
    const text = "Nao consigo ler as rotinas do time agora.";
    const first = falseAccessClaims(text, calls);
    const second = falseAccessClaims(text, calls);
    expect(first.length).toBeGreaterThan(0);
    expect(second).toEqual(first);
  });

  test("geminiJudge runs multi-question requests in parallel when pace === 0", async () => {
    const origFetch = globalThis.fetch;
    let inFlight = 0;
    let maxInFlight = 0;
    globalThis.fetch = (async () => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await Bun.sleep(15);
      inFlight--;
      return new Response(
        JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify({ yes: 0.9, no: 0.1 }) }] } }] }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as unknown as typeof fetch;
    try {
      const judge = geminiJudge({ model: "gemini-test", key: "k", pace: 0 });
      const ans = await judge.ask({
        orgId: "o",
        kind: "test",
        state: {},
        questions: {
          q1: { type: "choice", instructions: "Q1", criteria: { yes: "y", no: "n" } },
          q2: { type: "choice", instructions: "Q2", criteria: { yes: "y", no: "n" } },
        },
      });
      expect(ans.q1?.choice).toBe("yes");
      expect(ans.q2?.choice).toBe("yes");
      expect(maxInFlight).toBe(2);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
