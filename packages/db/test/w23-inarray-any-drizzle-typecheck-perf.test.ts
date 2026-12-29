import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PGlite, protocol } from "@electric-sql/pglite";
import {
  aliasedTable,
  and,
  type Database,
  eq,
  inArray,
  not,
  notInArray,
  openPglite,
  rowsOf,
  schema,
  sql,
} from "../src";
import { StatementCachePGlite } from "../src/pglite-statements";
import { createTestDatabase, statementsDuring } from "./pglite";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

async function openTestDb() {
  const handle = await createTestDatabase();
  cleanups.push(() => handle.close());
  return handle;
}

const DESCRIBE_PORTAL_BYTES = protocol.serialize.describe({ type: "P" });

function containsSubarray(haystack: Uint8Array, needle: Uint8Array): boolean {
  outer: for (let i = 0; i <= haystack.length - needle.length; i++) {
    for (let j = 0; j < needle.length; j++) {
      if (haystack[i + j] !== needle[j]) continue outer;
    }
    return true;
  }
  return false;
}

describe("inArray / notInArray parameterized PG array expressions", () => {
  test("varying array lengths N=1..50 emit a single SQL shape and compile 1 prepared statement", async () => {
    const { db, pglite } = await openTestDb();
    const [org] = await db.insert(schema.organizations).values({ name: "Acme" }).returning();
    if (!org) throw new Error("missing org");
    const [channel] = await db.insert(schema.channels).values({ orgId: org.id, name: "general" }).returning();
    if (!channel) throw new Error("missing channel");
    const [agent] = await db
      .insert(schema.agents)
      .values({ orgId: org.id, name: "Dev", handle: "dev", model: "claude-sonnet-5-5" })
      .returning();
    if (!agent) throw new Error("missing agent");

    const runIds: string[] = [];
    for (let i = 0; i < 50; i++) {
      const [run] = await db
        .insert(schema.agentRuns)
        .values({
          orgId: org.id,
          channelId: channel.id,
          agentId: agent.id,
          threadRootId: channel.id,
          triggerMessageId: crypto.randomUUID(),
          trigger: "mention",
          hop: i % 5,
          status: i % 2 === 0 ? "done" : "failed",
        })
        .returning({ id: schema.agentRuns.id });
      if (run) runIds.push(run.id);
    }

    const beforeKept =
      !process.env.TEST_DATABASE_URL && pglite instanceof StatementCachePGlite ? pglite.keptStatements : null;

    const inSqls = await statementsDuring(async () => {
      for (let n = 1; n <= 50; n++) {
        const subset = runIds.slice(0, n);
        const rows = await db
          .select({ id: schema.agentRuns.id })
          .from(schema.agentRuns)
          .where(inArray(schema.agentRuns.id, subset));
        expect(rows).toHaveLength(n);
      }
    });

    expect(new Set(inSqls).size).toBe(1);
    expect(inSqls[0]).toContain("= any($1::uuid[])");

    if (beforeKept !== null && pglite instanceof StatementCachePGlite) {
      expect(pglite.keptStatements - beforeKept).toBe(1);
    }

    const beforeNotInKept =
      !process.env.TEST_DATABASE_URL && pglite instanceof StatementCachePGlite ? pglite.keptStatements : null;

    const notInSqls = await statementsDuring(async () => {
      for (let n = 1; n <= 50; n++) {
        const subset = runIds.slice(0, n);
        const rows = await db
          .select({ id: schema.agentRuns.id })
          .from(schema.agentRuns)
          .where(and(eq(schema.agentRuns.orgId, org.id), notInArray(schema.agentRuns.id, subset)));
        expect(rows).toHaveLength(50 - n);
      }
    });

    expect(new Set(notInSqls).size).toBe(1);
    expect(notInSqls[0]).toContain("<> all($2::uuid[])");

    if (beforeNotInKept !== null && pglite instanceof StatementCachePGlite) {
      expect(pglite.keptStatements - beforeNotInKept).toBe(1);
    }
  });

  test("preserves exact SQL semantics for empty lists, NULL rows, null values, special chars, enums, integers, subqueries, and expressions", async () => {
    const { db } = await openTestDb();
    const uEmpty = { id: "u-empty", email: "empty@example.com", name: "", workArea: "h0" };
    const uNullWord = { id: "u-null-word", email: "nullword@example.com", name: "NULL", workArea: "h1" };
    const uLowerNull = { id: "u-lower-null", email: "lowernull@example.com", name: "null", workArea: "h2" };
    const uSpecial = { id: "u-special", email: "special@example.com", name: "a\"b\\c,d{e}\nf'g", workArea: "h3" };
    const uPlain = { id: "u-plain", email: "plain@example.com", name: "Ana", workArea: "h4" };
    const uNullHandle = { id: "u-null-handle", email: "nohandle@example.com", name: "Bia", workArea: null };
    const specialUsers = [uEmpty, uNullWord, uLowerNull, uSpecial, uPlain, uNullHandle];
    await db.insert(schema.users).values(specialUsers);

    // Empty arrays match Drizzle: inArray -> false, notInArray -> true (including rows with NULL column values).
    expect(
      await db.select({ id: schema.users.id }).from(schema.users).where(inArray(schema.users.workArea, [])),
    ).toEqual([]);
    expect(
      (await db.select({ id: schema.users.id }).from(schema.users).where(notInArray(schema.users.workArea, []))).length,
    ).toBe(specialUsers.length);

    // NULL column semantics: both inArray and notInArray exclude rows where the column is NULL.
    const notInHandles = await db
      .select({ id: schema.users.id })
      .from(schema.users)
      .where(notInArray(schema.users.workArea, ["h0", "h1", "h2", "h3"]));
    expect(notInHandles.map((r) => r.id)).toEqual(["u-plain"]);

    // Special text characters (quotes, backslashes, commas, braces, newlines, empty string, literal "NULL").
    const matchedSpecial = await db
      .select({ id: schema.users.id })
      .from(schema.users)
      .where(inArray(schema.users.name, ["", "NULL", "null", "a\"b\\c,d{e}\nf'g"]));
    expect(matchedSpecial.map((r) => r.id).sort()).toEqual(["u-empty", "u-lower-null", "u-null-word", "u-special"]);

    const excludedSpecial = await db
      .select({ id: schema.users.id })
      .from(schema.users)
      .where(notInArray(schema.users.name, ["", "NULL", "null", "a\"b\\c,d{e}\nf'g"]));
    expect(excludedSpecial.map((r) => r.id).sort()).toEqual(["u-null-handle", "u-plain"]);

    // Negation via not(inArray(...)) and not(notInArray(...)).
    const negatedIn = await db
      .select({ id: schema.users.id })
      .from(schema.users)
      .where(not(inArray(schema.users.id, ["u-empty", "u-null-word", "u-lower-null", "u-special", "u-null-handle"])));
    expect(negatedIn.map((r) => r.id)).toEqual(["u-plain"]);

    const negatedNotIn = await db
      .select({ id: schema.users.id })
      .from(schema.users)
      .where(not(notInArray(schema.users.id, ["u-plain"])));
    expect(negatedNotIn.map((r) => r.id)).toEqual(["u-plain"]);

    // Array containing null delegates to Drizzle (matches exact SQL IN / NOT IN NULL semantics).
    const withNullIn = await db
      .select({ id: schema.users.id })
      .from(schema.users)
      .where(inArray(schema.users.id, ["u-plain", null as unknown as string]));
    expect(withNullIn.map((r) => r.id)).toEqual(["u-plain"]);

    const withNullNotIn = await db
      .select({ id: schema.users.id })
      .from(schema.users)
      .where(notInArray(schema.users.id, ["u-plain", null as unknown as string]));
    expect(withNullNotIn).toEqual([]);

    // Subquery (SQLWrapper) delegates cleanly.
    const sub = db.select({ id: schema.users.id }).from(schema.users).where(eq(schema.users.name, "Ana"));
    const fromSub = await db.select({ id: schema.users.id }).from(schema.users).where(inArray(schema.users.id, sub));
    expect(fromSub.map((r) => r.id)).toEqual(["u-plain"]);

    // Non-column SQL expression delegates cleanly.
    const fromExpr = await db
      .select({ id: schema.users.id })
      .from(schema.users)
      .where(inArray(sql`lower(${schema.users.name})`, ["ana", "bia"]));
    expect(fromExpr.map((r) => r.id).sort()).toEqual(["u-null-handle", "u-plain"]);

    // Aliased table + pgEnum + integer columns.
    const [org] = await db.insert(schema.organizations).values({ name: "EnumOrg" }).returning();
    if (!org) throw new Error("missing org");
    const [channel] = await db.insert(schema.channels).values({ orgId: org.id, name: "c1" }).returning();
    if (!channel) throw new Error("missing channel");
    const [agent] = await db
      .insert(schema.agents)
      .values({ orgId: org.id, name: "A", handle: "a", model: "m" })
      .returning();
    if (!agent) throw new Error("missing agent");

    await db.insert(schema.agentRuns).values([
      {
        orgId: org.id,
        channelId: channel.id,
        agentId: agent.id,
        threadRootId: channel.id,
        triggerMessageId: crypto.randomUUID(),
        trigger: "mention",
        hop: 0,
        status: "queued",
      },
      {
        orgId: org.id,
        channelId: channel.id,
        agentId: agent.id,
        threadRootId: channel.id,
        triggerMessageId: crypto.randomUUID(),
        trigger: "dm",
        hop: 2,
        status: "done",
      },
      {
        orgId: org.id,
        channelId: channel.id,
        agentId: agent.id,
        threadRootId: channel.id,
        triggerMessageId: crypto.randomUUID(),
        trigger: "router",
        hop: 4,
        status: "failed",
      },
    ]);

    const r = aliasedTable(schema.agentRuns, "r");
    const enumAndIntSql = await statementsDuring(async () => {
      const matched = await db
        .select({ hop: r.hop, status: r.status })
        .from(r)
        .where(and(eq(r.orgId, org.id), inArray(r.status, ["queued", "done"]), inArray(r.hop, [0, 2])));
      expect(matched.map((x) => x.status).sort()).toEqual(["done", "queued"]);

      const excluded = await db
        .select({ hop: r.hop, status: r.status })
        .from(r)
        .where(and(eq(r.orgId, org.id), notInArray(r.status, ["queued", "done"])));
      expect(excluded.map((x) => x.status)).toEqual(["failed"]);
    });
    expect(enumAndIntSql[0]).toContain('= any($2::"agent_run_status"[])');
    expect(enumAndIntSql[0]).toContain("= any($3::integer[])");
    expect(enumAndIntSql[1]).toContain('<> all($2::"agent_run_status"[])');
  });
});

