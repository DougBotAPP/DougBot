import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rowsOf, schema, sql } from "@dougbot/db";
import { createTestDatabase } from "@dougbot/db/testing";
import { createDiskBlobStore, createPostgresSearchResolver } from "../src";

describe("createDiskBlobStore optimizations", () => {
  let dir = "";
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "disk-blob-opt-"));
  });
  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
    dir = "";
  });

  test("get() returns an exact Uint8Array view without corrupting data across sizes", async () => {
    const store = createDiskBlobStore(dir);
    const large = new Uint8Array(2 * 1024 * 1024);
    for (let i = 0; i < large.length; i += 997) large[i] = (i * 31) & 0xff;
    await store.put("orgs/o1/large.bin", large, { contentType: "application/octet-stream" });
    await store.put("orgs/o1/empty.bin", new Uint8Array(0), { contentType: "application/octet-stream" });

    const got = await store.get("orgs/o1/large.bin");
    expect(got).not.toBeNull();
    expect(got?.body).toBeInstanceOf(Uint8Array);
    expect(Buffer.isBuffer(got?.body)).toBe(false);
    expect(got?.body).toEqual(large);
    expect(got?.contentType).toBe("application/octet-stream");

    const empty = await store.get("orgs/o1/empty.bin");
    expect(empty?.body).toEqual(new Uint8Array(0));
  });

  test("cached directory creation retries with 0o700 mkdir on ENOENT for put() and putFile(), and clears on deletePrefix()", async () => {
    const store = createDiskBlobStore(join(dir, "blobs"));
    const src = join(dir, "source.bin");
    await writeFile(src, "from-disk");

    // Seed cache for both put() and putFile() directories.
    await store.put("orgs/o1/a/one", new TextEncoder().encode("1"), { contentType: "text/plain" });
    await store.putFile?.("orgs/o1/b/one", src, { contentType: "text/plain", size: 9, sha256: "" });

    // Remove the cached directories externally: next put() and putFile() must catch ENOENT and recreate at 0o700.
    await rm(join(dir, "blobs/orgs/o1"), { recursive: true, force: true });

    await store.put("orgs/o1/a/two", new TextEncoder().encode("2"), { contentType: "text/plain" });
    await store.putFile?.("orgs/o1/b/two", src, { contentType: "text/plain", size: 9, sha256: "" });

    expect((await stat(join(dir, "blobs/orgs/o1/a"))).mode & 0o777).toBe(0o700);
    expect((await stat(join(dir, "blobs/orgs/o1/b"))).mode & 0o777).toBe(0o700);
    expect((await stat(join(dir, "blobs/orgs/o1/b/two"))).mode & 0o777).toBe(0o600);
    expect(new TextDecoder().decode((await store.get("orgs/o1/a/two"))?.body)).toBe("2");
    expect(new TextDecoder().decode((await store.get("orgs/o1/b/two"))?.body)).toBe("from-disk");

    // deletePrefix() clears the cached directories so writing under the prefix again recreates 0o700 directories.
    await store.deletePrefix?.("orgs/o1/");
    await store.put("orgs/o1/a/three", new TextEncoder().encode("3"), { contentType: "text/plain" });
    expect((await stat(join(dir, "blobs/orgs/o1/a"))).mode & 0o777).toBe(0o700);
    expect(new TextDecoder().decode((await store.get("orgs/o1/a/three"))?.body)).toBe("3");
  });

  test("parallel delete() removes both blob and .type sidecar, and single-pass list() filters, sorts and slices accurately", async () => {
    const store = createDiskBlobStore(dir);
    await store.put("orgs/o1/items/c", new TextEncoder().encode("c"), { contentType: "text/plain" });
    await store.put("orgs/o1/items/a", new TextEncoder().encode("a"), { contentType: "text/plain" });
    await store.put("orgs/o1/items/b", new TextEncoder().encode("b"), { contentType: "text/plain" });
    // Orphan files without a matching pair must not show up in list().
    await writeFile(join(dir, "orgs/o1/items/orphan"), "x");
    await writeFile(join(dir, "orgs/o1/items/dangling.type"), "text/plain");

    expect(await store.list("orgs/o1/items/")).toEqual(["orgs/o1/items/a", "orgs/o1/items/b", "orgs/o1/items/c"]);
    expect(await store.list("orgs/o1/items/", 2)).toEqual(["orgs/o1/items/a", "orgs/o1/items/b"]);
    // Prefix matching part of `.type` must not falsely match the base key.
    expect(await store.list("orgs/o1/items/a.t")).toEqual([]);

    await store.delete("orgs/o1/items/b");
    expect(await store.get("orgs/o1/items/b")).toBeNull();
    expect(await store.list("orgs/o1/items/")).toEqual(["orgs/o1/items/a", "orgs/o1/items/c"]);
  });
});

