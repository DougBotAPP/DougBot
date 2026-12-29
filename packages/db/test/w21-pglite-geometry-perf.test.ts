import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { openTab, writeFrame } from "../../../scripts/geometry/check";
import { applyExtraSchema, ensureMessagePartitions, rowsOf, schema, sql } from "../src";
import {
  closePooledTestDatabase,
  createTestDatabase,
  openTestDatabases,
  stripDeadWalFromTar,
  templateCachePath,
} from "./pglite";
import { templateEntries } from "./template-fs";

const ROOT = resolve(import.meta.dir, "../../..");
const isServerDb = Boolean(process.env.TEST_DATABASE_URL);

afterAll(async () => {
  await closePooledTestDatabase();
});

describe("PGlite template WAL pruning and fast single-instance reuse", () => {
  test.skipIf(isServerDb)("cached template archive strips dead pg_wal segments and stays under 55 MB", async () => {
    const ctx = await createTestDatabase();
    await ctx.close();
    const tarPath = templateCachePath();
    const bytes = statSync(tarPath).size;
    expect(bytes).toBeGreaterThan(20 * 1024 * 1024);
    expect(bytes).toBeLessThan(55 * 1024 * 1024);

    const entries = templateEntries(readFileSync(tarPath));
    const walFiles = entries.filter((e) => /^pg_wal\/[0-9A-F]{24}$/i.test(e.path));
    expect(walFiles.length).toBe(1);
    expect(walFiles[0]?.data?.byteLength ?? Number.POSITIVE_INFINITY).toBeLessThan(1024 * 1024);
  });

  test("stripDeadWalFromTar drops old segments and trims active WAL tail with valid tar checksums", () => {
    const BLOCK = 512;
    const enc = new TextEncoder();
    const makeEntry = (name: string, payload: Uint8Array) => {
      const header = new Uint8Array(BLOCK);
      header.set(enc.encode(name), 0);
      header.set(enc.encode(`${payload.length.toString(8).padStart(11, "0")}\0`), 124);
      header[156] = "0".charCodeAt(0);
      header.fill(0x20, 148, 156);
      let sum = 0;
      for (let i = 0; i < BLOCK; i++) sum += header[i] ?? 0;
      header.set(enc.encode(`${sum.toString(8).padStart(6, "0")}\0 `), 148);
      const dataLen = Math.ceil(payload.length / BLOCK) * BLOCK;
      const out = new Uint8Array(BLOCK + dataLen);
      out.set(header, 0);
      out.set(payload, BLOCK);
      return out;
    };

    const pgVersion = makeEntry("PG_VERSION", enc.encode("18\n"));
    const deadWal = makeEntry("pg_wal/000000010000000000000001", new Uint8Array(128 * 1024));
    const activeData = new Uint8Array(256 * 1024);
    activeData[0] = 0xab;
    activeData[248] = 0xcd;
    const activeWal = makeEntry("pg_wal/000000010000000000000002", activeData);

    const raw = new Uint8Array(pgVersion.length + deadWal.length + activeWal.length + BLOCK * 2);
    raw.set(pgVersion, 0);
    raw.set(deadWal, pgVersion.length);
    raw.set(activeWal, pgVersion.length + deadWal.length);

    const stripped = stripDeadWalFromTar(raw, "000000010000000000000002", "0/20000F8");
    const parsed = templateEntries(stripped);
    expect(parsed.map((e) => e.path)).toEqual(["PG_VERSION", "pg_wal/000000010000000000000002"]);
    expect(parsed[1]?.data?.byteLength).toBe(40 * 1024);
    expect(parsed[1]?.data?.[0]).toBe(0xab);
    expect(parsed[1]?.data?.[248]).toBe(0xcd);
  });

  test.skipIf(isServerDb)(
    "sequential reuse isolates data across public tables, partitions, and session GUCs",
    async () => {
      const first = await createTestDatabase();
      try {
        const [org] = await first.db.insert(schema.organizations).values({ name: "Alpha" }).returning();
        if (!org) throw new Error("missing org");
        const [channel] = await first.db.insert(schema.channels).values({ orgId: org.id, name: "general" }).returning();
        if (!channel) throw new Error("missing channel");
        await first.db.insert(schema.messages).values([
          { orgId: org.id, channelId: channel.id, authorType: "person", body: "current" },
          {
            orgId: org.id,
            channelId: channel.id,
            authorType: "person",
            body: "default-partition",
            createdAt: new Date("2001-01-01T00:00:00Z"),
          },
        ]);
        await first.db.execute(sql`SET timezone = 'Pacific/Honolulu'`);
        const [tz] = rowsOf<{ tz: string }>(await first.db.execute(sql`SELECT current_setting('TimeZone') AS tz`));
        expect(tz?.tz).toBe("Pacific/Honolulu");
      } finally {
        await first.close();
      }

      const second = await createTestDatabase();
      try {
        expect(await second.db.select().from(schema.organizations)).toEqual([]);
        expect(await second.db.select().from(schema.channels)).toEqual([]);
        expect(await second.db.select().from(schema.messages)).toEqual([]);
        const [tz] = rowsOf<{ tz: string }>(await second.db.execute(sql`SELECT current_setting('TimeZone') AS tz`));
        expect(tz?.tz).not.toBe("Pacific/Honolulu");
        // Same underlying PGlite instance reused when no DDL/LISTEN occurred, but with a distinct `Database`
        // identity so `WeakMap<Database, ...>` caches never leak across sequential tests.
        expect(second.pglite).toBe(first.pglite);
        expect(second.db).not.toBe(first.db);
      } finally {
        await second.close();
      }
    },
  );

  test.skipIf(isServerDb)(
    "DDL, partition creation, drizzle metadata changes, temp tables, and LISTEN force fresh instances",
    async () => {
      // 1. Direct DDL (`CREATE TABLE`)
      const ddlDb = await createTestDatabase();
      try {
        await ddlDb.db.execute(sql`CREATE TABLE scratch_only_here (id int)`);
      } finally {
        await ddlDb.close();
      }
      const afterDdl = await createTestDatabase();
      try {
        expect(afterDdl.pglite).not.toBe(ddlDb.pglite);
        const [found] = rowsOf<{ reg: string | null }>(
          await afterDdl.db.execute(sql`SELECT to_regclass('public.scratch_only_here')::text AS reg`),
        );
        expect(found?.reg).toBeNull();
      } finally {
        await afterDdl.close();
      }

      // 2. DDL inside a stored function (`ensureMessagePartitions`)
      const partDb = await createTestDatabase();
      try {
        expect(await ensureMessagePartitions(partDb.db, 3)).toBe(1);
      } finally {
        await partDb.close();
      }
      const afterPart = await createTestDatabase();
      try {
        expect(afterPart.pglite).not.toBe(partDb.pglite);
        expect(await ensureMessagePartitions(afterPart.db, 3)).toBe(1);
      } finally {
        await afterPart.close();
      }

      // 3. `drizzle.__extra_schema` mutation
      const extraDb = await createTestDatabase();
      try {
        await applyExtraSchema(extraDb.db, "mutated-journal-hash", { statements: [] });
      } finally {
        await extraDb.close();
      }
      const afterExtra = await createTestDatabase();
      try {
        expect(afterExtra.pglite).not.toBe(extraDb.pglite);
      } finally {
        await afterExtra.close();
      }

      // 4. `LISTEN` taints and never leaks callbacks
      const listenDb = await createTestDatabase();
      try {
        if (listenDb.pglite) {
          const unsub = await listenDb.pglite.listen("w21_test_chan", () => {});
          await unsub();
        }
      } finally {
        await listenDb.close();
      }
      const afterListen = await createTestDatabase();
      try {
        expect(afterListen.pglite).not.toBe(listenDb.pglite);
      } finally {
        await afterListen.close();
      }
    },
  );

  test.skipIf(isServerDb)("concurrent databases stay isolated and double close tracks open count cleanly", async () => {
    const beforeOpen = openTestDatabases().count;
    const [a, b] = await Promise.all([createTestDatabase(), createTestDatabase()]);
    try {
      expect(a.pglite).not.toBe(b.pglite);
      expect(openTestDatabases().count).toBe(beforeOpen + 2);
      await a.db.insert(schema.organizations).values({ name: "OnlyInA" });
      expect(await b.db.select().from(schema.organizations)).toEqual([]);
      await a.close();
      await a.close();
      expect(openTestDatabases().count).toBe(beforeOpen + 1);
    } finally {
      await Promise.all([a.close(), b.close()]);
    }
    expect(openTestDatabases().count).toBe(beforeOpen);
  });

  test.skipIf(isServerDb)(
    "10 sequential database lifecycles with writes complete in under 1 second via reuse",
    async () => {
      // Ensure warm instance is in the pool.
      const warm = await createTestDatabase();
      await warm.close();

      const start = performance.now();
      for (let i = 0; i < 10; i++) {
        const ctx = await createTestDatabase();
        try {
          expect(await ctx.db.select().from(schema.organizations)).toEqual([]);
          await ctx.db.insert(schema.organizations).values({ name: `Bench ${i}` });
        } finally {
          await ctx.close();
        }
      }
      const elapsedMs = performance.now() - start;
      expect(elapsedMs).toBeLessThan(1_000);
    },
  );
});

