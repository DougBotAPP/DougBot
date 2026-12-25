import { afterEach, beforeEach, expect, test } from "bun:test";
import { type Database, eq, schema } from "@dougbot/db";
import { createTestDatabase } from "@dougbot/db/testing";
import { createPostgresBlobStore } from "../src";

let db: Database;
let close: () => Promise<void>;
beforeEach(async () => {
  ({ db, close } = await createTestDatabase());
});
afterEach(() => close());

const bytes = (s: string) => new TextEncoder().encode(s);
const png = { contentType: "image/png" };

test("an org's files and logo carry the org and go with it; a person's photo belongs to no org", async () => {
  const [org] = await db.insert(schema.organizations).values({ name: "Acme" }).returning();
  if (!org) throw new Error("no org");
  const store = createPostgresBlobStore(db);
  const photo = "avatars/u1/0123456789abcdef.png";
  await store.put(`orgs/${org.id}/artifacts/a1/v1`, bytes("%PDF"), { contentType: "application/pdf" });
  await store.put(`org-logos/${org.id}/0123456789abcdef.png`, bytes("logo"), png);
  await store.put(photo, bytes("photo"), png);
  await store.put(photo, bytes("new photo"), png);

  expect(await store.get(photo)).toEqual({ body: bytes("new photo"), contentType: "image/png" });
  expect(await store.list("avatars/u1/")).toEqual([photo]);
  const rows = await db
    .select({ key: schema.blobs.key, orgId: schema.blobs.orgId })
    .from(schema.blobs)
    .orderBy(schema.blobs.key);
  expect(rows).toEqual([
    { key: photo, orgId: null },
    { key: `org-logos/${org.id}/0123456789abcdef.png`, orgId: org.id },
    { key: `orgs/${org.id}/artifacts/a1/v1`, orgId: org.id },
  ]);

  await db.delete(schema.organizations).where(eq(schema.organizations.id, org.id));
  expect(await store.list("")).toEqual([photo]);
  await store.delete(photo);
  expect(await store.get(photo)).toBeNull();
});

test("a feedback's file belongs to no org and is listed under feedback/", async () => {
  const store = createPostgresBlobStore(db);
  const shot = "feedback/0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b";
  await store.put(shot, bytes("shot"), png);

  expect(await store.get(shot)).toEqual({ body: bytes("shot"), contentType: "image/png" });
  expect(await store.list("feedback/")).toEqual([shot]);
  expect(await db.select({ orgId: schema.blobs.orgId }).from(schema.blobs)).toEqual([{ orgId: null }]);
  await store.delete(shot);
  expect(await store.list("feedback/")).toEqual([]);
});

test("any other key is refused", async () => {
  const store = createPostgresBlobStore(db);
  const keys = ["skills/s1/v1/a.md", "orgs/acme/a", "org-logos/acme/a.png", "avatars//a.png", "avatars/u1", ""];
  keys.push("feedback/abc", "feedback/0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b/x.png");
  for (const key of keys) {
    await expect(store.put(key, bytes("x"), { contentType: "text/plain" })).rejects.toThrow(/blob key/);
  }
  expect(await db.select().from(schema.blobs)).toEqual([]);
});

test("the part a range asks for, and the same refusal of one before the first byte", async () => {
  const [org] = await db.insert(schema.organizations).values({ name: "Acme" }).returning();
  if (!org) throw new Error("no org");
  const store = createPostgresBlobStore(db);
  await store.put(`orgs/${org.id}/reel.mp4`, bytes("0123456789"), { contentType: "video/mp4" });
  expect(await store.getRange?.(`orgs/${org.id}/reel.mp4`, 2, 5)).toEqual({
    body: bytes("2345"),
    contentType: "video/mp4",
    total: 10,
  });
  await expect(store.getRange?.(`orgs/${org.id}/reel.mp4`, -1, 4)).rejects.toThrow(RangeError);
  await expect(store.getRange?.(`orgs/${org.id}/reel.mp4`, 5, 2)).rejects.toThrow(RangeError);
});

