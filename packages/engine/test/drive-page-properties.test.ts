import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMemoryBlobStore, singleStoreResolver } from "@dougbot/adapters";
import { countQueries, eq, schema } from "@dougbot/db";
import {
  artifactFile,
  artifactOrigins,
  countByFolder,
  createArtifact,
  createFileArtifact,
  createFileArtifactsBatch,
  fileBytesOf,
  fileReach,
  getArtifact,
  idRef,
  listArtifacts,
  listArtifactsPage,
  listArtifactVersions,
  listDeletedArtifacts,
  openDm,
  personOpensArtifact,
  withPersonFacts,
} from "../src";
import { enableCaches } from "../src/cache";
import { getChannelCached, getChannelDirectory } from "../src/channel-cache";
import { addMember, setupEach } from "./fixtures";
import { agentRunRow, channelRoutine, fire } from "./routine-fixtures";

const setup = setupEach(afterEach);
afterEach(() => enableCaches(false));
const person = (userId: string) => ({ type: "person" as const, userId });

test("49e2bddb83 5bef200137: pills, previews, versions and downloads agree on the filename type for older uploads", async () => {
  const { db, org, owner, artifactDeps } = await setup();
  const actor = person(owner.id);
  const bytes = new TextEncoder().encode("old");
  for (const [ext, type] of [
    ["png", "image/png"],
    ["jpg", "image/jpeg"],
    ["pdf", "application/pdf"],
    ["mp4", "video/mp4"],
  ] as const) {
    for (const suffix of [ext, ext.toUpperCase()]) {
      const name = `v1.report.${suffix}`;
      const { id } = await createFileArtifact(artifactDeps, actor, org.id, { title: "Report", name, bytes });
      await db
        .update(schema.artifactVersions)
        .set({ contentType: "application/octet-stream" })
        .where(eq(schema.artifactVersions.artifactId, id));
      const item = await getArtifact(artifactDeps, actor, org.id, id);
      expect(item.content).toMatchObject({ kind: "file", name, contentType: type });
      const [head] = await listArtifactVersions(artifactDeps, actor, org.id, id);
      expect(head?.file?.contentType).toBe(type);
      expect((await artifactFile(artifactDeps, owner.id, org.id, id)).contentType).toBe(type);
      expect((await fileBytesOf(artifactDeps, actor, org.id, id)).contentType).toBe(type);
      expect(await idRef(db, owner.id, org.id, id)).toMatchObject({ fileName: name, contentType: type });
    }
  }
});

test("Drive counts, pages, folders and trash use the same channel rules across batch sizes", async () => {
  const { db, org, owner } = await setup();
  const member = await addMember(db, org.id, "member", "bia");
  const rooms = Array.from({ length: 36 }, (_, i) => ({
    id: crypto.randomUUID(),
    orgId: org.id,
    name: `team-${i}`,
    visibility: i % 4 === 0 ? ("public" as const) : ("private" as const),
  }));
  await db.insert(schema.channels).values(rooms);
  await db
    .insert(schema.channelMembers)
    .values(rooms.filter((_, i) => i % 4 === 1).map((c) => ({ orgId: org.id, channelId: c.id, userId: member.id })));
  const rows = rooms.map((c, i) => ({
    orgId: org.id,
    id: crypto.randomUUID(),
    title: c.name,
    channelId: c.id,
    kind: i % 2 ? ("table" as const) : ("file" as const),
    share: i % 4 === 2 ? ("everyone" as const) : ("conversation" as const),
    createdByType: "person",
    createdById: member.id,
    updatedByType: "person",
    updatedById: member.id,
  }));
  await db
    .insert(schema.artifacts)
    .values([...rows, ...rows.map((r) => ({ ...r, id: crypto.randomUUID(), deletedAt: new Date() }))]);
  for (const userId of [member.id, owner.id]) {
    const expected = rows.filter((_, i) => userId === owner.id || i % 4 !== 3);
    const counts = {
      file: expected.filter((r) => r.kind === "file").length,
      table: expected.filter((r) => r.kind === "table").length,
    };
    expect(await countByFolder(db, person(userId), org.id)).toEqual({ "": expected.length });
    expect((await listDeletedArtifacts(db, userId, org.id)).map((a) => a.title).sort()).toEqual(
      expected.map((a) => a.title).sort(),
    );
    for (const limit of [1, 5, 6, 20, 21, 36]) {
      const seen: string[] = [];
      do {
        const page = await listArtifactsPage(db, userId, org.id, {
          sort: "name",
          limit,
          offset: seen.length,
          includeCounts: true,
        });
        expect(page.counts).toEqual(counts);
        for (const a of page.artifacts) {
          const i = rows.findIndex((r) => r.id === a.id);
          const outside = userId !== owner.id && i % 4 === 2;
          expect(a.audience).toEqual({
            kind: "channel",
            name: a.title,
            private: i % 4 !== 0,
            ...(outside ? { outside: true } : {}),
          });
          expect([a.canShare, a.canDelete]).toEqual([i % 4 !== 0 && !outside, true]);
          seen.push(a.title);
        }
        if (!page.nextCursor) break;
        expect(page.nextCursor).toBe(String(seen.length));
        expect(page.artifacts).toHaveLength(limit);
      } while (seen.length <= rows.length);
      expect(seen).toEqual(expected.map((a) => a.title).sort());
    }
    const tables = await listArtifactsPage(db, userId, org.id, {
      kinds: ["table"],
      limit: 40,
      offset: 0,
      includeCounts: true,
    });
    expect(tables.counts).toEqual(counts);
    expect(tables.artifacts).toHaveLength(counts.table);
  }
}, 60000);

