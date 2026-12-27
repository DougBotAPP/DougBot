import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { type Database, ensureMessagePartitions, rowsOf, schema, sql } from "../src";
import { createTestDatabase } from "./pglite";

let db: Database;
let close: () => Promise<void>;
beforeEach(async () => {
  ({ db, close } = await createTestDatabase());
});
afterEach(() => close());

async function seed() {
  const [org] = await db.insert(schema.organizations).values({ name: "Acme" }).returning();
  if (!org) throw new Error("no org");
  const [channel] = await db.insert(schema.channels).values({ orgId: org.id, name: "general" }).returning();
  if (!channel) throw new Error("no channel");
  return { org, channel };
}

describe("migrations", () => {
  test("pgvector is enabled", async () => {
    const rows = rowsOf<{ d: number }>(await db.execute(sql`select '[1,2,3]'::vector <-> '[1,2,4]'::vector as d`));
    expect(Number(rows[0]?.d)).toBeCloseTo(1);
  });

  test("every tenant-owned table has org_id", async () => {
    const rows = rowsOf<{ table_name: string }>(
      await db.execute(sql`
        select t.table_name from information_schema.tables t
        where t.table_schema = 'public' and t.table_type = 'BASE TABLE'
          and t.table_name not in ('instance_tunnel', 'tunnel_relay_installations')
          and t.table_name not like 'messages\\_%'
          and t.table_name not in ('users', 'sessions', 'accounts', 'verifications', 'organizations', 'waitlist_entries', 'partner_waitlist_entries', 'company_requests', 'push_devices', 'instance_telemetry', 'instance_server_update', 'instance_media_catalog', 'instance_model_feed', 'instance_portal_bridge', 'instance_secrets', 'instance_push', 'push_relay_instances', 'composio_relay_installations', 'composio_relay_accounts', 'composio_relay_triggers', 'composio_relay_usage_days', 'instance_composio_relay', 'jev_relay_trials', 'instance_jev_trial', 'jev_thresholds', 'signup_settings', 'claude_auth_settings', 'early_access_invitations', 'oauth_app_clients', 'connector_sign_ins', 'agent_twins', 'phone_lines', 'person_phones', 'wallet_relay_installations', 'instance_wallet_relay', 'instance_house_key', 'wallet_charges', 'wallet_relay_ai_charges', 'wallet_relay_sessions', 'wallet_relay_holds', 'marketplace_feed_submissions', 'marketplace_feed_items', 'marketplace_feed_remote', 'instance_marketplace_feed', 'agent_mail_relay_installations', 'agent_mail_relay_workspaces', 'agent_mail_relay_addresses', 'agent_mail_relay_inbox', 'instance_agent_mail_relay', 'wallet_relay_phone_calls', 'wallet_relay_phone_events', 'wallet_relay_phone_verifications', 'meeting_relay_sessions')
          and not exists (
            select 1 from information_schema.columns c
            where c.table_name = t.table_name and c.column_name = 'org_id'
          )`),
    );
    expect(rows.map((r) => r.table_name)).toEqual([]);
  });

  test("WhatsApp hot-path and background-sweep indexes install cleanly", async () => {
    const wanted = [
      "whatsapp_chats_lid",
      "whatsapp_messages_sender_name",
      "whatsapp_messages_chat_order",
      "agent_runs_ended_inbox_idx",
      "portal_post_notes_draft_idx",
    ];
    const rows = rowsOf<{ indexname: string }>(
      await db.execute(sql`
        select indexname from pg_indexes
        where schemaname = 'public'
          and indexname in (
            'whatsapp_chats_lid',
            'whatsapp_messages_sender_name',
            'whatsapp_messages_chat_order',
            'agent_runs_ended_inbox_idx',
            'portal_post_notes_draft_idx'
          )
        order by indexname`),
    );
    expect(rows.map((r) => r.indexname)).toEqual([...wanted].sort());
  });

  test("planner-trap GIN, partial and composite indexes install cleanly", async () => {
    const wanted = [
      "agent_run_steps_mail_reply_key_idx",
      "agent_run_steps_tool_input_fts_idx",
      "artifacts_org_drive_name_idx",
      "context_items_active_fts_idx",
      "context_items_org_recent_updated_idx",
      "issues_artifact_ids_gin_idx",
      "issues_org_open_updated_idx",
      "issues_portal_synced_files_gin_idx",
      "mail_follow_ups_account_id_idx",
      "mail_follow_ups_agent_id_idx",
      "mail_follow_ups_lookup_idx",
      "mail_follow_ups_routine_id_idx",
      "notifications_waiting_approval_idx",
      "outbox_connector_signal_person_idx",
      "portal_card_archives_files_gin_idx",
      "portal_cards_files_gin_idx",
      "proactive_digest_pending_idx",
      "proactive_sent_idx",
      "routine_hook_calls_created_at_idx",
      "routine_hook_calls_routine_created_id_idx",
      "routines_review_id_idx",
      "video_review_notes_attachments_gin_idx",
      "video_review_versions_org_artifact_idx",
      "video_review_versions_org_pages_gin_idx",
      "video_review_versions_org_source_artifact_idx",
      "video_reviews_org_cover_idx",
      "whatsapp_messages_chat_links_idx",
      "whatsapp_messages_chat_media_idx",
      "whatsapp_messages_user_commitments_idx",
    ];
    const rows = rowsOf<{ indexname: string }>(
      await db.execute(sql`
        select indexname from pg_indexes
        where schemaname = 'public'
          and indexname = any(${`{${wanted.join(",")}}`}::text[])
        order by indexname`),
    );
    expect(rows.map((r) => r.indexname)).toEqual([...wanted].sort());
  });

  test("Postgres-mode client never loads PGlite modules", () => {
    const clientPath = join(import.meta.dir, "../src/client.ts");
    const proc = Bun.spawnSync(
      [
        process.execPath,
        "-e",
        `const { createDatabase } = await import(${JSON.stringify(clientPath)});
         const handle = createDatabase({ url: "postgres://user:pass@127.0.0.1:1/db", poolMax: 1 });
         const loaded = Object.keys(require.cache).filter((k) => k.includes("pglite"));
         await handle.close().catch(() => {});
         console.log(JSON.stringify(loaded));`,
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    expect(proc.success).toBe(true);
    expect(JSON.parse(proc.stdout.toString().trim())).toEqual([]);
  });
});

describe("agents", () => {
  test("a new agent asks only for what is risky", async () => {
    const { org } = await seed();
    const [agent] = await db
      .insert(schema.agents)
      .values({ orgId: org.id, name: "Dev", handle: "dev", model: "claude-sonnet-5-5" })
      .returning();
    expect(agent?.approvalsLevel).toBe("risky");
    const rows = rowsOf<{ is_nullable: string }>(
      await db.execute(sql`
        select is_nullable from information_schema.columns
        where table_name = 'agents' and column_name = 'approvals_level'`),
    );
    expect(rows[0]?.is_nullable).toBe("NO");
  });
});

describe("messages partitioning", () => {
  test("messages is range-partitioned with monthly partitions and a default", async () => {
    const parts = rowsOf<{ name: string }>(
      await db.execute(sql`
        select c.relname as name from pg_inherits i
        join pg_class c on c.oid = i.inhrelid
        join pg_class p on p.oid = i.inhparent
        where p.relname = 'messages' order by 1`),
    );
    const names = parts.map((p) => p.name);
    expect(names).toContain("messages_default");
    const now = new Date();
    const thisMonth = `messages_${now.getUTCFullYear()}_${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
    expect(names).toContain(thisMonth);
    expect(names.length).toBe(4); // default + current + 2 ahead
  });

  test("fresh database objects and the partition lock belong to DougBot", async () => {
    const names = rowsOf(
      await db.execute(sql`
      select relname from pg_class where relnamespace = 'public'::regnamespace and relname ilike '%agentes%'
      union all select proname from pg_proc where pronamespace = 'public'::regnamespace
        and (proname ilike '%agentes%' or prosrc ilike '%agentes%')
      union all select typname from pg_type where typnamespace = 'public'::regnamespace and typname ilike '%agentes%'
    `),
    );
    expect(names).toEqual([]);
  });

  test("ensureMessagePartitions is idempotent", async () => {
    expect(await ensureMessagePartitions(db)).toBe(0);
    expect(await ensureMessagePartitions(db, 3)).toBe(1);
  });

  test("rows land in the partition of their month; far-off rows in the default", async () => {
    const { org, channel } = await seed();
    const base = { orgId: org.id, channelId: channel.id, authorType: "person" as const, body: "hi" };
    await db.insert(schema.messages).values([{ ...base }, { ...base, createdAt: new Date("2001-01-01T00:00:00Z") }]);
    const rows = rowsOf<{ part: string; n: number }>(
      await db.execute(
        sql`select tableoid::regclass::text as part, count(*)::int as n from messages group by 1 order by 1`,
      ),
    );
    expect(rows.find((r) => r.part === "messages_default")?.n).toBe(1);
    expect(rows.filter((r) => r.part !== "messages_default").map((r) => r.n)).toEqual([1]);
  });

  test("message ids are time-ordered UUIDv7", async () => {
    const { org, channel } = await seed();
    const base = { orgId: org.id, channelId: channel.id, authorType: "person" as const, body: "x" };
    const [a] = await db.insert(schema.messages).values(base).returning();
    const [b] = await db.insert(schema.messages).values(base).returning();
    expect(a?.id.at(14)).toBe("7");
    expect((a?.id ?? "") < (b?.id ?? "")).toBe(true);
  });
});

describe("constraints", () => {
  test("a message author is either a person, an agent, or an integration app", async () => {
    const { org, channel } = await seed();
    const [agent] = await db
      .insert(schema.agents)
      .values({ orgId: org.id, name: "Dev", handle: "dev", model: "claude-sonnet-5-5" })
      .returning();
    const [user] = await db
      .insert(schema.users)
      .values({ id: "app-test-user", email: "app-test@example.com", name: "App Test" })
      .returning();
    if (!user) throw new Error("no user");
    await expect(
      Promise.resolve(
        db.insert(schema.messages).values({
          orgId: org.id,
          channelId: channel.id,
          authorType: "person",
          authorAgentId: agent?.id,
          body: "x",
        }),
      ),
    ).rejects.toThrow();
    await expect(
      Promise.resolve(
        db.insert(schema.messages).values({
          orgId: org.id,
          channelId: channel.id,
          authorType: "app",
          authorUserId: user.id,
          body: "x",
        }),
      ),
    ).rejects.toThrow();
    await expect(
      Promise.resolve(
        db.insert(schema.messages).values({
          orgId: org.id,
          channelId: channel.id,
          authorType: "app",
          authorAgentId: agent?.id,
          body: "x",
        }),
      ),
    ).rejects.toThrow();
    const [appMessage] = await db
      .insert(schema.messages)
      .values({
        orgId: org.id,
        channelId: channel.id,
        authorType: "app",
        origin: "integration",
        body: "hello from app",
      })
      .returning();
    expect(appMessage?.authorType).toBe("app");
    expect(appMessage?.origin).toBe("integration");

    const [defaultOrigin] = await db
      .insert(schema.messages)
      .values({
        orgId: org.id,
        channelId: channel.id,
        authorType: "person",
        authorUserId: user.id,
        body: "legacy",
      })
      .returning();
    expect(defaultOrigin?.origin).toBe("unknown");
  });

  test("a channel member is exactly one of person or agent", async () => {
    const { org, channel } = await seed();
    await expect(
      Promise.resolve(db.insert(schema.channelMembers).values({ orgId: org.id, channelId: channel.id })),
    ).rejects.toThrow();
  });

  test("a channel membership can't cross organizations", async () => {
    const { channel } = await seed();
    const [other] = await db.insert(schema.organizations).values({ name: "Other" }).returning();
    const [agent] = await db
      .insert(schema.agents)
      .values({ orgId: other?.id ?? "", name: "Spy", handle: "spy", model: "claude-sonnet-5-5" })
      .returning();
    await expect(
      Promise.resolve(
        db.insert(schema.channelMembers).values({ orgId: other?.id ?? "", channelId: channel.id, agentId: agent?.id }),
      ),
    ).rejects.toThrow();
  });
});