test("getRange matches full-decode slicing across all base64 alignments, padding blocks, EOF, empty, deep offsets, and fallback", async () => {
  const [org] = await db.insert(schema.organizations).values({ name: "Acme" }).returning();
  if (!org) throw new Error("no org");
  const store = createPostgresBlobStore(db);

  // Missing key returns null.
  expect(await store.getRange?.(`orgs/${org.id}/missing.bin`, 0, 10)).toBeNull();

  // 0-byte blob returns empty slice with total 0.
  const emptyKey = `orgs/${org.id}/empty.bin`;
  await store.put(emptyKey, new Uint8Array(0), { contentType: "application/octet-stream" });
  expect(await store.getRange?.(emptyKey, 0, 0)).toEqual({
    body: new Uint8Array(0),
    contentType: "application/octet-stream",
    total: 0,
  });

  // Every size mod 3 (0, 1 with == padding, 2 with = padding) and every start/end combination.
  for (const len of [1, 2, 3, 4, 5, 6, 7, 10, 11, 12, 37]) {
    const data = new Uint8Array(len);
    for (let i = 0; i < len; i++) data[i] = (i * 53 + 11) & 255;
    const key = `orgs/${org.id}/len-${len}.bin`;
    await store.put(key, data, { contentType: "application/octet-stream" });

    // Every single-byte range (exercises start % 3 === 0, 1, 2 and trailing padded blocks).
    for (let i = 0; i < len; i++) {
      expect(await store.getRange?.(key, i, i)).toEqual({
        body: data.slice(i, i + 1),
        contentType: "application/octet-stream",
        total: len,
      });
    }
    // Cross-boundary multi-byte ranges, full range, past-EOF end, and out-of-bounds start.
    const ranges: [number, number][] = [
      [0, len - 1],
      [0, len + 10],
      [Math.max(0, len - 3), len + 5],
      [len, len + 5],
      [0, Number.MAX_SAFE_INTEGER],
      [Number.MAX_SAFE_INTEGER - 1, Number.MAX_SAFE_INTEGER],
    ];
    for (let s = 0; s < Math.min(len, 6); s++) {
      for (let e = s; e < Math.min(len, s + 7); e++) ranges.push([s, e]);
    }
    for (const [s, e] of ranges) {
      const got = await store.getRange?.(key, s, e);
      expect(got).toEqual({
        body: new Uint8Array(data.subarray(s, e + 1)),
        contentType: "application/octet-stream",
        total: len,
      });
    }
  }

  // Deep offset (> 262,144 base64 chars = > 196,608 raw bytes) exercises both prefix substring and SQL_ASCII bytea slice.
  const deepLen = 300_002; // len % 3 === 2 (ends with '=' padding)
  const deep = new Uint8Array(deepLen);
  for (let i = 0; i < deepLen; i++) deep[i] = (i * 131 + (i >> 7)) & 255;
  const deepKey = `orgs/${org.id}/deep.bin`;
  await store.put(deepKey, deep, { contentType: "video/mp4" });
  const deepRanges: [number, number][] = [
    [0, 100],
    [196_605, 196_620], // straddles the 262,144-char threshold
    [196_609, 196_700], // right above threshold, offset % 3 === 1
    [250_000, 250_512], // offset % 3 === 1
    [250_001, 250_513], // offset % 3 === 2
    [250_002, 250_514], // offset % 3 === 0
    [deepLen - 3, deepLen - 1],
    [deepLen - 1, deepLen - 1],
    [deepLen - 2, deepLen + 100],
    [deepLen, deepLen + 10],
  ];
  for (const [s, e] of deepRanges) {
    expect(await store.getRange?.(deepKey, s, e)).toEqual({
      body: new Uint8Array(deep.subarray(s, e + 1)),
      contentType: "video/mp4",
      total: deepLen,
    });
  }

  // Graceful fallback if a row's base64 contains newlines or mismatched stored `size`.
  const wrappedData = bytes("abcdefghijklmnopqrstuvwxyz0123456789");
  const rawB64 = Buffer.from(wrappedData).toString("base64");
  const wrappedKey = `orgs/${org.id}/wrapped.bin`;
  await db.insert(schema.blobs).values({
    key: wrappedKey,
    orgId: org.id,
    contentType: "text/plain",
    size: wrappedData.byteLength,
    content: `${rawB64.slice(0, 12)}\n${rawB64.slice(12)}`,
  });
  expect(await store.getRange?.(wrappedKey, 5, 19)).toEqual({
    body: new Uint8Array(wrappedData.subarray(5, 20)),
    contentType: "text/plain",
    total: wrappedData.byteLength,
  });
});