test("audience lookups batch a cold page even below the old six-channel threshold", async () => {
  const { db, org } = await setup();
  const member = await addMember(db, org.id, "member", "bia");
  const rooms = Array.from({ length: 32 }, (_, i) => ({
    id: crypto.randomUUID(),
    orgId: org.id,
    name: `r${i}`,
    visibility: "private" as const,
  }));
  await db.insert(schema.channels).values(rooms);
  const entries = rooms.map((c) => ({
    id: crypto.randomUUID(),
    kind: "file" as const,
    channelId: c.id,
    createdBy: personAuthor(member.id),
    inDrive: true,
  }));
  for (const cache of [false, true]) {
    for (const n of [2, 5, 6, 20, 21, 32]) {
      enableCaches(false);
      enableCaches(cache);
      const slice = entries.slice(0, n).reverse();
      const { result, queries } = await countQueries(() => withPersonFacts(db, member.id, org.id, slice));
      expect(result.map((a) => a.id)).toEqual(slice.map((a) => a.id));
      expect(result.every((a) => a.audience.kind === "channel" && a.audience.outside && !a.canShare)).toBe(true);
      if (cache && n <= 5) {
        expect(queries).toBeLessThanOrEqual(3);
        const warm = await countQueries(() => withPersonFacts(db, member.id, org.id, slice));
        expect(warm.result).toEqual(result);
        expect(warm.queries).toBe(0);
      } else expect(queries).toBeLessThanOrEqual(2);
    }
  }
});
const personAuthor = (id: string) => ({ type: "person" as const, id });

test("DM sides and gone labels follow the individual file under permutation and repetition", async () => {
  const { db, org, owner } = await setup();
  const viewer = await addMember(db, org.id, "member", "viewer");
  const people = await Promise.all(Array.from({ length: 8 }, (_, i) => addMember(db, org.id, "member", `member${i}`)));
  const entries: Parameters<typeof withPersonFacts>[3] = [];
  for (const [i, p] of people.entries()) {
    const channel = await openDm(db, i % 2 ? owner.id : viewer.id, org.id, { userId: p.id });
    entries.push({
      id: crypto.randomUUID(),
      kind: "file" as const,
      channelId: channel.id,
      createdBy: personAuthor(viewer.id),
      inDrive: true,
    });
    if (i % 4 === 2) await db.update(schema.users).set({ blockedAt: new Date() }).where(eq(schema.users.id, p.id));
  }
  const read = async (rows: typeof entries) => withPersonFacts(db, viewer.id, org.id, rows);
  const expected = new Map<string, Awaited<ReturnType<typeof read>>[number]>();
  for (const [i, row] of entries.entries()) {
    const [single] = await read([row]);
    if (!single) throw new Error("Missing DM file");
    expect(single.canShare).toBe(i % 2 === 0);
    if (i % 2 === 0)
      expect(single.audience).toEqual({
        kind: "dm",
        with: personAuthor(people[i]?.id ?? ""),
        ...(i % 4 === 2 ? { gone: true } : {}),
      });
    else
      expect(single.audience).toMatchObject({
        kind: "dm",
        with: null,
        between: expect.arrayContaining([personAuthor(owner.id), personAuthor(people[i]?.id ?? "")]),
      });
    expected.set(row.id, single);
  }
  for (const rows of [entries, [...entries].reverse(), [...entries, ...entries]])
    expect(await read(rows)).toEqual(rows.flatMap((r) => expected.get(r.id) ?? []));
});