describe("geometry harness and Dockerfile optimizations", () => {
  test("writeFrame pins content-visibility on frame-rev only and preserves auto on frame.html", () => {
    const dir = mkdtempSync(join(tmpdir(), "w21-frame-"));
    try {
      writeFrame(dir, "app.css", "rev.css");
      const forward = readFileSync(join(dir, "frame.html"), "utf8");
      const reverse = readFileSync(join(dir, "frame-rev.html"), "utf8");
      expect(forward).not.toContain("content-visibility:visible!important");
      expect(forward).not.toContain("data-geo-rev");
      expect(reverse).toContain('data-geo-rev="1"');
      expect(reverse).toContain("*{content-visibility:visible!important}");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("openTab.resize skips redundant CDP metric and touch emulation calls", async () => {
    const calls: { method: string; params: object }[] = [];
    const send = (async (method: string, params: object = {}) => {
      calls.push({ method, params });
      if (method === "Target.createTarget") return { targetId: "t1" };
      if (method === "Target.attachToTarget") return { sessionId: "s1" };
      if (method === "Runtime.evaluate") return { result: { value: true } };
      return {};
    }) as Parameters<typeof openTab>[0];

    const tab = await openTab(send, "file:///frame.html");
    calls.length = 0;

    await tab.resize(1280);
    await tab.resize(1280); // identical width + height + touch -> 0 CDP calls
    await tab.resize(320); // width + touch change -> 2 CDP calls
    await tab.resize(390); // width changes, touch stays true -> 1 CDP call
    await tab.resize(390); // identical -> 0 CDP calls

    expect(calls.filter((c) => c.method === "Emulation.setDeviceMetricsOverride")).toHaveLength(3);
    expect(calls.filter((c) => c.method === "Emulation.setTouchEmulationEnabled")).toHaveLength(2);
  });

  test("Dockerfile caches bun install before COPY . . and scopes runtime stage to server packages", () => {
    const dockerfile = readFileSync(join(ROOT, "Dockerfile"), "utf8");
    const [build = "", image = ""] = dockerfile.split(/^FROM oven\/bun:[\d.]+\n/m);

    const installAt = build.indexOf("RUN bun install --frozen-lockfile");
    const copyAllAt = build.indexOf("COPY . .");
    expect(installAt).toBeGreaterThan(0);
    expect(copyAllAt).toBeGreaterThan(installAt);
    expect(build).toContain("COPY package.json bun.lock bunfig.toml ./");
    expect(build).toContain("--production --filter '@dougbot/server' --filter '@dougbot/clients'");

    // Combined apt-get install layer in final runtime stage.
    expect(image.match(/\bapt-get update\b/g)?.length).toBe(1);
    expect(image).toContain("ffmpeg chromium");
  });
});
