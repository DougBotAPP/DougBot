import { afterEach, expect, test } from "bun:test";
import { eq, schema } from "@dougbot/db";
import {
  type AppManifestV1,
  type AppPrincipal,
  aggregateAppRecords,
  appRecordsTopic,
  ConflictError,
  createAppRecord,
  createArtifact,
  deleteAppRecord,
  enableCaches,
  ForbiddenError,
  getAppRecord,
  listAppRecords,
  NotFoundError,
  publishAppRelease,
  saveLocalApp,
  setAppSitePaused,
  setAppSuspended,
  storageUsage,
  unpublishApp,
  updateAppRecord,
  ValidationError,
  writeAppRecordsFromAgent,
} from "../src";

import { type Fixture, setup } from "./fixtures";

let f: Fixture;
afterEach(async () => {
  await f?.close();
});
async function install(manifest: AppManifestV1) {
  f = await setup();
  const deps = { db: f.db, pubsub: f.pubsub, artifacts: f.artifactDeps },
    orgId = f.org.id,
    userId = f.owner.id;
  const actor = { type: "agent" as const, agentId: f.agent.id, channelId: f.general.id };
  const src = await createArtifact(f.artifactDeps, actor, orgId, {
    title: "Page",
    channelId: f.general.id,
    content: { kind: "html", html: "<p>App</p>" },
  });
  const { app } = await saveLocalApp(deps, userId, orgId, { artifactId: src.id, manifest });
  const appId = app.id;
  const release = await publishAppRelease(deps, userId, orgId, appId, {
    slug: "my-app",
    visibility: "public",
    allowAnonInbox: true,
    acknowledgeWarnings: true,
  });
  return { deps, orgId, appId, userId, src, actor, release };
}