test("6193e0e48e 379bcec793: routine files reach the report DM while creator uploads stay out of the routine list", async () => {
  const f = await setup();
  const { db, org, owner, agent, artifactDeps } = f;
  const other = await addMember(db, org.id, "member", "other");
  const dm = await openDm(db, owner.id, org.id, { agentId: agent.id });
  const routine = await channelRoutine(f, { target: { type: "dm" } });
  const run = await agentRunRow(f, (await fire(f, routine.id, new Date())).agentRunId);
  const actor = { type: "agent" as const, agentId: agent.id, channelId: run.channelId, runId: run.id };
  const mine: string[] = [];
  const saved: string[] = [];
  for (const who of [person(owner.id), actor]) {
    for (const kind of ["file", "table"]) {
      const input = { title: kind, channelId: dm.id };
      const item =
        kind === "file"
          ? await createFileArtifact(artifactDeps, who, org.id, {
              ...input,
              name: "notes.txt",
              bytes: new TextEncoder().encode("notes"),
            })
          : await createArtifact(artifactDeps, who, org.id, {
              ...input,
              content: { kind: "table", columns: ["a"], rows: [["one"]] },
            });
      expect(item.channelId).toBe(dm.id);
      expect(await fileReach(db, org.id, item.id)).toContain(owner.name);
      (who.type === "agent" ? saved : mine).push(item.id);
    }
  }
  const ids = async (who: typeof actor | ReturnType<typeof person>) =>
    (await listArtifacts(db, who, org.id)).map((r) => r.id).sort();
  expect(await ids(actor)).toEqual(saved.sort());
  expect(await ids(person(owner.id))).toEqual([...saved, ...mine].sort());
  expect(await ids(person(other.id))).toEqual([]);
});

test("parent readers agree across single opens, mixed pages, audience labels and the trash", async () => {
  const { db, org, owner, general } = await setup();
  const viewer = await addMember(db, org.id, "member", "viewer");
  const userId = viewer.id;
  const orgId = org.id;
  const rooms = (["task", "task", "task", "file", "file", "file", "channel"] as const).map((kind, i) => ({
    id: crypto.randomUUID(),
    orgId,
    kind,
    visibility: "private" as const,
    name: `parent-${i}`,
  }));
  await db.insert(schema.channels).values(rooms);
  const author = (id: string) => ({
    createdByType: "person",
    createdById: id,
    updatedByType: "person",
    updatedById: id,
  });
  await db.insert(schema.issues).values(
    rooms.slice(0, 3).map((c, i) => ({
      orgId,
      number: i + 1,
      title: c.name,
      conversationChannelId: c.id,
      restricted: i !== 0,
      audienceUserIds: i === 0 ? [] : [i === 1 ? userId : owner.id],
      createdByType: "person",
      createdById: owner.id,
    })),
  );
  await db.insert(schema.artifacts).values(
    rooms.slice(3, 6).map((c, i) => ({
      orgId,
      kind: "document" as const,
      title: c.name,
      conversationChannelId: c.id,
      share: "people" as const,
      shareUserIds: [i === 1 ? owner.id : userId],
      deletedAt: i === 2 ? new Date() : null,
      ...author(owner.id),
    })),
  );
  const dm = await openDm(db, owner.id, orgId, { userId });
  const rows = [...rooms, general, dm].map((c, i) => ({
    id: crypto.randomUUID(),
    orgId,
    kind: "file" as const,
    title: `child-${i}`,
    channelId: c.id,
    ...author(userId),
  }));
  await db
    .insert(schema.artifacts)
    .values([...rows, ...rows.map((r) => ({ ...r, id: crypto.randomUUID(), deletedAt: new Date() }))]);
  const reads = [true, true, false, true, false, false, false, true, true];
  const expected = rows.filter((_, i) => reads[i]).map((r) => r.title);
  for (const cache of [false, true]) {
    enableCaches(cache);
    const entries = rows.map((r) => ({ ...r, inDrive: true, createdBy: personAuthor(userId) }));
    for (const [i, row] of entries.entries()) {
      expect(await personOpensArtifact(db, userId, orgId, row.id)).toBe(reads[i] ?? false);
      const [single] = await withPersonFacts(db, userId, orgId, [row]);
      expect(single?.canShare).toBe(reads[i] === true && row.channelId !== general.id);
    }
    const mixed = await withPersonFacts(db, userId, orgId, entries);
    expect(mixed.map((r) => r.canShare)).toEqual(rows.map((r, i) => reads[i] === true && r.channelId !== general.id));
    const page = await listArtifactsPage(db, userId, orgId, {
      kind: "file",
      limit: 20,
      offset: 0,
      includeCounts: true,
    });
    expect(page.artifacts.map((r) => r.title).sort()).toEqual(expected);
    expect(page.counts).toEqual({ file: expected.length, document: 1 });
    expect((await listDeletedArtifacts(db, userId, orgId)).map((r) => r.title).sort()).toEqual(expected);
  }
});

