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
  ForbiddenError,
  getAppRecord,
  listAppRecords,
  NotFoundError,
  publishAppRelease,
  saveLocalApp,
  storageUsage,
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
