import { afterEach, expect, test } from "bun:test";
import { StorageError } from "@dougbot/adapters";
import { countQueries, type Database, eq, schema } from "@dougbot/db";
import {
  addFileVersion,
  createArtifact,
  createChannel,
  createFileArtifactsBatch,
  deleteArtifact,
  getArtifact,
  messageCards,
  NotFoundError,
  updateArtifact,
  ValidationError,
} from "../src";
import { caches, clearCaches, enableCaches } from "../src/cache";
import { attachmentRefsFor } from "../src/messages";
import { createBlobStoreResolver } from "../src/storage";
import { addMember, type Fixture, setup } from "./fixtures";

let f: Fixture;
afterEach(async () => {
  enableCaches(false);
  await f?.close();
});

const actor = () => ({ type: "person" as const, userId: f.owner.id });
const deps = (db = f.db) => ({ db, blobs: createBlobStoreResolver({ ...f.storage, db }) });
const read = (id: string, version?: number, db = f.db) => getArtifact(deps(db), actor(), f.org.id, id, version);
const refs = (ids: string[], db = f.db) => attachmentRefsFor(db, f.owner.id, f.org.id, f.general.id, ids);
const content = (s: string) => ({ kind: "table" as const, columns: ["cell"], rows: [[s]] });
const table = () => createArtifact(deps(), actor(), f.org.id, { title: "Test", content: content("original") });

async function abort(work: (db: Database) => Promise<void>) {
  const stop = new Error("cancel outer transaction");
  try {
    await f.db.transaction(async (tx) => {
      await work(tx);
      throw stop;
    });
  } catch (error) {
    if (error !== stop) throw error;
  }
}

for (const count of [1, 3]) {
  test(`9ccf130f2b: rolling back an upload of ${count} leaves no readable or attachable files`, async () => {
    f = await setup();
    enableCaches();
    const ids: string[] = [];
    await abort(async (db) => {
      const files = Array.from({ length: count }, (_, i) => ({
        name: `test-${i}.txt`,
        bytes: new TextEncoder().encode(String(i)),
        contentType: "text/plain",
      }));
      for (const a of await createFileArtifactsBatch(deps(db), actor(), f.org.id, { channelId: f.general.id, files }))
        ids.push(a.id);
      expect((await refs(ids, db)).map((r) => r.id)).toEqual(ids);
      for (const id of ids) expect((await read(id, 1, db)).id).toBe(id);
    });
    expect(ids).toHaveLength(count);
    await expect(refs(ids)).rejects.toBeInstanceOf(ValidationError);
    for (const id of ids) {
      await expect(read(id)).rejects.toBeInstanceOf(NotFoundError);
      expect(caches.artifactVersions.get(`${f.org.id}:${id}:1`)).toBeUndefined();
    }
  });
}

test("9696ccefc9: a retried version has its own bytes even after reading the abandoned write", async () => {
  f = await setup();
  enableCaches();
  const { id } = await table();
  for (const baseVersion of [1, 2, 3]) {
    const next = baseVersion + 1;
    const save = (db: Database, text: string) =>
      updateArtifact(deps(db), actor(), f.org.id, id, { baseVersion, content: content(text) });
    await abort(async (db) => {
      await save(db, "abandoned");
      expect((await read(id, next, db)).content).toEqual(content("abandoned"));
    });
    await expect(read(id, next)).rejects.toBeInstanceOf(NotFoundError);
    await save(f.db, String(next));
    expect((await read(id)).content).toEqual(content(String(next)));
    expect((await read(id, 1)).content).toEqual(content("original"));
  }
});

test("a transaction checks its own deletion even after a warm read and an attachment lookup", async () => {
  f = await setup();
  enableCaches();
  const { id } = await table();
  await read(id);
  expect((await countQueries(() => refs([id]))).queries).toBe(0);
  await abort(async (db) => {
    await db.update(schema.artifacts).set({ deletedAt: new Date() }).where(eq(schema.artifacts.id, id));
    await expect(refs([id], db)).rejects.toBeInstanceOf(ValidationError);
    await expect(read(id, undefined, db)).rejects.toBeInstanceOf(NotFoundError);
  });
  expect((await read(id)).id).toBe(id);
});