test("origin labels keep each DM separate from ordinary rooms and creator labels", async () => {
  const { db, org, owner, agent, general } = await setup();
  const viewer = await addMember(db, org.id, "member", "viewer");
  const first = await openDm(db, owner.id, org.id, { agentId: agent.id });
  const second = await openDm(db, viewer.id, org.id, { agentId: agent.id });
  const a = { channelId: first.id, createdBy: { type: "agent" as const, id: agent.id } };
  const b = { channelId: second.id, createdBy: personAuthor(viewer.id) };
  const c = { channelId: general.id, createdBy: personAuthor(owner.id) };
  for (const rows of [
    [a, b, c],
    [c, b, a, c, b],
  ]) {
    const labels = await artifactOrigins(db, org.id, rows);
    expect([a, b, c].map(labels.origin)).toEqual([
      `DM with ${owner.name}`,
      `DM with ${viewer.name}`,
      `#${general.name}`,
    ]);
    expect([a, b, c].map(labels.creator)).toEqual([`@${agent.handle}`, viewer.name, owner.name]);
  }
});

test("parallel channel misses partition directories by workspace and UUID, even with repeated ids", async () => {
  const { db, org, owner } = await setup();
  const member = await addMember(db, org.id, "member", "bia");
  const rooms = Array.from({ length: 36 }, (_, i) => ({ id: crypto.randomUUID(), orgId: org.id, name: `room-${i}` }));
  await db.insert(schema.channels).values(rooms);
  const members = rooms.map((c, i) => ({ orgId: org.id, channelId: c.id, userId: i % 2 ? owner.id : member.id }));
  await db.insert(schema.channelMembers).values(members);
  for (const cache of [false, true]) {
    enableCaches(cache);
    for (const n of [2, 31, 32, 36]) {
      const input = rooms
        .slice(0, n)
        .flatMap((c) => [c.id.toUpperCase(), c.id])
        .reverse();
      const { queries, result } = await countQueries(() =>
        Promise.all(
          input.map((id) => Promise.all([getChannelCached(db, org.id, id), getChannelDirectory(db, org.id, id)])),
        ),
      );
      expect(queries).toBe(2);
      for (const [i, [channel, directory]] of result.entries()) {
        const index = n - 1 - Math.floor(i / 2);
        expect(channel?.name).toBe(rooms[index]?.name);
        expect([...directory.users]).toEqual([members[index]?.userId ?? ""]);
        expect(directory.members).toHaveLength(1);
      }
    }
    const wrongOrg = crypto.randomUUID();
    const [valid, missing, empty] = await Promise.all([
      getChannelCached(db, org.id, rooms[0]?.id ?? ""),
      getChannelCached(db, wrongOrg, rooms[0]?.id ?? ""),
      getChannelDirectory(db, wrongOrg, rooms[0]?.id ?? ""),
    ]);
    expect(valid?.name).toBe("room-0");
    expect(missing).toBeNull();
    expect(empty.members).toEqual([]);
  }
});

test("one upload and a batch preserve bytes, hashes and names through memory, disk and store fallback", async () => {
  const { db, org, owner, artifactDeps } = await setup();
  const who = person(owner.id);
  const dir = await mkdtemp(join(tmpdir(), "drive-batch-"));
  try {
    const bytes = Uint8Array.from({ length: 257 }, (_, i) => i);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const path = join(dir, "spool");
    await Bun.write(path, bytes);
    const common = { size: bytes.length, sha256, head: bytes.slice(0, 32) };
    const items = [
      { name: "raw.bin", bytes },
      { name: "cached.bin", spooled: { ...common, bytes } },
      { name: "disk.bin", spooled: { ...common, path } },
    ];
    for (const streams of [true, false]) {
      const store = createMemoryBlobStore();
      if (!streams) delete store.putFile;
      const deps = { ...artifactDeps, blobs: singleStoreResolver(store) };
      for (const files of [...items.map((x) => [x]), items, [...items].reverse()]) {
        const rows = await createFileArtifactsBatch(deps, who, org.id, { files });
        expect(rows).toHaveLength(files.length);
        for (const [i, row] of rows.entries()) {
          const name = files[i]?.name;
          expect(await fileBytesOf(deps, who, org.id, row.id)).toMatchObject({ name, bytes, version: 1 });
          const [v] = await db
            .select()
            .from(schema.artifactVersions)
            .where(eq(schema.artifactVersions.artifactId, row.id));
          expect(v).toMatchObject({ version: 1, sha256, fileName: name, size: bytes.length });
        }
      }
      expect(store.objects.size).toBe(9);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