const manifest: AppManifestV1 = {
  version: 1,
  collections: (["personal", "shared", "published", "inbox", "team"] as const).map((preset) => ({
    name: preset,
    preset,
    fields: { title: "string", score: "number", meta: "json" },
    approvedWriteFields: ["title"],
  })),
};
const principal: AppPrincipal = {
  kind: "member",
  memberUserId: "bob",
  appUserId: "a",
  email: null,
  name: null,
  role: "user",
  team: true,
};
const other: AppPrincipal = { ...principal, kind: "external", memberUserId: null, appUserId: "b", team: false };
test("ownership also applies to get, aggregate, update and delete. CAS, counters and post-commit signals", async () => {
  const { orgId, appId, deps } = await install(manifest);
  const c = { orgId, appId, principal, env: "live" as const, collection: "personal" };
  const external = { ...c, principal: other };
  const events: unknown[] = [];
  f.pubsub.subscribe(appRecordsTopic(orgId, appId, "live"), (e) => events.push(e));
  const before = await storageUsage(f.db, orgId);
  const row = await createAppRecord(deps, c, { title: "hidden", score: 20 });
  if (!("id" in row)) throw new Error();
  expect(events).toEqual([{ type: "app.records_changed", orgId, appId, env: "live", collection: "personal", rev: 1 }]);
  expect((await listAppRecords(deps, external)).records).toHaveLength(0);
  expect((await aggregateAppRecords(deps, external, { op: "count" })).value).toBe(0);
  await expect(getAppRecord(deps, external, row.id)).rejects.toBeInstanceOf(NotFoundError);
  await expect(updateAppRecord(deps, external, row.id, {}, 1)).rejects.toBeInstanceOf(NotFoundError);
  await expect(deleteAppRecord(deps, external, row.id)).rejects.toBeInstanceOf(NotFoundError);
  expect((await updateAppRecord(deps, c, row.id, { title: "other" }, 1)).version).toBe(2);
  await expect(updateAppRecord(deps, c, row.id, { title: "fail" }, 1)).rejects.toBeInstanceOf(ConflictError);
  expect((await getAppRecord(deps, c, row.id)).data.score).toBe(20);
  const size = Buffer.byteLength(JSON.stringify({ title: "other", score: 20 }));
  expect((await storageUsage(f.db, orgId)).usedBytes).toBe(before.usedBytes + size);
  await deleteAppRecord(deps, c, row.id, 2);
  expect((await storageUsage(f.db, orgId)).usedBytes).toBe(before.usedBytes);
  expect(events).toHaveLength(3);
});
test("shared rows, draft separation, parameterized filters, keysets and grouped numeric aggregates", async () => {
  const { orgId, appId, deps } = await install(manifest);
  const c = { orgId, appId, principal, env: "live" as const, collection: "shared" };
  for (const score of [2, 3, 2, 11]) await createAppRecord(deps, c, { title: score === 11 ? "x" : "y", score });
  const opts = { sort: { field: "score", direction: "asc" as const }, limit: 2 };
  const page = await listAppRecords(deps, { ...c, principal: other }, opts);
  const page2 = await listAppRecords(deps, c, { ...opts, cursor: page.nextCursor });
  expect(page2.nextCursor).toBeNull();
  const rows = [...page.records, ...page2.records];
  expect(rows.map((r) => r.data.score)).toEqual([2, 2, 3, 11]);
  expect(new Set(rows.map((r) => r.id)).size).toBe(4);
  expect((await listAppRecords(deps, { ...c, env: "draft" })).records).toEqual([]);
  expect(
    (
      await listAppRecords(deps, c, {
        filters: [
          { op: "in", field: "score", value: [3, 11] },
          { op: "lt", field: "score", value: 10 },
        ],
      })
    ).records,
  ).toHaveLength(1);
  expect((await aggregateAppRecords(deps, c, { op: "sum", field: "score", groupBy: "title" })).groups).toEqual([
    { key: "x", value: 11 },
    { key: "y", value: 7 },
  ]);
  for (const [op, value] of [
    ["avg", 4.5],
    ["min", 2],
    ["max", 11],
    ["sum", 18],
  ] as const)
    expect((await aggregateAppRecords(deps, c, { op, field: "score" })).value).toBe(value);
  await expect(
    listAppRecords(deps, c, { filters: [{ field: "x' OR 1=1", op: "eq", value: 1 }] }),
  ).rejects.toBeInstanceOf(ValidationError);
  await expect(listAppRecords(deps, c, { cursor: "not-a-cursor" })).rejects.toBeInstanceOf(ValidationError);
  await expect(listAppRecords(deps, { ...c, collection: "team", principal: other })).rejects.toBeInstanceOf(
    ForbiddenError,
  );
  await expect(listAppRecords(deps, { ...c, principal: null })).rejects.toBeInstanceOf(ForbiddenError);
});
test("agent publishing uses DB field grants, refuses PII, credentials, unapproved updates and deletion", async () => {
  const { orgId, appId, deps } = await install(manifest);
  const c = { orgId, appId, env: "live" as const, collection: "published", agentId: f.agent.id };
  for (const data of [
    { score: 4 },
    { title: "abc@example.org" },
    { title: "Pix 4e0fa117-a1ba-41f2-8ea9-17aac1537420" },
    { title: "4111 1111 1111 1111" },
    { title: "Bearer abcdefghij" },
    { meta: { password: "abc" } },
  ]) {
    await expect(writeAppRecordsFromAgent(deps, c, { op: "create", data })).rejects.toBeInstanceOf(ForbiddenError);
  }
  const row = await writeAppRecordsFromAgent(deps, c, { op: "create", data: { title: "Safe" } });
  if (!("id" in row)) throw new Error();
  await expect(
    writeAppRecordsFromAgent(deps, c, { op: "update", id: row.id, ifVersion: 1, data: { score: 1 } }),
  ).rejects.toBeInstanceOf(ForbiddenError);
  await expect(writeAppRecordsFromAgent(deps, c, { op: "delete", id: row.id })).rejects.toBeInstanceOf(ForbiddenError);
  expect((await listAppRecords(deps, { ...c, principal: null })).records).toEqual([row]);
  await f.db
    .update(schema.localAppCollections)
    .set({ approvedWriteFields: [] })
    .where(eq(schema.localAppCollections.name, "published"));
  await expect(writeAppRecordsFromAgent(deps, c, { op: "create", data: { title: "Safe" } })).rejects.toBeInstanceOf(
    ForbiddenError,
  );
});
test("opaque anonymous inbox receipts, nested secret refusal, row and byte caps are transactional", async () => {
  const { orgId, appId, deps } = await install(manifest);
  const c = { orgId, appId, env: "live" as const, collection: "inbox", principal: null };
  expect(await createAppRecord(deps, c, { title: "lead" })).toEqual({ receipt: expect.any(String) });
  await expect(listAppRecords(deps, c)).rejects.toBeInstanceOf(ForbiddenError);
  await expect(createAppRecord(deps, c, { title: "é".repeat(4096) })).rejects.toBeInstanceOf(ValidationError);
  await expect(createAppRecord(deps, { ...c, principal }, { title: "a".repeat(32768) })).rejects.toBeInstanceOf(
    ValidationError,
  );
  await expect(createAppRecord(deps, c, { meta: { password: "abc" } })).rejects.toBeInstanceOf(ForbiddenError);
  const C = schema.localAppCollections;
  await f.db.update(C).set({ recordsCount: 10000 }).where(eq(C.name, "inbox"));
  await expect(createAppRecord(deps, c, {})).rejects.toBeInstanceOf(ConflictError);
  await f.db
    .update(C)
    .set({ recordsCount: 1, bytesUsed: 50 * 1024 * 1024 })
    .where(eq(C.name, "inbox"));
  await expect(createAppRecord(deps, c, {})).rejects.toBeInstanceOf(ConflictError);
  expect((await listAppRecords(deps, { ...c, principal })).records).toHaveLength(1);
});

