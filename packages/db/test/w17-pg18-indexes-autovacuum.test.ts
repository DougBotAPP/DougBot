import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { PGlite } from "@electric-sql/pglite";
import { type Database, ensureMessagePartitions, rowsOf, schema, sql } from "../src";
import { autovacuum, STATISTICS_TARGETS } from "../src/autovacuum";
import { createTestDatabase } from "./pglite";

const EXPECTED_INDEXES = [
  "agent_mail_relay_inbox_acked_idx",
  "agent_questions_agent_org_idx",
  "agent_run_steps_run_kind_tool_use_seq_idx",
  "agent_runs_org_error_created_idx",
  "agent_runs_waiting_brain_machine_idx",
  "agent_runs_work_recovery_machine_idx",
  "app_grants_oauth_unused_idx",
  "app_sends_grant_id_idx",
  "approvals_agent_org_idx",
  "audit_log_org_guardrail_event_id_idx",
  "audit_log_org_non_tool_call_id_idx",
  "audit_log_org_refusal_created_idx",
  "channel_reads_user_id_idx",
  "jev_judgments_labeled_kind_created_idx",
  "machine_file_pulls_expires_at_idx",
  "message_client_ids_user_id_idx",
  "messages_org_channel_action_card_kind_user_idx",
  "messages_org_channel_agent_note_idx",
  "messages_org_channel_app_key_idx",
  "messages_org_channel_artifacts_created_idx",
  "messages_org_channel_body_code_idx",
  "messages_org_channel_feedback_offer_idx",
  "messages_org_channel_instinct_checkin_idx",
  "messages_org_channel_say_now_run_idx",
  "messages_org_channel_stopped_run_ids_idx",
  "organization_join_codes_expires_at_idx",
  "sessions_user_id_created_at_idx",
  "skills_auto_update_due_idx",
  "thread_follows_user_id_idx",
  "thread_reads_user_id_idx",
  "vault_uses_agent_id_idx",
  "vault_uses_user_id_idx",
  "whatsapp_messages_chat_inbound_at_id_idx",
  "whatsapp_messages_chat_outbound_ok_at_idx",
].sort();

let db: Database;
let pglite: PGlite | undefined;
let close: () => Promise<void>;

beforeEach(async () => {
  ({ db, pglite, close } = await createTestDatabase());
});

afterEach(() => close());

describe("PG 18 additive indexes and autovacuum", () => {
  test("all 34 additive indexes exist in pg_indexes and outbox reloptions are set", async () => {
    const wanted = sql.join(
      EXPECTED_INDEXES.map((name) => sql`${name}`),
      sql`, `,
    );
    const rows = rowsOf<{ indexname: string }>(
      await db.execute(sql`
        select indexname from pg_indexes
        where schemaname = 'public' and indexname in (${wanted})
        order by indexname`),
    );
    expect(rows.map((r) => r.indexname)).toEqual(EXPECTED_INDEXES);

    const [outbox] = rowsOf<{ reloptions: string[] | null }>(
      await db.execute(sql`select reloptions from pg_class where oid = 'public.outbox'::regclass`),
    );
    expect(outbox?.reloptions).toContain("autovacuum_vacuum_scale_factor=0.02");
    expect(outbox?.reloptions).toContain("autovacuum_analyze_scale_factor=0.02");
  });

  test("STATISTICS_TARGETS covers messages and the 5 wide JSONB tables and retargets cleanly", async () => {
    expect(STATISTICS_TARGETS).toEqual({
      "public.messages": 10,
      "public.agent_runs": 10,
      "public.agent_run_steps": 10,
      "public.outbox": 10,
      "public.audit_log": 10,
      "public.whatsapp_messages": 10,
    });

    const first = await autovacuum(db);
    for (const table of Object.keys(STATISTICS_TARGETS)) {
      expect(first.retargeted).toContain(table);
    }

    // Every table column and expression-index column on all 6 target tables (and messages partitions) has target 10.
    const tables = sql.join(
      Object.keys(STATISTICS_TARGETS).map((name) => sql`${name}::text`),
      sql`, `,
    );
    const mismatched = rowsOf<{ relation: string; column: string; target: number | null }>(
      await db.execute(sql`
        with tree as (
          select relid from unnest(array[${tables}]) n
          cross join lateral pg_partition_tree(to_regclass(n))
        )
        select a.attrelid::regclass::text as relation, a.attname as column, a.attstattarget as target
        from tree t join pg_attribute a on a.attrelid = t.relid
        where a.attnum > 0 and not a.attisdropped and a.attstattarget is distinct from 10
        union all
        select a.attrelid::regclass::text, a.attname, a.attstattarget
        from tree t
        join pg_index i on i.indrelid = t.relid
        join pg_attribute a on a.attrelid = i.indexrelid
        where a.attnum > 0 and i.indkey[a.attnum - 1] = 0 and a.attstattarget is distinct from 10`),
    );
    expect(mismatched).toEqual([]);
  });

  test.skipIf(Boolean(process.env.TEST_DATABASE_URL))(
    "retargets() is cached across ticks until a new messages partition is added",
    async () => {
      if (!pglite) throw new Error("expected PGlite instance");
      await autovacuum(db);

      const statements: string[] = [];
      const origQuery = pglite.query.bind(pglite);
      pglite.query = ((text: string, ...rest: unknown[]) => {
        statements.push(text);
        return origQuery(text, ...(rest as []));
      }) as typeof pglite.query;

      try {
        const second = await autovacuum(db);
        expect(second.retargeted).toEqual([]);
        expect(statements.some((s) => s.includes("pg_partition_tree"))).toBe(false);

        statements.length = 0;
        expect(await ensureMessagePartitions(db, 3)).toBe(1);

        const third = await autovacuum(db);
        expect(third.retargeted.length).toBeGreaterThan(0);
        expect(statements.some((s) => s.includes("pg_partition_tree"))).toBe(true);

        statements.length = 0;
        const fourth = await autovacuum(db);
        expect(fourth.retargeted).toEqual([]);
        expect(statements.some((s) => s.includes("pg_partition_tree"))).toBe(false);
      } finally {
        pglite.query = origQuery;
      }
    },
  );

  test.skipIf(Boolean(process.env.TEST_DATABASE_URL))(
    "rewritten DUE respects outbox 0.02 scale factor and returns expected vacuum/analyze rows",
    async () => {
      if (!pglite) throw new Error("expected PGlite instance");
      const [org] = await db.insert(schema.organizations).values({ name: "Outbox Co" }).returning();
      if (!org) throw new Error("no org");

      // Seed 1,000 rows in outbox and vacuum+analyze so reltuples = 1000.
      await db.execute(sql`
        insert into outbox (id, org_id, kind, payload, status, dedupe_key)
        select gen_random_uuid(), ${org.id}, 'message.posted', '{}'::jsonb, 'done'::outbox_status, 'seed:' || g
        from generate_series(1, 1000) g`);
      await pglite.query("vacuum analyze public.outbox");
      await pglite.query("select pg_stat_force_next_flush()");
      await pglite.query("select 1");

      // With scale_factor = 0.02 and 1,000 tuples: threshold = 50 + 20 = 70 (default 0.2/0.1 would require 250 / 150).
      await db.execute(sql`
        update outbox set status = 'pending'::outbox_status
        where dedupe_key in (select 'seed:' || g from generate_series(1, 75) g)`);
      await pglite.query("select pg_stat_force_next_flush()");
      await pglite.query("select 1");

      const round = await autovacuum(db);
      expect(round.vacuumed).toContain("public.outbox");
      expect(round.analyzed).toContain("public.outbox");
    },
  );
});
