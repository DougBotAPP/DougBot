import { type Database, eq, like, schema, sql } from "@dougbot/db";
import { type BlobStore, badBlobRange, readableRange } from "./blob";

const { blobs } = schema;
/** An org's files (`orgs/{orgId}/…`) and its logo (`org-logos/{orgId}/…`). */
const ORG_KEY = /^(?:orgs|org-logos)\/([0-9a-f-]{36})\//i;
/** A person's photo (`avatars/{userId}/…`): theirs in every org, so it belongs to none. */
const PERSON_KEY = /^avatars\/[^/]+\//;
/**
 * A file added to a feedback (`feedback/{fileId}`): kept before any workspace is named, and removed by the
 * feedback's own purge and sweep, so it belongs to no org either.
 */
const FEEDBACK_KEY = /^feedback\/[0-9a-f-]{36}$/i;

/** The largest file a Postgres row keeps: what the Drive took before files went up to 2 GB (ADR 0025). */
export const POSTGRES_OBJECT_BYTES = 50 * 1024 * 1024;

/**
 * Platform storage in Postgres, for deployments without a bucket. A key
 * starts with `orgs/{orgId}/` or `org-logos/{orgId}/` (the row carries that
 * org and is deleted with it), `avatars/{userId}/` or is `feedback/{fileId}`
 * (no org); any other key is refused. Can't sign URLs: downloads are streamed
 * by the server after its checks.
 */
export function createPostgresBlobStore(db: Database): BlobStore {
  const orgOf = (key: string) => {
    const orgId = ORG_KEY.exec(key)?.[1];
    if (orgId) return orgId;
    if (PERSON_KEY.test(key) || FEEDBACK_KEY.test(key)) return null;
    throw new Error(
      `blob key must start with orgs/{orgId}/, org-logos/{orgId}/ or avatars/{userId}/, or be feedback/{fileId}: ${key}`,
    );
  };
  return {
    kind: "postgres",
    // A row holds the bytes as base64 text, read and written whole: files past this go on disk or in a bucket.
    maxObjectBytes: POSTGRES_OBJECT_BYTES,
    async put(key, body, { contentType }) {
      const row = {
        key,
        orgId: orgOf(key),
        contentType,
        size: body.byteLength,
        content: Buffer.from(body).toString("base64"),
      };
      await db
        .insert(blobs)
        .values(row)
        .onConflictDoUpdate({
          target: blobs.key,
          set: { contentType: row.contentType, size: row.size, content: row.content },
        });
    },
    async get(key) {
      const [row] = await db.select().from(blobs).where(eq(blobs.key, key));
      if (!row) return null;
      return { body: new Uint8Array(Buffer.from(row.content, "base64")), contentType: row.contentType };
    },
    async getRange(key, start, end) {
      if (!readableRange(start, end)) throw badBlobRange(start, end);
      // Every 3 raw bytes map to 4 base64 ASCII chars (1-based in SQL). Clamp offsets below Postgres's 1 GiB text
      // ceiling so huge caller ranges never overflow 32-bit SQL `substring` arguments.
      const MAX_RAW_OFFSET = 805_306_368;
      const pastLimit = start >= MAX_RAW_OFFSET;
      const sqlStart = pastLimit ? MAX_RAW_OFFSET : start;
      const blockStart = pastLimit ? 0 : Math.floor(start / 3);
      const charStart = pastLimit ? 1 : blockStart * 4 + 1;
      const clampedEnd = Math.min(end, MAX_RAW_OFFSET - 1);
      const charLen = pastLimit ? 0 : (Math.ceil((clampedEnd + 1) / 3) - blockStart) * 4;
      // On a UTF-8 Postgres DB, `substring(text from N for L)` walks N characters byte-by-byte from byte 1; for deep
      // offsets, slicing via `convert_to(..., 'SQL_ASCII')` does O(1) byte indexing on pure-ASCII base64 while still
      // sending only `charLen` bytes over the wire. The `CASE` skips touching TOAST for out-of-bounds/empty reads.
      const sliceExpr =
        charStart <= 262_144
          ? sql<string>`substring(${blobs.content} from ${charStart}::int for ${charLen}::int)`
          : sql<string>`convert_from(substring(convert_to(${blobs.content}, 'SQL_ASCII') from ${charStart}::int for ${charLen}::int), 'SQL_ASCII')`;
      const [row] = await db
        .select({
          contentType: blobs.contentType,
          size: blobs.size,
          contentLen: sql<number>`octet_length(${blobs.content})`,
          slice: sql<string>`CASE WHEN ${blobs.size} > ${sqlStart}::int AND octet_length(${blobs.content}) = ((${blobs.size}::bigint + 2) / 3) * 4 THEN ${sliceExpr} ELSE '' END`,
        })
        .from(blobs)
        .where(eq(blobs.key, key));
      if (!row) return null;
      const expectedLen = row.size >= 0 ? Math.ceil(row.size / 3) * 4 : -1;
      const fullFallback = async () => {
        const [full] = await db
          .select({ content: blobs.content, contentType: blobs.contentType })
          .from(blobs)
          .where(eq(blobs.key, key));
        if (!full) return null;
        const whole = Buffer.from(full.content, "base64");
        return {
          body: new Uint8Array(whole.subarray(start, end + 1)),
          contentType: full.contentType,
          total: whole.length,
        };
      };
      if (Number(row.contentLen) !== expectedLen) return fullFallback();
      if (row.size === 0 || start >= row.size) {
        return { body: new Uint8Array(0), contentType: row.contentType, total: row.size };
      }
      const decoded = Buffer.from(row.slice, "base64");
      const offset = start % 3;
      const want = Math.min(end, row.size - 1) - start + 1;
      if (decoded.length < offset + want) return fullFallback();
      return {
        body: new Uint8Array(decoded.subarray(offset, offset + want)),
        contentType: row.contentType,
        total: row.size,
      };
    },
    async delete(key) {
      await db.delete(blobs).where(eq(blobs.key, key));
    },
    async list(prefix, limit = 1000) {
      const escaped = prefix.replace(/[\\%_]/g, (c) => `\\${c}`);
      const rows = await db
        .select({ key: blobs.key })
        .from(blobs)
        .where(like(blobs.key, `${escaped}%`))
        .orderBy(blobs.key)
        .limit(limit);
      return rows.map((r) => r.key);
    },
    async signedUrl() {
      return null;
    },
  };
}
