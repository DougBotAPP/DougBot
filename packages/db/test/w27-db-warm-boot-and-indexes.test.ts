import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { drizzle as drizzlePostgres } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import {
  applyExtraSchema,
  createDatabase,
  type Database,
  EXTRA_COLUMNS,
  loadExtraColumns,
  rowsOf,
} from "../src/client";
import * as schema from "../src/schema";
import { createTestDatabase, statementsDuring } from "./pglite";

const NEW_INDEXES = [
  "house_ai_uses_owed_index",
  "live_assets_org_platform_created_idx",
  "live_assets_artifact_sha256_size_idx",
  "usage_cap_holds_org_expires_cov_idx",
  "ai_limit_alerts_org_account_active_idx",
  "session_summaries_org_channel_done_until_idx",
  "media_generations_org_artifact_idx",
  "media_generations_org_user_created_idx",
  "machine_calibrations_machine_applied_idx",
  "waitlist_entries_confirmed_created_id_idx",
  "verifications_identifier_pattern_expires_index",
] as const;

let closeDb: (() => Promise<void>) | undefined;
const tempDirs: string[] = [];

afterEach(async () => {
  if (closeDb) {
    const fn = closeDb;
    closeDb = undefined;
    await fn();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

async function explainText(db: Database, query: string): Promise<string> {
  const rows = rowsOf<{ "QUERY PLAN": string }>(await db.execute(sql.raw(`EXPLAIN (ANALYZE, BUFFERS) ${query}`)));
  return rows.map((r) => r["QUERY PLAN"]).join("\n");
}

describe("lean drizzle() initialization without runtime relational schema", () => {
  test("createDatabase omits runtime schema graph while preserving core SQL operations", async () => {
    const handle = createDatabase({ url: "postgres://u:p@127.0.0.1:1/x", poolMax: 1 });
    try {
      const internal = handle.db as unknown as {
        query?: Record<string, unknown>;
        _?: { fullSchema?: Record<string, unknown> };
      };
      expect(Object.keys(internal.query ?? {})).toEqual([]);
      expect(Object.keys(internal._?.fullSchema ?? {})).toEqual([]);
    } finally {
      await handle.close();
    }

    // Native PGlite handle also omits runtime relational schema and executes core SQL builders cleanly.
    const dir = mkdtempSync(join(tmpdir(), "dougbot-lean-pglite-"));
    tempDirs.push(dir);
    const pgHandle = createDatabase({ url: `pglite://${dir}`, poolMax: 1 });
    closeDb = pgHandle.close;
    const pgInternal = pgHandle.db as unknown as {
      query?: Record<string, unknown>;
      _?: { fullSchema?: Record<string, unknown> };
    };
    expect(Object.keys(pgInternal.query ?? {})).toEqual([]);
    expect(Object.keys(pgInternal._?.fullSchema ?? {})).toEqual([]);
    await pgHandle.migrate();
    const [org] = await pgHandle.db.insert(schema.organizations).values({ name: "Lean Org" }).returning();
    expect(org?.name).toBe("Lean Org");
    const fetched = await pgHandle.db
      .select({ id: schema.organizations.id, name: schema.organizations.name })
      .from(schema.organizations);
    expect(fetched.some((row) => row.id === org?.id)).toBe(true);
  });

  test("omitting runtime { schema } reduces drizzle() init CPU time", async () => {
    const client = postgres("postgres://u:p@127.0.0.1:1/x", { max: 1, onnotice: () => {} });
    try {
      // Warm JIT once on both variants before measuring.
      drizzlePostgres(client, { schema, casing: "snake_case" });
      drizzlePostgres(client, { casing: "snake_case" });

      const runs = 15;
      const withSchemaStart = performance.now();
      for (let i = 0; i < runs; i++) drizzlePostgres(client, { schema, casing: "snake_case" });
      const withSchemaMs = performance.now() - withSchemaStart;

      const withoutSchemaStart = performance.now();
      for (let i = 0; i < runs; i++) drizzlePostgres(client, { casing: "snake_case" });
      const withoutSchemaMs = performance.now() - withoutSchemaStart;

      expect(withoutSchemaMs).toBeLessThan(withSchemaMs);
    } finally {
      await client.end({ timeout: 1 });
    }
  });
});

describe("lazy EXTRA_COLUMNS and lock-timeout-safe warm-boot applyExtraSchema", () => {
  test("EXTRA_COLUMNS loads lazily without pulling extra-schema.ts on client import", async () => {
    const probe = Bun.spawnSync(
      [
        process.execPath,
        "-e",
        `
        import * as client from "./src/client.ts";
        const loadedBefore = Object.keys(require.cache).some((k) => k.endsWith("extra-schema.ts"));
        const viaAsync = await client.loadExtraColumns();
        const loadedAfterAsync = Object.keys(require.cache).some((k) => k.endsWith("extra-schema.ts"));
        const isArr = Array.isArray(client.EXTRA_COLUMNS);
        const lenMatch = client.EXTRA_COLUMNS.length === viaAsync.length;
        const firstMatch = client.EXTRA_COLUMNS[0] === viaAsync[0];
        const filterWorks = client.EXTRA_COLUMNS.filter((s) => /\\bconcurrently\\b/i.test(s)).length === 0;
        console.log(JSON.stringify({ loadedBefore, loadedAfterAsync, isArr, lenMatch, firstMatch, filterWorks }));
      `,
      ],
      { cwd: join(import.meta.dir, "..") },
    );
    expect(probe.exitCode).toBe(0);
    const parsed = JSON.parse(probe.stdout.toString().trim()) as {
      loadedBefore: boolean;
      loadedAfterAsync: boolean;
      isArr: boolean;
      lenMatch: boolean;
      firstMatch: boolean;
      filterWorks: boolean;
    };
    expect(parsed).toEqual({
      loadedBefore: false,
      loadedAfterAsync: true,
      isArr: true,
      lenMatch: true,
      firstMatch: true,
      filterWorks: true,
    });

    const loaded = await loadExtraColumns();
    expect(EXTRA_COLUMNS.length).toBe(loaded.length);
    expect([...EXTRA_COLUMNS]).toEqual([...loaded]);
  });

  test("warm-boot applyExtraSchema skips completed one-time backfills and leaves unconfirmed company_requests intact", async () => {
    const opened = await createTestDatabase();
    closeDb = opened.close;
    const { db } = opened;

    // Seed an unconfirmed double-opt-in company request (confirmed_at IS NULL).
    await db.insert(schema.companyRequests).values({
      name: "Pending Co",
      email: "pending@example.com",
      whatsapp: "+5511999999999",
      company: "Pending Corp",
      teamSize: "6-20",
      consentAt: new Date(),
      consentVersion: "2026-11",
      confirmedAt: null,
      confirmTokenHash: "hash-pending-token",
    });

    // Establish matching hash for this journal.
    await applyExtraSchema(db, "warm-boot-journal");
    // Reset confirmed_at to null to simulate a new request created after cold boot.
    await db.execute(sql`UPDATE "company_requests" SET "confirmed_at" = NULL WHERE "email" = 'pending@example.com'`);

    const warmStatements = await statementsDuring(() => applyExtraSchema(db, "warm-boot-journal"));
    const warmRepairs = warmStatements.filter((s) => /^\s*(?:update|with)\b/i.test(s));
    expect(warmRepairs).toEqual([]);
    expect(warmStatements.length).toBe(3);

    const [req] = await db.select().from(schema.companyRequests);
    expect(req?.confirmedAt).toBeNull();
  });

  test("warm-boot ongoing row repairs run inside a bounded lock_timeout transaction and retry on 55P03", async () => {
    const opened = await createTestDatabase();
    closeDb = opened.close;
    const { db } = opened;

    await db.execute(sql`create table warm_repairs (n int not null)`);
    await db.execute(sql`insert into warm_repairs values (0)`);
    const statements = ["DO $$ BEGIN NULL; END $$", "UPDATE warm_repairs SET n = n + 1"];

    // Cold boot records the hash and runs the repair once.
    await applyExtraSchema(db, "lock-test", { statements, lockTimeoutMs: 1234 });
    expect(rowsOf<{ n: number }>(await db.execute(sql`select n from warm_repairs`))[0]?.n).toBe(1);

    // Warm boot runs the repair with `set local lock_timeout = 1234` and restores default `0` afterward.
    const warmSql = await statementsDuring(() =>
      applyExtraSchema(db, "lock-test", { statements, lockTimeoutMs: 1234 }),
    );
    expect(warmSql.some((s) => /set local lock_timeout = 1234/i.test(s))).toBe(true);
    expect(rowsOf<{ n: number }>(await db.execute(sql`select n from warm_repairs`))[0]?.n).toBe(2);
    const [timeoutAfter] = rowsOf<{ t: string }>(await db.execute(sql`select current_setting('lock_timeout') as t`));
    expect(timeoutAfter?.t).toBe("0");

    // Simulate Postgres 55P03 (`lock_not_available`) wrapped inside Drizzle's error cause on warm boot.
    let attempts = 0;
    const originalTx = db.transaction.bind(db);
    const wrappedDb = Object.create(db, {
      transaction: {
        value: async (fn: Parameters<Database["transaction"]>[0]) => {
          attempts++;
          if (attempts === 1) {
            const pgErr = Object.assign(new Error("canceling statement due to lock timeout"), { code: "55P03" });
            throw new Error("Failed query", { cause: pgErr });
          }
          return originalTx(fn);
        },
      },
    }) as Database;

    const warned = spyOn(console, "warn").mockImplementation(() => {});
    try {
      await applyExtraSchema(wrappedDb, "lock-test", { statements, lockTimeoutMs: 50 });
      expect(attempts).toBe(2);
      expect(warned).toHaveBeenCalledTimes(1);
      expect(rowsOf<{ n: number }>(await db.execute(sql`select n from warm_repairs`))[0]?.n).toBe(3);
    } finally {
      warned.mockRestore();
    }

    // Non-55P03 errors must fail immediately without retrying.
    let nonLockAttempts = 0;
    const failingDb = Object.create(db, {
      transaction: {
        value: async () => {
          nonLockAttempts++;
          throw Object.assign(new Error("syntax error"), { code: "42601" });
        },
      },
    }) as Database;
    await expect(applyExtraSchema(failingDb, "lock-test", { statements, lockTimeoutMs: 50 })).rejects.toThrow(
      "syntax error",
    );
    expect(nonLockAttempts).toBe(1);
  });
});

describe("11 additive hot-path indexes across 9 schema files", () => {
  test("all 11 indexes install cleanly and Postgres picks every one in EXPLAIN (ANALYZE, BUFFERS)", async () => {
    const opened = await createTestDatabase();
    closeDb = opened.close;
    const { db } = opened;

    // 1. Verify all 11 indexes exist in pg_indexes.
    const installed = rowsOf<{ indexname: string }>(
      await db.execute(sql`
        select indexname from pg_indexes
        where schemaname = 'public'
          and indexname in (${sql.join(
            NEW_INDEXES.map((name) => sql`${name}`),
            sql`, `,
          )})
        order by indexname`),
    );
    expect(installed.map((r) => r.indexname)).toEqual([...NEW_INDEXES].sort());

    // Seed base tenancy entities for FK-constrained tables.
    const orgs = await db
      .insert(schema.organizations)
      .values([{ name: "Org Target" }, { name: "Org Noise 1" }, { name: "Org Noise 2" }])
      .returning({ id: schema.organizations.id });
    const targetOrg = orgs[0]?.id ?? "";
    const noiseOrg1 = orgs[1]?.id ?? "";
    const noiseOrg2 = orgs[2]?.id ?? "";

    const [user] = await db
      .insert(schema.users)
      .values([
        { id: "user-target", name: "Target User", email: "target@example.com" },
        { id: "user-noise", name: "Noise User", email: "noise@example.com" },
      ])
      .returning({ id: schema.users.id });
    const targetUser = user?.id ?? "user-target";

    const [channel] = await db
      .insert(schema.channels)
      .values([
        { orgId: targetOrg, name: "chan-target" },
        { orgId: noiseOrg1, name: "chan-noise" },
      ])
      .returning({ id: schema.channels.id });
    const targetChannel = channel?.id ?? "";

    const artifacts = await db
      .insert(schema.artifacts)
      .values(
        Array.from({ length: 12 }, (_, i) => ({
          orgId: i < 4 ? targetOrg : noiseOrg1,
          title: `file-${i}.canvas`,
          kind: "canvas" as const,
          createdByType: "person",
          createdById: targetUser,
          updatedByType: "person",
          updatedById: targetUser,
        })),
      )
      .returning({ id: schema.artifacts.id });
    const targetArtifact = artifacts[0]?.id ?? "";

    const machines = await db
      .insert(schema.machines)
      .values(
        Array.from({ length: 10 }, (_, i) => ({
          orgId: i < 5 ? targetOrg : noiseOrg1,
          name: `mac-${i}`,
          kind: "connected" as const,
        })),
      )
      .returning({ id: schema.machines.id });
    const targetMachine = machines[0]?.id ?? "";

    const now = Date.now();
    const hourAgo = new Date(now - 3_600_000).toISOString();
    const dayAgo = new Date(now - 86_400_000).toISOString();
    const future = new Date(now + 600_000).toISOString();

    // --- 1. house_ai_uses_owed_index ---
    await db.insert(schema.houseAiUses).values(
      Array.from({ length: 600 }, (_, i) => ({
        id: Bun.randomUUIDv7(),
        orgId: i % 2 === 0 ? targetOrg : noiseOrg1,
        model: "gpt-5",
        inputTokens: 100,
        outputTokens: 50,
        credits: 2,
        chargedAt: i < 10 ? null : new Date(now - i * 1000),
        createdAt: new Date(now - i * 60_000),
      })),
    );
    await db.execute(sql`VACUUM ANALYZE house_ai_uses`);
    const housePlan = await explainText(
      db,
      `SELECT id FROM house_ai_uses WHERE charged_at IS NULL AND created_at > '${dayAgo}'::timestamptz AND created_at < '${future}'::timestamptz ORDER BY created_at`,
    );
    expect(housePlan).toContain("house_ai_uses_owed_index");

    // --- 2 & 3. live_assets covering partial index + dedup index ---
    const targetSha = "a".repeat(64);
    await db.insert(schema.liveAssets).values(
      Array.from({ length: 600 }, (_, i) => ({
        id: Bun.randomUUIDv7(),
        orgId: i < 20 ? targetOrg : i % 2 === 0 ? noiseOrg1 : noiseOrg2,
        artifactId: artifacts[i % artifacts.length]?.id ?? targetArtifact,
        storageConfigId: i % 3 === 0 ? null : Bun.randomUUIDv7(),
        blobKey: `blob-${i}`,
        contentType: "image/png",
        size: i === 0 ? 4242 : 1024 + (i % 100),
        sha256: i === 0 ? targetSha : `${i.toString(16).padStart(64, "0")}`,
        source: "upload",
        createdAt: new Date(now - (i < 10 ? i * 1000 : 10 * 86_400_000 + i * 1000)),
      })),
    );
    await db.execute(sql`VACUUM ANALYZE live_assets`);
    const liveSumPlan = await explainText(
      db,
      `SELECT coalesce(sum(size), 0) FROM live_assets WHERE org_id = '${targetOrg}'::uuid AND storage_config_id IS NULL AND created_at > '${dayAgo}'::timestamptz`,
    );
    expect(liveSumPlan).toContain("live_assets_org_platform_created_idx");
    expect(liveSumPlan).toContain("Index Only Scan");

    const liveDedupPlan = await explainText(
      db,
      `SELECT id FROM live_assets WHERE artifact_id = '${targetArtifact}'::uuid AND sha256 = '${targetSha}' AND size = 4242`,
    );
    expect(liveDedupPlan).toContain("live_assets_artifact_sha256_size_idx");

    // --- 4. usage_cap_holds covering index ---
    const agentId = Bun.randomUUIDv7();
    await db.insert(schema.usageCapHolds).values(
      Array.from({ length: 600 }, (_, i) => ({
        orgId: i < 15 ? targetOrg : i % 2 === 0 ? noiseOrg1 : noiseOrg2,
        agentId: i % 4 === 0 ? agentId : Bun.randomUUIDv7(),
        nanoUsd: 1000,
        tokens: 500,
        expiresAt: new Date(now + (i < 10 ? 300_000 : -300_000 - i * 1000)),
      })),
    );
    await db.execute(sql`VACUUM ANALYZE usage_cap_holds`);
    const holdsPlan = await explainText(
      db,
      `SELECT agent_id, sum(nano_usd), sum(tokens) FROM usage_cap_holds WHERE org_id = '${targetOrg}'::uuid AND expires_at > '${new Date(now).toISOString()}'::timestamptz GROUP BY agent_id`,
    );
    expect(holdsPlan).toContain("usage_cap_holds_org_expires_cov_idx");
    expect(holdsPlan).toContain("Index Only Scan");

    // --- 5. ai_limit_alerts active partial index ---
    const targetAccount = Bun.randomUUIDv7();
    await db.insert(schema.aiLimitAlerts).values(
      Array.from({ length: 600 }, (_, i) => ({
        orgId: i % 2 === 0 ? targetOrg : noiseOrg1,
        accountId: i < 30 ? targetAccount : Bun.randomUUIDv7(),
        machineId: targetMachine,
        kind: "claude",
        endedAt: i < 3 ? null : new Date(now - i * 1000),
      })),
    );
    await db.execute(sql`VACUUM ANALYZE ai_limit_alerts`);
    const alertsPlan = await explainText(
      db,
      `SELECT id FROM ai_limit_alerts WHERE org_id = '${targetOrg}'::uuid AND account_id = '${targetAccount}'::uuid AND ended_at IS NULL`,
    );
    expect(alertsPlan).toContain("ai_limit_alerts_org_account_active_idx");

    // --- 6. session_summaries done partial index ---
    await db.insert(schema.sessionSummaries).values(
      Array.from({ length: 600 }, (_, i) => ({
        id: Bun.randomUUIDv7(),
        orgId: i < 200 ? targetOrg : noiseOrg1,
        channelId: i < 200 ? targetChannel : Bun.randomUUIDv7(),
        closedBy: Bun.randomUUIDv7(),
        untilAt: new Date(now - i * 60_000),
        status: i < 5 ? ("done" as const) : i % 2 === 0 ? ("empty" as const) : ("pending" as const),
      })),
    );
    await db.execute(sql`VACUUM ANALYZE session_summaries`);
    const summariesPlan = await explainText(
      db,
      `SELECT closed_by FROM session_summaries WHERE org_id = '${targetOrg}'::uuid AND channel_id = '${targetChannel}'::uuid AND status = 'done' ORDER BY until_at`,
    );
    expect(summariesPlan).toContain("session_summaries_org_channel_done_until_idx");

    // --- 7 & 8. media_generations org+artifact and org+user+created_at DESC partial indexes ---
    await db.insert(schema.mediaGenerations).values(
      Array.from({ length: 600 }, (_, i) => ({
        id: Bun.randomUUIDv7(),
        orgId: i < 40 ? targetOrg : i % 2 === 0 ? noiseOrg1 : noiseOrg2,
        kind: "image" as const,
        model: "flux",
        prompt: `prompt ${i}`,
        credits: 5,
        status: i % 3 === 0 ? ("reserved" as const) : ("succeeded" as const),
        userId: i < 20 ? targetUser : "user-noise",
        artifactId: i === 1 ? targetArtifact : i % 5 === 0 ? Bun.randomUUIDv7() : null,
        createdAt: new Date(now - i * 1000),
      })),
    );
    await db.execute(sql`VACUUM ANALYZE media_generations`);
    const mediaArtifactPlan = await explainText(
      db,
      `SELECT id FROM media_generations WHERE org_id = '${targetOrg}'::uuid AND artifact_id = '${targetArtifact}'::uuid LIMIT 1`,
    );
    expect(mediaArtifactPlan).toContain("media_generations_org_artifact_idx");

    const mediaUserPlan = await explainText(
      db,
      `SELECT id FROM media_generations WHERE org_id = '${targetOrg}'::uuid AND user_id = '${targetUser}' AND status <> 'reserved' ORDER BY created_at DESC LIMIT 10`,
    );
    expect(mediaUserPlan).toContain("media_generations_org_user_created_idx");

    // --- 9. machine_calibrations applied partial index ---
    await db.insert(schema.machineCalibrations).values(
      Array.from({ length: 600 }, (_, i) => ({
        orgId: targetOrg,
        machineId: machines[i % machines.length]?.id ?? targetMachine,
        status: "done",
        area: "general",
        mode: "quick",
        appliedAt: i < 10 ? new Date(now - i * 60_000) : null,
        createdAt: new Date(now - i * 60_000),
      })),
    );
    await db.execute(sql`VACUUM ANALYZE machine_calibrations`);
    const calPlan = await explainText(
      db,
      `SELECT machine_id, applied_limits FROM machine_calibrations WHERE machine_id = '${targetMachine}'::uuid AND applied_at IS NOT NULL ORDER BY applied_at DESC`,
    );
    expect(calPlan).toContain("machine_calibrations_machine_applied_idx");

    // --- 10. waitlist_entries confirmed partial index ---
    await db.insert(schema.waitlistEntries).values(
      Array.from({ length: 600 }, (_, i) => ({
        email: `wait-${i}@example.com`,
        confirmedAt: i < 25 ? new Date(now - i * 1000) : null,
        createdAt: new Date(now - i * 10_000),
      })),
    );
    await db.execute(sql`VACUUM ANALYZE waitlist_entries`);
    const waitlistPlan = await explainText(
      db,
      `SELECT id, created_at FROM waitlist_entries WHERE confirmed_at IS NOT NULL ORDER BY created_at, id LIMIT 10`,
    );
    expect(waitlistPlan).toContain("waitlist_entries_confirmed_created_id_idx");

    // --- 11. verifications text_pattern_ops + expires_at index ---
    const prefixes = ["oauth:", "email-verify:", "reset:", "magic:", "invite:", "device:"];
    const verificationPayload = JSON.stringify({
      origin: "https://app.example.com",
      challenge: "c".repeat(64),
      meta: "x".repeat(180),
    });
    await db.insert(schema.verifications).values(
      Array.from({ length: 1000 }, (_, i) => ({
        id: `ver-${i}`,
        identifier: i < 40 ? `socket-ticket:tok-${i}` : `${prefixes[i % prefixes.length]}id-${i}`,
        value: verificationPayload,
        expiresAt: new Date(now + (i < 5 ? -7_200_000 : 7_200_000)),
      })),
    );
    await db.execute(sql`VACUUM ANALYZE verifications`);
    const verificationsPlan = await explainText(
      db,
      `SELECT id FROM verifications WHERE identifier LIKE 'socket-ticket:%' AND expires_at < '${hourAgo}'::timestamptz`,
    );
    expect(verificationsPlan).toContain("verifications_identifier_pattern_expires_index");
  });
});