describe("createPostgresSearchResolver skips no-op ON CONFLICT rewrites", () => {
  let close: (() => Promise<void>) | undefined;
  afterEach(async () => {
    await close?.();
    close = undefined;
  });

  test("unchanged batch, single-row, and message upserts perform 0 heap/index rewrites; every changed column updates", async () => {
    const ctx = await createTestDatabase();
    close = ctx.close;
    const { db } = ctx;
    const orgId = crypto.randomUUID();
    const channelId = crypto.randomUUID();
    await db.insert(schema.organizations).values({ id: orgId, name: "Search Org" });
    await db.insert(schema.channels).values({ id: channelId, orgId, name: "general" });

    const search = await createPostgresSearchResolver(db).forOrg(orgId);
    const createdAt = new Date("2026-06-01T12:00:00.000Z");
    const makeVec = (hot: number) => {
      const v = new Array<number>(1024).fill(0);
      v[hot % 1024] = 1;
      v[(hot + 13) % 1024] = 0.25;
      return v;
    };

    const rowVersions = async () => {
      const rows = rowsOf<{ source_id: string; ctid: string; xmin: string; updated_at: string }>(
        await db.execute(
          sql`select source_id::text, ctid::text, xmin::text, updated_at::text from ${schema.searchDocuments} where org_id = ${orgId}`,
        ),
      );
      return new Map(rows.map((r) => [r.source_id, r]));
    };
    const updateCount = async () =>
      Number(
        rowsOf<{ n_tup_upd: string }>(
          await db.execute(sql`select n_tup_upd::text from pg_stat_user_tables where relname = 'search_documents'`),
        )[0]?.n_tup_upd ?? 0,
      );

    // 1. Batch upsert (200 docs with 1024-dim vectors): identical re-upsert rewrites 0 rows.
    const batchDocs = Array.from({ length: 200 }, (_, i) => ({
      orgId,
      kind: "wiki" as const,
      sourceId: crypto.randomUUID(),
      channelIds: [] as string[],
      title: `Doc ${i}`,
      body: `Body text for document ${i}`,
      embedding: makeVec(i),
      embeddingModel: "embed-v1",
      createdAt,
    }));
    await search.upsert(batchDocs);
    const beforeBatch = await rowVersions();
    const updBeforeBatch = await updateCount();

    await search.upsert(batchDocs);
    const afterBatch = await rowVersions();
    const updAfterBatch = await updateCount();

    expect(updAfterBatch - updBeforeBatch).toBe(0);
    for (const d of batchDocs) {
      expect(afterBatch.get(d.sourceId)).toEqual(beforeBatch.get(d.sourceId));
    }

    // 2. Mixed batch: change only 2 docs out of 200; only those 2 rewrite.
    const mutatedBatch = batchDocs.map((d, i) =>
      i === 5 ? { ...d, title: "Doc 5 updated" } : i === 10 ? { ...d, embedding: makeVec(999) } : d,
    );
    await search.upsert(mutatedBatch);
    const afterMixed = await rowVersions();
    let changedCount = 0;
    for (const d of batchDocs) {
      const prev = beforeBatch.get(d.sourceId);
      const curr = afterMixed.get(d.sourceId);
      if (prev?.ctid !== curr?.ctid || prev?.xmin !== curr?.xmin) changedCount++;
    }
    expect(changedCount).toBe(2);
    expect(afterMixed.get(batchDocs[5]?.sourceId as string)?.ctid).not.toBe(
      beforeBatch.get(batchDocs[5]?.sourceId as string)?.ctid,
    );
    expect(afterMixed.get(batchDocs[10]?.sourceId as string)?.ctid).not.toBe(
      beforeBatch.get(batchDocs[10]?.sourceId as string)?.ctid,
    );

    // 3. Single-row message upsert (uses SELECT ... FROM channels FOR SHARE): unchanged re-upsert rewrites 0 rows.
    const msgDoc = {
      orgId,
      kind: "message" as const,
      sourceId: crypto.randomUUID(),
      channelIds: [channelId],
      title: "",
      body: "Ship release 2.0",
      embedding: null as number[] | null,
      embeddingModel: null as string | null,
      createdAt,
    };
    await search.upsert([msgDoc]);
    const msgV1 = (await rowVersions()).get(msgDoc.sourceId);
    await search.upsert([msgDoc]);
    const msgV2 = (await rowVersions()).get(msgDoc.sourceId);
    expect(msgV2).toEqual(msgV1);

    // 4. Every mutable column triggers an update when changed (single-row path).
    const singleId = crypto.randomUUID();
    const base = {
      orgId,
      kind: "context_item" as const,
      sourceId: singleId,
      channelIds: [] as string[],
      title: "Rule A",
      keywords: "alpha",
      body: "Always verify backups",
      embedding: makeVec(1) as number[] | null,
      embeddingModel: "embed-v1" as string | null,
      createdAt,
    };
    await search.upsert([base]);
    let prev = (await rowVersions()).get(singleId);

    const mutations: Partial<typeof base>[] = [
      { title: "Rule B" },
      { keywords: "beta" },
      { body: "Always verify backups twice" },
      { channelIds: [channelId] },
      { embedding: makeVec(2) },
      { embeddingModel: "embed-v2" },
      { embedding: null, embeddingModel: null },
      { embedding: makeVec(3), embeddingModel: "embed-v3" },
      { createdAt: new Date("2026-06-02T12:00:00.000Z") },
    ];
    let current = { ...base };
    for (const patch of mutations) {
      current = { ...current, ...patch };
      await search.upsert([current]);
      const next = (await rowVersions()).get(singleId);
      expect(next?.ctid).not.toBe(prev?.ctid);
      // Re-upserting the exact same state immediately after must be a no-op.
      await search.upsert([current]);
      const repeated = (await rowVersions()).get(singleId);
      expect(repeated).toEqual(next);
      prev = next;
    }
  });
});
