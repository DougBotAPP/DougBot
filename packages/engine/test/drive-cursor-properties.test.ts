import { afterEach, expect, test } from "bun:test";
import { eq, schema, sql } from "@dougbot/db";
import { type ArtifactKind, type ArtifactSort, listArtifacts, listArtifactsPage, ValidationError } from "../src";
import { addMember, setupEach } from "./fixtures";

const setup = setupEach(afterEach);
const cursorKey = crypto.getRandomValues(new Uint8Array(32));
const sorts = ["recent", "name", "kind"] as const;
const file = (orgId: string, userId: string, title: string, kind: ArtifactKind = "file") => ({
  id: crypto.randomUUID(),
  orgId,
  title,
  kind,
  createdByType: "person",
  createdById: userId,
  updatedByType: "person",
  updatedById: userId,
});

test("cursor continuation survives insertion and removal before the cut and deletion of the last returned file", async () => {
  const { db, org, owner } = await setup();
  const read = (sort: ArtifactSort, cursor?: string) =>
    listArtifactsPage(db, owner.id, org.id, { cursorKey, sort, limit: 2, cursor, includeCounts: !cursor });
  for (const sort of sorts) {
    const initial = ["b", "c", "d", "e", "f"].map((title, i) => ({
      ...file(org.id, owner.id, title),
      updatedAt: new Date(1_700_000_000_000 - i),
    }));
    await db.insert(schema.artifacts).values(initial);
    const first = await read(sort);
    expect(first.artifacts.map((x) => x.title)).toEqual(["b", "c"]);
    const cursor = first.nextCursor;
    if (!cursor) throw new Error("Missing cursor");
    const inserted = file(org.id, owner.id, "a");
    for (const action of ["stable", "insert", "remove first", "remove anchor"]) {
      if (action === "insert") await db.insert(schema.artifacts).values(inserted);
      if (action === "remove first") {
        await db.delete(schema.artifacts).where(eq(schema.artifacts.id, inserted.id));
        await db.delete(schema.artifacts).where(eq(schema.artifacts.title, "b"));
      }
      if (action === "remove anchor") await db.delete(schema.artifacts).where(eq(schema.artifacts.title, "c"));
      const page = await read(sort, cursor);
      expect(page.artifacts.map((x) => x.title)).toEqual(["d", "e"]);
      expect(page.counts).toBeUndefined();
      if (!page.nextCursor) throw new Error("Missing last page");
      const end = await read(sort, page.nextCursor);
      expect(end.artifacts.map((x) => x.title)).toEqual(["f"]);
      expect(end.nextCursor).toBeNull();
    }
    await db.delete(schema.artifacts).where(eq(schema.artifacts.orgId, org.id));
  }
});

test("Drive sort keys retain PostgreSQL microseconds, tied ids, kind groups and case folding at every cut", async () => {
  const { db, org, owner } = await setup();
  const data = Array.from({ length: 39 }, (_, i) =>
    file(
      org.id,
      owner.id,
      ["A", "a", "Résumé", "résumé", "👋".repeat(100), "ab|c"][i % 6] ?? "",
      schema.artifactKindEnum.enumValues[i % 12],
    ),
  );
  await db.insert(schema.artifacts).values(data.map((r, i) => ({ ...r, excerpt: String(i % 4) })));
  await db
    .update(schema.artifacts)
    .set({ updatedAt: sql`'2026-01-11T00:00:00.123400Z'::timestamptz + excerpt::int * interval '1 microsecond'` })
    .where(eq(schema.artifacts.orgId, org.id));
  for (const sort of sorts) {
    const expected = (await listArtifacts(db, { type: "person", userId: owner.id }, org.id, { sort })).map((x) => x.id);
    expect(new Set(expected).size).toBe(data.length);
    for (const limit of [1, 2, 7, 13, 38, 39, 200]) {
      let cursor: string | undefined;
      const got: string[] = [];
      do {
        const page = await listArtifactsPage(db, owner.id, org.id, {
          limit,
          cursorKey,
          cursor,
          sort,
          includeCounts: !cursor,
        });
        if (!cursor) expect(Object.values(page.counts ?? {}).reduce((a, b) => a + b, 0)).toBe(data.length);
        got.push(...page.artifacts.map((x) => x.id));
        cursor = page.nextCursor ?? undefined;
        if (cursor) expect(page.artifacts).toHaveLength(limit);
      } while (cursor && got.length <= data.length);
      expect(got).toEqual(expected);
    }
  }
}, 60_000);

test("Drive continuation rechecks access and filters, accepts old offsets and refuses mismatched cursors", async () => {
  const { db, org, owner } = await setup();
  const other = await addMember(db, org.id, "member", "bia");
  const data = ["a", "b", "c", "d", "e"].map((title, i) => ({
    ...file(org.id, owner.id, title, i % 2 ? "table" : "file"),
    share: "everyone" as const,
  }));
  await db.insert(schema.artifacts).values(data);
  const read = (userId: string, cursor?: string, sort: ArtifactSort = "name") =>
    listArtifactsPage(db, userId, org.id, { limit: 1, cursorKey, cursor, sort, includeCounts: !cursor });
  const legacy = await read(other.id, "1");
  expect(legacy.artifacts.map((r) => r.title)).toEqual(["b"]);
  const cursor = legacy.nextCursor;
  if (!cursor) throw new Error("Missing continuation");
  await db.update(schema.artifacts).set({ share: "conversation" }).where(eq(schema.artifacts.title, "c"));
  expect((await read(other.id, cursor)).artifacts.map((r) => r.title)).toEqual(["d"]);
  const filtered = await listArtifactsPage(db, other.id, org.id, {
    cursorKey,
    cursor,
    sort: "name",
    kinds: ["file"],
    includeCounts: true,
    limit: 3,
  });
  expect(filtered.artifacts.map((r) => r.title)).toEqual(["e"]);
  expect(filtered.counts).toEqual({ file: 2, table: 2 });
  await expect(read(owner.id, cursor)).rejects.toBeInstanceOf(ValidationError);
  await expect(read(other.id, cursor, "recent")).rejects.toBeInstanceOf(ValidationError);
  for (const bad of ["bad", "12345678", "v1.bad.bad.bad"])
    await expect(read(other.id, bad)).rejects.toBeInstanceOf(ValidationError);
});