test("attachment order, deduplication and trash visibility are independent of UUID case and cache warmth", async () => {
  f = await setup();
  for (const warm of [false, true]) {
    enableCaches(warm);
    const ids = [(await table()).id, (await table()).id];
    for (const invalid of ["", "broken", "0".repeat(36), crypto.randomUUID()]) {
      await expect(refs([...ids, invalid])).rejects.toBeInstanceOf(ValidationError);
    }
    for (const order of [ids, ids.slice().reverse()]) {
      const aliases = order.map((id) => id.toUpperCase());
      for (const input of [order, aliases, [...aliases, ...order], [...order, ...aliases]]) {
        const { queries, result } = await countQueries(() => refs(input));
        expect(result.map((r) => r.id)).toEqual(order);
        expect(queries).toBe(warm ? 0 : 1);
      }
    }
    for (const id of ids) {
      const upper = id.toUpperCase();
      expect((await read(upper)).id).toBe(id);
      await deleteArtifact(deps(), f.owner.id, f.org.id, id);
      for (const key of [upper, id]) {
        await expect(read(key)).rejects.toBeInstanceOf(NotFoundError);
        await expect(refs([key])).rejects.toBeInstanceOf(ValidationError);
      }
    }
  }
});

const upload = (name: string) => ({
  name: `${name}.txt`,
  contentType: "text/plain",
  bytes: new TextEncoder().encode(name),
});

test("bfc22fe4f3: malformed versions cannot abort a page or fall back to another version", async () => {
  f = await setup();
  const files = await createFileArtifactsBatch(deps(), actor(), f.org.id, { files: [upload("a"), upload("b")] });
  for (const { id } of files) await addFileVersion(deps(), actor(), f.org.id, id, upload(`next-${id}`));
  const invalid = [NaN, Infinity, -1, 0, 0.1, 3, 2 ** 31, Number.MAX_SAFE_INTEGER];
  for (const warm of [false, true]) {
    enableCaches(warm);
    const valid = files.flatMap(({ id }) => [1, 2].map((version) => ({ id, version })));
    const expected = await Promise.all(valid.map(({ id, version }) => read(id, version)));
    clearCaches();
    for (const reverse of [false, true]) {
      const bad = files.flatMap(({ id }) => invalid.map((version) => ({ id, version })));
      const artifacts = [...bad, ...valid.map(({ id, version }) => ({ id: id.toUpperCase(), version })), ...valid];
      const page = await messageCards(deps(), f.owner.id, f.org.id, [
        { meta: { artifacts: reverse ? artifacts.reverse() : artifacts } },
      ]);
      expect(page.artifacts).toEqual(reverse ? expected.slice().reverse() : expected);
    }
    for (const file of files)
      for (const v of invalid) await expect(read(file.id, v)).rejects.toBeInstanceOf(NotFoundError);
  }
});

test("9edbb9232f: a failed file read leaves every other visible card in message order", async () => {
  f = await setup();
  const member = await addMember(f.db, f.org.id, "member");
  const room = await createChannel(f.db, f.owner.id, f.org.id, { name: "private-files", visibility: "private" });
  const files = await createFileArtifactsBatch(deps(), actor(), f.org.id, {
    files: Array.from({ length: 10 }, (_, i) => upload(String(i))),
    channelId: room.id,
  });
  const page = files.map(({ id }) => ({ meta: { artifacts: [{ id, version: 1 }] } }));
  const blobs = f.artifactDeps.blobs;
  enableCaches();
  const cards = () => messageCards(deps(), f.owner.id, f.org.id, page);
  clearCaches();
  const cold = await countQueries(cards);
  const warm = await countQueries(cards);
  expect(cold.queries).toBeLessThanOrEqual(6);
  expect(warm.queries).toBe(0);
  expect(warm.result.artifacts).toEqual(cold.result.artifacts);
  const newest = files
    .slice()
    .reverse()
    .map((a) => a.id);
  expect(warm.result.artifacts.map((a) => a.id)).toEqual(newest);
  for (const id of newest) {
    const faulty = {
      db: f.db,
      blobs: {
        ...blobs,
        async forConfig(org: string, config: string | null) {
          const store = await blobs.forConfig(org, config);
          return {
            ...store,
            get: (key: string) =>
              key.includes(id) ? Promise.reject(new StorageError("network", "down")) : store.get(key),
          };
        },
      },
    };
    const result = await messageCards(faulty, f.owner.id, f.org.id, page);
    expect(result.artifacts.map((a) => a.id)).toEqual(newest.filter((other) => other !== id));
  }
  for (const shared of [true, false]) {
    if (!shared) clearCaches();
    const [inside, outside] = await Promise.all([cards(), messageCards(deps(), member.id, f.org.id, page)]);
    expect(outside.artifacts).toEqual([]);
    expect(inside.artifacts.map((a) => a.id)).toEqual(newest);
  }
});