describe("PGlite DESCRIBE_PORTAL elimination and planner tuning", () => {
  test("StatementCachePGlite skips DESCRIBE_PORTAL on cached SELECT and DML executions while preserving parity", async () => {
    const plain = new PGlite();
    const kept = new StatementCachePGlite();
    cleanups.push(async () => {
      await Promise.all([plain.close(), kept.close()]);
    });

    for (const pg of [plain, kept]) {
      await pg.exec("create table items (id int primary key, label text not null)");
      await pg.exec("insert into items values (1, 'one'), (2, 'two')");
    }

    const sent: Uint8Array[] = [];
    const spy = spyOn(kept, "execProtocolStream").mockImplementation(function (
      this: StatementCachePGlite,
      message,
      options,
    ) {
      sent.push(message);
      return PGlite.prototype.execProtocolStream.call(this, message, options);
    });
    cleanups.push(() => spy.mockRestore());

    // First call parses + describes statement, then executes without DESCRIBE_PORTAL; subsequent calls skip both.
    for (let i = 0; i < 4; i++) {
      const a = await kept.query("select id, label from items where id = $1", [(i % 2) + 1]);
      const b = await plain.query("select id, label from items where id = $1", [(i % 2) + 1]);
      expect(a).toEqual(b);

      const u1 = await kept.query("update items set label = $2 where id = $1", [1, `v${i}`]);
      const u2 = await plain.query("update items set label = $2 where id = $1", [1, `v${i}`]);
      expect(u1).toEqual(u2);
    }

    expect(sent.some((msg) => containsSubarray(msg, DESCRIBE_PORTAL_BYTES))).toBe(false);

    // Schema change invalidates cached shape so newly added columns appear accurately.
    await kept.query("alter table items add column extra int default 7");
    const afterAlter = await kept.query("select * from items where id = $1", [1]);
    expect(afterAlter.fields.map((f) => f.name)).toEqual(["id", "label", "extra"]);
    expect(afterAlter.rows).toEqual([{ id: 1, label: "v3", extra: 7 }]);
  });

  test("openPglite configures SSD/RAM planner GUCs (random_page_cost=1.1, work_mem=16MB, jit=off)", async () => {
    const root = mkdtempSync(join(tmpdir(), "dougbot-pglite-guc-"));
    const folder = join(root, "db");
    const { pg, ready } = openPglite(folder);
    cleanups.push(async () => {
      await ready.catch(() => {});
      await pg.close();
      rmSync(root, { recursive: true, force: true });
    });
    await ready;
    const { rows } = await pg.query<{ name: string; setting: string }>(
      "select name, current_setting(name) as setting from unnest(array['random_page_cost', 'work_mem', 'jit']) as name",
    );
    expect(Object.fromEntries(rows.map((r) => [r.name, r.setting]))).toEqual({
      random_page_cost: "1.1",
      work_mem: "16MB",
      jit: "off",
    });
  });
});