test("every preset answers each kind of visitor the same way on all six operations, and no other workspace", async () => {
  const { orgId, appId, deps } = await install(manifest);
  const people = { team: principal, guest: other, anonymous: null };
  const ops = ["create", "list", "get", "aggregate", "update", "delete"] as const;
  const rules = {
    personal: { team: ops, guest: ops, anonymous: [] },
    shared: { team: ops, guest: ops, anonymous: [] },
    team: { team: ops, guest: [], anonymous: [] },
    published: { team: ops, guest: ["list", "get", "aggregate"], anonymous: ["list", "get", "aggregate"] },
    inbox: { team: ops, guest: ["create"], anonymous: ["create"] },
  } as Record<string, Record<keyof typeof people, readonly string[]>>;
  for (const [collection, allowed] of Object.entries(rules)) {
    for (const who of ["team", "guest", "anonymous"] as const) {
      const c = { orgId, appId, env: "live" as const, collection, principal: people[who] };
      const seed = await createAppRecord(
        deps,
        { ...c, principal: collection === "personal" && who === "guest" ? other : principal },
        { title: "x" },
      );
      if (!("id" in seed)) throw new Error();
      const calls = {
        create: () => createAppRecord(deps, c, { title: "y" }),
        list: () => listAppRecords(deps, c),
        get: () => getAppRecord(deps, c, seed.id),
        aggregate: () => aggregateAppRecords(deps, c, { op: "count" }),
        update: () => updateAppRecord(deps, c, seed.id, { title: "z" }, 1),
        delete: () => deleteAppRecord(deps, c, seed.id),
      };
      for (const op of ops) {
        const outcome = await calls[op]().then(
          () => "ok",
          (e) => (e instanceof ForbiddenError ? "no" : String(e)),
        );
        expect(`${collection} ${who} ${op} ${outcome}`).toBe(
          `${collection} ${who} ${op} ${allowed[who].includes(op) ? "ok" : "no"}`,
        );
      }
    }
  }
  const foreign = { orgId: crypto.randomUUID(), appId, env: "live" as const, collection: "shared", principal };
  await expect(listAppRecords(deps, foreign)).rejects.toBeInstanceOf(NotFoundError);
  await expect(aggregateAppRecords(deps, foreign, { op: "count" })).rejects.toBeInstanceOf(NotFoundError);
  await expect(createAppRecord(deps, foreign, { title: "x" })).rejects.toBeInstanceOf(NotFoundError);
}, 30_000);
test("what the database cannot hold is refused as a bad request, in records, filters and cursors", async () => {
  const { orgId, appId, deps } = await install(manifest);
  const c = { orgId, appId, env: "live" as const, collection: "shared", principal };
  let deep: unknown = 1;
  for (let i = 0; i < 3000; i++) deep = [deep];
  for (const data of [{ title: "a\0b" }, { title: "\ud800" }, { meta: { "k\0": 1 } }, { meta: deep }])
    await expect(createAppRecord(deps, c, data)).rejects.toBeInstanceOf(ValidationError);
  for (const value of ["\0", "\udc00"])
    await expect(listAppRecords(deps, c, { filters: [{ field: "title", op: "eq", value }] })).rejects.toBeInstanceOf(
      ValidationError,
    );
  await createAppRecord(deps, c, { title: "one 😀" });
  await createAppRecord(deps, c, { title: "two" });
  const sort = { field: "title", direction: "asc" as const };
  const { nextCursor } = await listAppRecords(deps, c, { sort, limit: 1 });
  const mark = JSON.parse(Buffer.from(nextCursor ?? "", "base64url").toString());
  for (const patch of [
    { at: "1" },
    { at: "Dec 1, 2026" },
    { at: "2026-02-31 00:00:00+00" },
    { at: "2026-02-01 00:00:00+99" },
    { value: "\0" },
    { value: 4 },
    { asc: false },
  ])
    await expect(
      listAppRecords(deps, c, {
        sort,
        cursor: Buffer.from(JSON.stringify({ ...mark, ...patch })).toString("base64url"),
      }),
    ).rejects.toBeInstanceOf(ValidationError);
  expect((await listAppRecords(deps, c, { sort, cursor: nextCursor })).records).toHaveLength(1);
});
test("a numeric code under a secret's name is refused, and ordinary words and scores are kept", async () => {
  const { orgId, appId, deps } = await install(manifest);
  const c = { orgId, appId, env: "live" as const, collection: "inbox", principal: null };
  for (const meta of [{ cvv: 123 }, { a: [{ password: 12345 }] }, { senha: { pin: 9911 } }])
    await expect(createAppRecord(deps, c, { meta })).rejects.toMatchObject({ code: "secret_refused" });
  for (const data of [
    { title: "The Basic equipment. I want the Basic subscription" },
    { meta: { cartao_amarelo: 300, passwordTries: 2 } },
  ])
    expect(await createAppRecord(deps, c, data)).toEqual({ receipt: expect.any(String) });
  await expect(createAppRecord(deps, c, { title: "Basic dXNlcjpwYXNz" })).rejects.toMatchObject({
    code: "secret_refused",
  });
});

