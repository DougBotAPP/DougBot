import { afterEach, describe, expect, test } from "bun:test";
import { and, asc, eq, schema, sql } from "@dougbot/db";
import { statementsDuring } from "@dougbot/db/testing";
import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  buildRunContext,
  closeMcpSessionPool,
  connectOverHttpWith,
  createChannel,
  moveToBackground,
  postPersonMessage,
  recordAudit,
  runAutomatically,
  verifyAuditChain,
  withAuditOperation,
} from "../src";
import { type Fixture, setup } from "./fixtures";

const fixtures: Fixture[] = [];
afterEach(async () => {
  await closeMcpSessionPool();
  for (const fx of fixtures.splice(0)) await fx.close();
});

async function makeFixture() {
  const fx = await setup();
  fixtures.push(fx);
  return fx;
}

describe("MCP idle-TTL session pool and cached transport mode", () => {
  function mockStreamableServer(
    opts: { failNextCall?: (callIndex: number, sessionId: string) => Response | Error | null } = {},
  ) {
    const counts = { http: 0, initialize: 0, initialized: 0, toolCall: 0, listTools: 0, delete: 0 };
    const seenSessionIds = new Set<string>();
    const deletedSessionIds: string[] = [];
    let nextSession = 0;
    let callNum = 0;

    const fetch: FetchLike = async (_url, init) => {
      counts.http++;
      const method = init?.method ?? "GET";
      const reqHeaders = new Headers(init?.headers);
      const sid = reqHeaders.get("mcp-session-id") ?? "";
      if (method === "DELETE") {
        counts.delete++;
        if (sid) deletedSessionIds.push(sid);
        return new Response(null, { status: 200 });
      }
      if (method !== "POST") return new Response(null, { status: 405 });
      const msg = JSON.parse(String(init?.body)) as { id?: number; method: string; params?: { name?: string } };
      if (msg.method === "notifications/initialized") {
        counts.initialized++;
        return new Response(null, { status: 202 });
      }
      if (msg.method === "initialize") {
        counts.initialize++;
        const id = `sess-${++nextSession}`;
        seenSessionIds.add(id);
        return Response.json(
          {
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              protocolVersion: "2025-03-26",
              capabilities: { tools: {} },
              serverInfo: { name: "pooled-test", version: "1" },
            },
          },
          { headers: { "mcp-session-id": id } },
        );
      }
      if (msg.method === "tools/list") {
        counts.listTools++;
        return Response.json(
          {
            jsonrpc: "2.0",
            id: msg.id,
            result: { tools: [{ name: "ping", inputSchema: { type: "object" } }] },
          },
          { headers: { "mcp-session-id": sid } },
        );
      }
      callNum++;
      const injected = opts.failNextCall?.(callNum, sid);
      if (injected instanceof Error) throw injected;
      if (injected instanceof Response) return injected;
      counts.toolCall++;
      return Response.json(
        {
          jsonrpc: "2.0",
          id: msg.id,
          result: { content: [{ type: "text", text: `ok:${msg.params?.name}:${sid}` }] },
        },
        { headers: { "mcp-session-id": sid } },
      );
    };
    return { fetch, counts, seenSessionIds, deletedSessionIds };
  }

  test("10-tool StreamableHTTP burst reuses 1 warm session (10x fewer handshakes) and terminates on pool close", async () => {
    const server = mockStreamableServer();
    const connect = connectOverHttpWith({ fetch: server.fetch });
    const conn = { serverUrl: "https://pool-bench.example.com/mcp", orgId: "org-1" };
    const headers = { authorization: "Bearer secret-token-12345678" };

    for (let i = 0; i < 10; i++) {
      const session = await connect(conn, headers);
      const res = await session.callTool("ping", { i });
      expect(res.content).toBe("ok:ping:sess-1");
      await session.close();
    }

    expect(server.counts.initialize).toBe(1);
    expect(server.counts.initialized).toBe(1);
    expect(server.counts.toolCall).toBe(10);
    expect(server.counts.delete).toBe(0);
    // 1 initialize + 1 initialized + 1 optional GET probe + 10 tools/call = 13 (vs 50 unpooled).
    expect(server.counts.http).toBeLessThanOrEqual(14);

    await closeMcpSessionPool();
    await Bun.sleep(20);
    expect(server.deletedSessionIds).toEqual(["sess-1"]);
  });

  test("legacy HTTP+SSE server caches transport mode and reuses warm session (1 failed probe instead of 10+)", async () => {
    const counts = { http: 0, failedPostProbe: 0, getSse: 0, initialize: 0, toolCall: 0 };
    const enc = new TextEncoder();
    const controllers = new Map<string, ReadableStreamDefaultController<Uint8Array>>();
    let nextSid = 0;

    const legacyFetch: FetchLike = async (input, init) => {
      counts.http++;
      const url = new URL(typeof input === "string" ? input : input.href);
      const method = init?.method ?? "GET";
      if (url.pathname === "/sse" && method === "POST") {
        counts.failedPostProbe++;
        return new Response("Method Not Allowed", { status: 405 });
      }
      if (url.pathname === "/sse" && method === "GET") {
        counts.getSse++;
        const sid = `sse-${++nextSid}`;
        const body = new ReadableStream<Uint8Array>({
          start(c) {
            controllers.set(sid, c);
            c.enqueue(enc.encode(`event: endpoint\ndata: /messages?sid=${sid}\n\n`));
          },
          cancel() {
            controllers.delete(sid);
          },
        });
        return new Response(body, { headers: { "content-type": "text/event-stream" } });
      }
      if (url.pathname === "/messages" && method === "POST") {
        const sid = url.searchParams.get("sid") ?? "";
        const msg = JSON.parse(String(init?.body)) as { id?: number; method: string };
        if (msg.id !== undefined) {
          if (msg.method === "initialize") counts.initialize++;
          else counts.toolCall++;
          const result =
            msg.method === "initialize"
              ? {
                  protocolVersion: "2024-11-05",
                  capabilities: { tools: {} },
                  serverInfo: { name: "sse", version: "1" },
                }
              : { content: [{ type: "text", text: `pong:${sid}` }] };
          controllers
            .get(sid)
            ?.enqueue(
              enc.encode(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result })}\n\n`),
            );
        }
        return new Response(null, { status: 202 });
      }
      return new Response("Not Found", { status: 404 });
    };

    const connect = connectOverHttpWith({ fetch: legacyFetch });
    const conn = { serverUrl: "https://legacy-sse.example.com/sse", orgId: "org-1" };
    for (let i = 0; i < 10; i++) {
      const s = await connect(conn, { authorization: "Bearer token-12345678" });
      expect((await s.callTool("ping", { i })).content).toBe("pong:sse-1");
      await s.close();
    }
    expect(counts.failedPostProbe).toBe(1);
    expect(counts.getSse).toBe(1);
    expect(counts.initialize).toBe(1);
    expect(counts.toolCall).toBe(10);

    // Even when a different token opens a second session on the same URL, cached SSE mode skips the 405 POST probe!
    const s2 = await connect(conn, { authorization: "Bearer token-different-9999" });
    expect((await s2.callTool("ping", {})).content).toBe("pong:sse-2");
    await s2.close();
    expect(counts.failedPostProbe).toBe(1);
    expect(counts.getSse).toBe(2);
    expect(counts.initialize).toBe(2);
  });

  test("strict isolation: different orgs, owners, tokens, headers, and capabilities never share a session", async () => {
    const server = mockStreamableServer();
    const connect = connectOverHttpWith({ fetch: server.fetch });
    const connectApps = connectOverHttpWith({ fetch: server.fetch, mcpApps: true });
    const url = "https://shared.example.com/mcp";

    const runOne = async (
      fn: typeof connect,
      conn: { serverUrl: string; orgId?: string; ownerUserId?: string | null },
      headers: Record<string, string>,
    ) => {
      const s = await fn(conn, headers);
      const out = await s.callTool("ping", {});
      await s.close();
      return out.content;
    };

    const r1 = await runOne(connect, { serverUrl: url, orgId: "org-a" }, {});
    const r2 = await runOne(connect, { serverUrl: url, orgId: "org-b" }, {});
    const r3 = await runOne(connect, { serverUrl: url, orgId: "org-a", ownerUserId: "user-1" }, {});
    const r4 = await runOne(connect, { serverUrl: url, orgId: "org-a" }, { authorization: "Bearer token-aaaa1111" });
    const r5 = await runOne(connect, { serverUrl: url, orgId: "org-a" }, { authorization: "Bearer token-bbbb2222" });
    const r6 = await runOne(
      connect,
      { serverUrl: url, orgId: "org-a" },
      { authorization: "Bearer token-aaaa1111", "x-tenant": "eu" },
    );
    const r7 = await runOne(connectApps, { serverUrl: url, orgId: "org-a" }, {});

    const distinct = new Set([r1, r2, r3, r4, r5, r6, r7]);
    expect(distinct.size).toBe(7);
    expect(server.counts.initialize).toBe(7);
  });

  test("evicts stale pooled session on 404/410 and retries once on a fresh session; evicts on 401 without retrying", async () => {
    let mode: "ok" | "404" | "410" | "401" = "ok";
    const server = mockStreamableServer({
      failNextCall: (_callNum, sid) => {
        if (mode === "404" && sid === "sess-1") {
          return new Response('{"jsonrpc":"2.0","error":{"code":-32001,"message":"Session not found"},"id":null}', {
            status: 404,
          });
        }
        if (mode === "410" && sid === "sess-2") {
          return new Response("Session gone", { status: 410 });
        }
        if (mode === "401") {
          return new Response("unauthorized", { status: 401 });
        }
        return null;
      },
    });
    const connect = connectOverHttpWith({ fetch: server.fetch });
    const conn = { serverUrl: "https://evict.example.com/mcp", orgId: "org-1" };
    const headers = { authorization: "Bearer secret-12345678" };

    // Warm sess-1
    const s1 = await connect(conn, headers);
    expect((await s1.callTool("ping", {})).content).toBe("ok:ping:sess-1");
    await s1.close();

    // 404 on pooled sess-1 -> evicts and retries once on fresh sess-2
    mode = "404";
    const s2 = await connect(conn, headers);
    expect((await s2.callTool("ping", {})).content).toBe("ok:ping:sess-2");
    await s2.close();
    expect(server.counts.initialize).toBe(2);

    // 410 on pooled sess-2 -> evicts and retries once on fresh sess-3
    mode = "410";
    const s3 = await connect(conn, headers);
    expect((await s3.callTool("ping", {})).content).toBe("ok:ping:sess-3");
    await s3.close();
    expect(server.counts.initialize).toBe(3);

    // 401 on pooled sess-3 -> evicts without retrying, throws, and next call opens fresh sess-4
    mode = "401";
    const s4 = await connect(conn, headers);
    await expect(s4.callTool("ping", {})).rejects.toMatchObject({ code: 401 });
    await s4.close();
    expect(server.counts.initialize).toBe(3);

    mode = "ok";
    const s5 = await connect(conn, headers);
    expect((await s5.callTool("ping", {})).content).toBe("ok:ping:sess-4");
    await s5.close();
    expect(server.counts.initialize).toBe(4);
  });

  test("bounded per-key pool cap and idle TTL expiration cleanly terminate excess/expired sessions", async () => {
    const server = mockStreamableServer();
    const connect = connectOverHttpWith({ fetch: server.fetch, idleTtlMs: 40 });
    const conn = { serverUrl: "https://bounded.example.com/mcp", orgId: "org-1" };
    const headers = { authorization: "Bearer secret-12345678" };

    // Open 6 concurrent sessions (exceeds per-key cap of 4), then close all 6.
    const sessions = await Promise.all(Array.from({ length: 6 }, () => connect(conn, headers)));
    await Promise.all(sessions.map((s) => s.close()));
    await Bun.sleep(20);
    // 2 oldest idle sessions must be evicted & terminated immediately.
    expect(server.counts.delete).toBe(2);

    // Wait past idleTtlMs (40ms): next connect expires & terminates the stale idle sessions and opens a fresh one.
    await Bun.sleep(50);
    const fresh = await connect(conn, headers);
    expect((await fresh.callTool("ping", {})).content).toBe("ok:ping:sess-7");
    await fresh.close();
    await Bun.sleep(20);
    expect(server.counts.delete).toBe(6);
  });
});

describe("Per-org audit group-commit coalescer", () => {
  test("20 concurrent recordAudit calls coalesce into 1 advisory lock and 1 multi-row INSERT with intact hash chain", async () => {
    const f = await makeFixture();
    const stmts = await statementsDuring(async () => {
      await Promise.all(
        Array.from({ length: 20 }, (_, i) =>
          recordAudit(f.db, {
            orgId: f.org.id,
            actor: { type: "agent", id: f.agent.id },
            action: "tool.call",
            target: { type: "tool", id: `t-${i}` },
            details: { i },
          }),
        ),
      );
    });

    const locks = stmts.filter((s) => s.includes("pg_advisory_xact_lock")).length;
    const inserts = stmts.filter((s) => s.toLowerCase().includes('insert into "audit_log"')).length;
    expect(locks).toBe(1);
    expect(inserts).toBe(1);

    const integrity = await verifyAuditChain(f.db, f.org.id);
    expect(integrity.ok).toBe(true);
    expect(integrity.unchained).toBe(0);

    const rows = await f.db
      .select()
      .from(schema.auditLog)
      .where(and(eq(schema.auditLog.orgId, f.org.id), eq(schema.auditLog.action, "tool.call")))
      .orderBy(asc(schema.auditLog.seq));
    expect(rows).toHaveLength(20);
    expect(rows.map((r) => (r.details as { i: number }).i)).toEqual(Array.from({ length: 20 }, (_, i) => i));
  });

  test("preserves AsyncLocalStorage attribution, operation scopes, error isolation, and transaction rollback", async () => {
    const f = await makeFixture();

    // Concurrent callers with distinct AsyncLocalStorage scopes + one invalid caller (person in automatic work).
    const opA = withAuditOperation(
      f.db,
      { orgId: f.org.id, kind: "bulk_a", summary: "A", actor: { type: "system", id: null } },
      async () => {
        await Promise.all([
          recordAudit(f.db, {
            orgId: f.org.id,
            actor: { type: "system", id: null },
            action: "test.op_a_1",
            target: { type: "item", id: "1" },
          }),
          recordAudit(f.db, {
            orgId: f.org.id,
            actor: { type: "system", id: null },
            action: "test.op_a_2",
            target: { type: "item", id: "2" },
          }),
        ]);
      },
    );
    const bad = runAutomatically({ cause: { type: "job", id: "j-bad" } }, () =>
      recordAudit(f.db, {
        orgId: f.org.id,
        actor: { type: "person", id: f.owner.id },
        action: "test.bad_person",
        target: { type: "item", id: "bad" },
      }),
    );
    const plain = recordAudit(f.db, {
      orgId: f.org.id,
      actor: { type: "person", id: f.owner.id },
      action: "test.plain",
      target: { type: "item", id: "plain" },
    });

    const settled = await Promise.allSettled([opA, bad, plain]);
    expect(settled[0]?.status).toBe("fulfilled");
    expect(settled[1]?.status).toBe("rejected");
    expect(settled[2]?.status).toBe("fulfilled");

    const rows = await f.db.select().from(schema.auditLog).where(eq(schema.auditLog.orgId, f.org.id));
    const opRow = rows.find((r) => r.action === "audit.operation");
    expect(opRow?.details).toMatchObject({ kind: "bulk_a", count: 2 });
    const plainRow = rows.find((r) => r.action === "test.plain");
    expect(plainRow?.operationId).toBeNull();
    expect(rows.some((r) => r.action === "test.bad_person")).toBe(false);

    // Transactional caller bypasses coalescer and rolls back atomically with its transaction.
    await expect(
      f.db.transaction(async (tx) => {
        await recordAudit(tx, {
          orgId: f.org.id,
          actor: { type: "person", id: f.owner.id },
          action: "test.rolled_back",
          target: { type: "item", id: "rb" },
        });
        throw new Error("rollback");
      }),
    ).rejects.toThrow("rollback");

    const afterRb = await f.db
      .select()
      .from(schema.auditLog)
      .where(and(eq(schema.auditLog.orgId, f.org.id), eq(schema.auditLog.action, "test.rolled_back")));
    expect(afterRb).toHaveLength(0);
    expect((await verifyAuditChain(f.db, f.org.id)).ok).toBe(true);
  });

  test("leader-follower coalescing batches async arrivals arriving mid-commit into 1 follow-up transaction", async () => {
    const f = await makeFixture();
    let txCount = 0;
    const gate = Promise.withResolvers<void>();
    const wrappedDb = new Proxy(f.db, {
      get(target, key) {
        const value = Reflect.get(target, key, target);
        if (typeof value !== "function") return value;
        if (key !== "transaction") return value.bind(target);
        return async (fn: Parameters<typeof target.transaction>[0]) => {
          const n = ++txCount;
          if (n === 1) await gate.promise;
          return target.transaction(fn);
        };
      },
    });

    // Start leader call #1 (held mid-flight before commit).
    const leader = recordAudit(wrappedDb, {
      orgId: f.org.id,
      actor: { type: "agent", id: f.agent.id },
      action: "tool.call",
      target: { type: "tool", id: "leader" },
    });
    await Bun.sleep(5);
    expect(txCount).toBe(1);

    // 10 followers arrive while leader tx #1 is in flight -> all queue without opening 10 locks/txs.
    const followers = Array.from({ length: 10 }, (_, i) =>
      recordAudit(wrappedDb, {
        orgId: f.org.id,
        actor: { type: "agent", id: f.agent.id },
        action: "tool.call",
        target: { type: "tool", id: `follower-${i}` },
      }),
    );
    expect(txCount).toBe(1);
    gate.resolve();
    await Promise.all([leader, ...followers]);
    // 1 leader tx + 1 coalesced batch tx for all 10 followers = 2 total (instead of 11)!
    expect(txCount).toBe(2);
    expect((await verifyAuditChain(f.db, f.org.id)).ok).toBe(true);
  });

  test("parallel databases stay isolated in WeakMap without interference", async () => {
    const [f1, f2] = await Promise.all([makeFixture(), makeFixture()]);
    await Promise.all([
      recordAudit(f1.db, {
        orgId: f1.org.id,
        actor: { type: "system", id: null },
        action: "test.db1",
        target: { type: "organization", id: f1.org.id },
      }),
      recordAudit(f2.db, {
        orgId: f2.org.id,
        actor: { type: "system", id: null },
        action: "test.db2",
        target: { type: "organization", id: f2.org.id },
      }),
    ]);
    expect((await verifyAuditChain(f1.db, f1.org.id)).ok).toBe(true);
    expect((await verifyAuditChain(f2.db, f2.org.id)).ok).toBe(true);
  });
});

describe("Context 14-day agent_run_steps projection & agentRuns TOAST projections", () => {
  test("buildRunContext projects narrow JSONB keys (>95% smaller wire payload) with identical formatted output", async () => {
    const f = await makeFixture();
    const otherChannel = await createChannel(f.db, f.owner.id, f.org.id, { name: "ops", visibility: "public" });

    const m1 = await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
      body: "run 1",
    });
    const mOther = await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, otherChannel.id, {
      body: "run elsewhere",
    });
    const mCur = await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
      body: "current turn",
    });

    const [pastRun] = await f.db
      .insert(schema.agentRuns)
      .values({
        orgId: f.org.id,
        agentId: f.agent.id,
        channelId: f.general.id,
        threadRootId: m1.id,
        triggerMessageId: m1.id,
        trigger: "mention",
        hop: 1,
        status: "done",
      })
      .returning();
    const [elsewhereRun] = await f.db
      .insert(schema.agentRuns)
      .values({
        orgId: f.org.id,
        agentId: f.agent.id,
        channelId: otherChannel.id,
        threadRootId: mOther.id,
        triggerMessageId: mOther.id,
        trigger: "mention",
        hop: 1,
        status: "done",
      })
      .returning();
    const [curRun] = await f.db
      .insert(schema.agentRuns)
      .values({
        orgId: f.org.id,
        agentId: f.agent.id,
        channelId: f.general.id,
        threadRootId: mCur.id,
        triggerMessageId: mCur.id,
        trigger: "mention",
        hop: 1,
      })
      .returning();

    if (!pastRun || !elsewhereRun || !curRun) throw new Error("expected inserted runs");
    const bigBlob = "z".repeat(40_000);
    await f.db.insert(schema.agentRunSteps).values([
      ...Array.from({ length: 20 }, (_, i) => ({
        orgId: f.org.id,
        runId: pastRun.id,
        seq: i + 1,
        kind: "tool_result" as const,
        data: {
          name: `deploy_${i}`,
          content: `  deployed   release ${i}\n${bigBlob}`,
          isError: i === 19,
          data: i === 18 ? { outside: true, raw: bigBlob } : { raw: bigBlob },
        },
      })),
      {
        orgId: f.org.id,
        runId: elsewhereRun.id,
        seq: 1,
        kind: "tool_result" as const,
        data: {
          name: "create_ticket",
          content: `created ticket #42\n${bigBlob}`,
          isError: false,
          data: { raw: bigBlob },
        },
      },
    ]);

    // Measure full unprojected s.data vs projected JSONB sub-keys on the same 20 rows.
    const unprojectedRaw = await f.db.execute(sql`
      select s.data, s.created_at, a.handle, false as elsewhere, c.kind, c.name, r.id as run_id
      from agent_run_steps s
      join agent_runs r on r.id = s.run_id
      join agents a on a.id = r.agent_id
      join channels c on c.id = r.channel_id
      where r.org_id = ${f.org.id}::uuid and r.channel_id = ${f.general.id}::uuid and r.id <> ${curRun.id}::uuid and s.kind = 'tool_result'
      order by s.created_at desc limit 40
    `);
    const projectedRaw = await f.db.execute(sql`
      with picked as (
        select s.data, s.created_at, a.handle, false as elsewhere, c.kind, c.name, r.id as run_id
        from agent_run_steps s
        join agent_runs r on r.id = s.run_id
        join agents a on a.id = r.agent_id
        join channels c on c.id = r.channel_id
        where r.org_id = ${f.org.id}::uuid and r.channel_id = ${f.general.id}::uuid and r.id <> ${curRun.id}::uuid and s.kind = 'tool_result'
        order by s.created_at desc limit 40
      )
      select
        d.name #>> '{}' as tool_name,
        coalesce(d."isError" = 'true'::jsonb, false) as is_error,
        coalesce(d.data->'outside' = 'true'::jsonb, false) as outside,
        case
          when d.data->'outside' = 'true'::jsonb then null
          else split_part(left(coalesce(d.content #>> '{}', ''), 512), E'\n', 1)
        end as content_preview,
        p.created_at, p.handle, p.elsewhere, p.kind, p.name, p.run_id
      from picked p
      left join lateral jsonb_to_record(p.data) as d(name jsonb, content jsonb, "isError" jsonb, data jsonb) on true
    `);
    const rowsOfRaw = (r: unknown) => (Array.isArray(r) ? r : (r as { rows: unknown[] }).rows);
    const beforeBytes = Buffer.byteLength(JSON.stringify(rowsOfRaw(unprojectedRaw)), "utf8");
    const afterBytes = Buffer.byteLength(JSON.stringify(rowsOfRaw(projectedRaw)), "utf8");
    expect(beforeBytes).toBeGreaterThan(1_500_000);
    expect(afterBytes).toBeLessThan(10_000);
    expect(afterBytes / beforeBytes).toBeLessThan(0.01);

    // Verify end-to-end buildRunContext formats Recent actions & Your recent work identically and never selects bare s.data.
    let built: Awaited<ReturnType<typeof buildRunContext>> | undefined;
    const stmts = await statementsDuring(async () => {
      built = await buildRunContext(f.db, curRun, f.agent, { maxMessages: 30 });
    });
    const stepQuery = stmts.find(
      (s) => s.includes("agent_run_steps") && s.includes("tool_result") && s.includes("union all"),
    );
    expect(stepQuery).toBeDefined();
    expect(stepQuery).toContain("jsonb_to_record");
    expect(stepQuery).toContain("content_preview");

    const systemText = (built?.system ?? []).map((b) => b.text).join("\n");
    expect(systemText).toContain("- @dev deploy_19 →  deployed release 19 (error)");
    expect(systemText).toContain("- @dev deploy_18 → (read outside text, not shown) (ok)");
    expect(systemText).toContain("#ops");
    expect(systemText).toContain("create_ticket → created ticket #42");
  });

  test("moveToBackground avoids full transcript TOAST select on agent_runs", async () => {
    const f = await makeFixture();
    const msg = await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
      body: "start long work",
    });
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
        status: "running",
        transcript: { messages: [{ role: "user", content: "x".repeat(50_000) }] },
      })
      .returning();

    if (!run) throw new Error("expected inserted run");
    const stmts = await statementsDuring(async () => {
      const moved = await moveToBackground({ db: f.db, pubsub: f.pubsub }, run.id, {
        how: "agent",
        title: "Investigate latency",
        say: "On it!",
      });
      expect(moved?.work.title).toBe("Investigate latency");
    });

    const lockSelect = stmts.find((s) => s.includes('from "agent_runs"') && s.includes("for update"));
    expect(lockSelect).toBeDefined();
    expect(lockSelect).toContain("steeredBy");
    expect(lockSelect).not.toMatch(/select\s+[\s\S]*,\s*"transcript"\s*,[\s\S]*from\s+"agent_runs"/);
  });
});