describe("PG 18 index hygiene and SARGable UUID lookups", () => {
  test("installs notifications_inbox_waiting_idx and messages_thread_id_partial_idx and removes strictly redundant indexes", async () => {
    const { db } = await openTestDb();

    const added = rowsOf<{ indexname: string; indexdef: string }>(
      await db.execute(sql`
        select indexname, indexdef from pg_indexes
        where schemaname = 'public'
          and indexname in ('notifications_inbox_waiting_idx', 'messages_thread_id_partial_idx')
        order by indexname`),
    );
    expect(added.map((r) => r.indexname)).toEqual([
      "messages_thread_id_partial_idx",
      "notifications_inbox_waiting_idx",
    ]);
    expect(added[0]?.indexdef).toContain("WHERE (thread_id IS NOT NULL)");
    expect(added[1]?.indexdef).toContain("waiting DESC, updated_at DESC, id DESC");
    expect(added[1]?.indexdef).toContain("WHERE (done_at IS NULL)");

    const redundant = [
      "agent_runs_org_channel_idx",
      "outbox_due_idx",
      "outbox_leased_idx",
      "whatsapp_messages_chat",
      "search_documents_org_id_kind_index",
      "machines_org_id_index",
      "kanban_cards_board",
      "marketplace_installs_org_idx",
      "marketplace_listings_org_idx",
    ];
    const remainingRedundant = rowsOf<{ indexname: string }>(
      await db.execute(sql`
        select indexname from pg_indexes
        where schemaname = 'public' and indexname = any(${`{${redundant.join(",")}}`}::text[])`),
    );
    expect(remainingRedundant).toEqual([]);

    const covering = [
      "agent_runs_org_channel_created_index",
      "outbox_due_kind_idx",
      "outbox_leased_kind_idx",
      "whatsapp_messages_chat_order",
      "search_documents_org_id_kind_source_created_at_index",
      "machines_orgId_id_unique",
      "kanban_cards_board_archived",
      "marketplace_installs_item_idx",
      "marketplace_listings_org_kind_slug",
    ];
    const presentCovering = rowsOf<{ indexname: string }>(
      await db.execute(sql`
        select indexname from pg_indexes
        where schemaname = 'public' and indexname = any(${`{${covering.join(",")}}`}::text[])
        order by indexname`),
    );
    expect(presentCovering.map((r) => r.indexname)).toEqual([...covering].sort());
  });

  test("notifications inbox query plans Index Scan on notifications_inbox_waiting_idx without Sort", async () => {
    const { db } = await openTestDb();
    const [org] = await db.insert(schema.organizations).values({ name: "InboxOrg" }).returning();
    if (!org) throw new Error("missing org");
    await db.insert(schema.users).values({ id: "u-inbox", email: "inbox@example.com", name: "Inbox" });
    await db.insert(schema.notifications).values(
      Array.from({ length: 300 }, (_, i) => ({
        orgId: org.id,
        userId: "u-inbox",
        kind: "mention",
        waiting: i % 10 === 0,
        groupKey: `g-${i}`,
      })),
    );
    await db.execute(sql`analyze notifications`);

    const plan = rowsOf<{ "QUERY PLAN": string }>(
      await db.execute(sql`
        explain select id from notifications
        where org_id = ${org.id} and user_id = 'u-inbox' and done_at is null
        order by waiting desc, updated_at desc, id desc
        limit 50`),
    )
      .map((r) => r["QUERY PLAN"])
      .join("\n");

    expect(plan).toContain("notifications_inbox_waiting_idx");
    expect(plan).not.toContain("Sort  ");
  });

  test("guarded UUID casts use PK indexes and safely ignore malformed non-UUID JSONB values", async () => {
    const { db } = await openTestDb();
    const [org] = await db.insert(schema.organizations).values({ name: "UuidOrg" }).returning();
    if (!org) throw new Error("missing org");
    const [channel] = await db.insert(schema.channels).values({ orgId: org.id, name: "general" }).returning();
    if (!channel) throw new Error("missing channel");
    const [agent] = await db
      .insert(schema.agents)
      .values({ orgId: org.id, name: "Dev", handle: "dev", model: "m" })
      .returning();
    if (!agent) throw new Error("missing agent");
    const [run] = await db
      .insert(schema.agentRuns)
      .values({
        orgId: org.id,
        channelId: channel.id,
        agentId: agent.id,
        threadRootId: channel.id,
        triggerMessageId: channel.id,
        trigger: "mention",
        hop: 0,
        status: "running",
      })
      .returning();
    if (!run) throw new Error("missing run");

    const [firstApproval] = await db
      .insert(schema.approvals)
      .values(
        Array.from({ length: 300 }, (_, i) => ({
          orgId: org.id,
          runId: run.id,
          agentId: agent.id,
          channelId: channel.id,
          threadRootId: channel.id,
          toolUseId: `tu-${i}`,
          tool: "t",
          scope: "channel",
          params: {},
          title: "s",
          actionHash: "h",
          status: "pending" as const,
          expiresAt: new Date(Date.now() + 3_600_000),
        })),
      )
      .returning({ id: schema.approvals.id });
    if (!firstApproval) throw new Error("missing approval");
    const targetApprovalId = firstApproval.id;

    await db.insert(schema.auditLog).values([
      {
        orgId: org.id,
        actorType: "agent",
        action: "tool.call",
        targetType: "tool",
        outcome: "pending",
        details: { approvalId: targetApprovalId },
      },
      {
        orgId: org.id,
        actorType: "agent",
        action: "tool.call",
        targetType: "tool",
        outcome: "pending",
        details: { approvalId: "not-a-valid-uuid" },
      },
    ]);

    const [firstArtifact] = await db
      .insert(schema.artifacts)
      .values(
        Array.from({ length: 300 }, (_, i) => ({
          orgId: org.id,
          kind: "poll" as const,
          title: `a-${i}`,
          createdByType: "person" as const,
          createdById: "u-1",
          updatedByType: "person" as const,
          updatedById: "u-1",
        })),
      )
      .returning({ id: schema.artifacts.id });
    if (!firstArtifact) throw new Error("missing artifact");
    const pollId = firstArtifact.id;

    await db.insert(schema.messages).values([
      {
        orgId: org.id,
        channelId: channel.id,
        authorType: "agent",
        authorAgentId: agent.id,
        body: "poll",
        meta: { artifacts: [{ id: pollId }, { id: "not-a-uuid" }] },
      },
      {
        orgId: org.id,
        channelId: channel.id,
        authorType: "agent",
        authorAgentId: agent.id,
        body: "broken-id-only",
        meta: { artifacts: [{ id: "still-not-a-uuid" }] },
      },
    ]);
    await db.execute(sql`analyze approvals`);
    await db.execute(sql`analyze artifacts`);
    await db.execute(sql`analyze audit_log`);
    await db.execute(sql`analyze messages`);

    const uuidRe = sql.raw("'^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'");

    // Must match valid approval and skip malformed non-UUID without raising 22P02.
    const auditMatches = rowsOf<{ id: string }>(
      await db.execute(sql`
        select id from audit_log
        where org_id = ${org.id} and outcome = 'pending'
          and exists (select 1 from approvals where approvals.org_id = audit_log.org_id
            and approvals.id = (case when (audit_log.details->>'approvalId') ~ ${uuidRe}
              then (audit_log.details->>'approvalId')::uuid end)
            and approvals.status = 'pending')`),
    );
    expect(auditMatches).toHaveLength(1);

    await db.execute(sql`set enable_seqscan = off`);
    try {
      const auditPlan = rowsOf<{ "QUERY PLAN": string }>(
        await db.execute(sql`
          explain select id from audit_log
          where org_id = ${org.id} and outcome = 'pending'
            and exists (select 1 from approvals where approvals.org_id = audit_log.org_id
              and approvals.id = (case when (audit_log.details->>'approvalId') ~ ${uuidRe}
                then (audit_log.details->>'approvalId')::uuid end)
              and approvals.status = 'pending')`),
      )
        .map((r) => r["QUERY PLAN"])
        .join("\n");
      expect(auditPlan).toContain("approvals_pkey");

      const cardMatches = rowsOf<{ body: string }>(
        await db.execute(sql`
          select m.body from messages m
          where m.org_id = ${org.id}
            and exists (
              select 1 from jsonb_path_query(m.meta, '$.artifacts[*].id') as f(id)
              join artifacts a on a.org_id = m.org_id
                and a.id = (case when (f.id #>> '{}') ~ ${uuidRe} then (f.id #>> '{}')::uuid end)
              where a.deleted_at is null and a.kind in ('poll', 'choices'))`),
      );
      expect(cardMatches.map((r) => r.body)).toEqual(["poll"]);

      const cardPlan = rowsOf<{ "QUERY PLAN": string }>(
        await db.execute(sql`
          explain select m.body from messages m
          where m.org_id = ${org.id}
            and exists (
              select 1 from jsonb_path_query(m.meta, '$.artifacts[*].id') as f(id)
              join artifacts a on a.org_id = m.org_id
                and a.id = (case when (f.id #>> '{}') ~ ${uuidRe} then (f.id #>> '{}')::uuid end)
              where a.deleted_at is null and a.kind in ('poll', 'choices'))`),
      )
        .map((r) => r["QUERY PLAN"])
        .join("\n");
      expect(cardPlan).toContain("artifacts_pkey");
    } finally {
      await db.execute(sql`set enable_seqscan = on`);
    }
  });
});

// Compile-time check that Database is decoupled from the 335-table relational schema map.
type _AssertNoRelationalSchema = Database["_"]["fullSchema"] extends Record<string, never> ? true : false;
const _assertDbType: _AssertNoRelationalSchema = true;
void _assertDbType;