test("live read authorization caches parsed collection specs and invalidates on pause, suspend and unpublish", async () => {
  const { orgId, appId, userId, deps } = await install(manifest);
  const c = { orgId, appId, env: "live" as const, collection: "shared", principal };
  await createAppRecord(deps, c, { title: "one", score: 1 });

  enableCaches(true);
  try {
    // First read warms live release snapshot cache.
    expect((await listAppRecords(deps, c)).records).toHaveLength(1);

    // Subsequent live reads run only 1 SQL (records query), never re-reading local_app_releases.
    const raw = (f.db as unknown as { $client: { query: (...a: unknown[]) => Promise<unknown> } }).$client;
    const origQuery = raw.query.bind(raw);
    const sqls: string[] = [];
    raw.query = async (...args: unknown[]) => {
      sqls.push(String(args[0] ?? ""));
      return origQuery(...args);
    };
    try {
      expect((await listAppRecords(deps, c)).records).toHaveLength(1);
      expect(sqls).toHaveLength(1);
      expect(sqls.some((q) => q.includes("local_app_releases"))).toBe(false);
    } finally {
      raw.query = origQuery;
    }

    // Pausing invalidates cached snapshot immediately.
    await setAppSitePaused(deps, userId, orgId, appId, true);
    await expect(listAppRecords(deps, c)).rejects.toBeInstanceOf(ForbiddenError);
    await setAppSitePaused(deps, userId, orgId, appId, false);
    expect((await listAppRecords(deps, c)).records).toHaveLength(1);

    // Suspending invalidates cached snapshot immediately.
    await setAppSuspended(f.db, orgId, appId, true);
    await expect(listAppRecords(deps, c)).rejects.toBeInstanceOf(ForbiddenError);
    await setAppSuspended(f.db, orgId, appId, false);
    expect((await listAppRecords(deps, c)).records).toHaveLength(1);

    // Unpublishing invalidates cached snapshot immediately.
    await unpublishApp(deps, userId, orgId, appId);
    await expect(listAppRecords(deps, c)).rejects.toBeInstanceOf(ForbiddenError);
  } finally {
    enableCaches(false);
  }
});
