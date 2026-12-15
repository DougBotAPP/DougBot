import { afterEach, expect, test } from "bun:test";
import { eq, schema } from "@dougbot/db";
import {
  type AppManifestV1,
  createAppBinding,
  createAppRecord,
  createArtifact,
  createRoutine,
  ForbiddenError,
  processAppEventJob,
  publishAppRelease,
  saveLocalApp,
  triggerAppAgent,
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
  collections: [{ name: "leads", preset: "inbox", fields: { name: "string" } }],
  actions: [{ name: "check" }],
};
async function prepare() {
  const { deps, userId, orgId, appId } = await install(manifest);
  for (const triggerKind of ["record_created", "agent_trigger"] as const) {
    const r = await createRoutine(deps, userId, orgId, {
      agentId: f.agent.id,
      prompt: "Check recent records",
      target: { type: "channel", channelId: f.general.id },
      trigger: { type: "event", event: triggerKind === "record_created" ? "app.record_created" : "app.agent_trigger" },
    });
    await createAppBinding(deps, userId, orgId, appId, {
      triggerKind,
      routineId: r.id,
      collection: "leads",
      actionName: "check",
    });
  }
  return { deps, userId, orgId, appId };
}
const jobs = () => f.db.select().from(schema.outbox).where(eq(schema.outbox.kind, "local_app.event"));
test("100 anonymous leads persist independently, signals are durable and only one routine wakes per app", async () => {
  const { deps, orgId, appId } = await prepare();
  const c = { orgId, appId, principal: null, collection: "leads", env: "live" as const };
  for (let i = 0; i < 100; i++) await createAppRecord(deps, c, { name: `private lead ${i}` });
  const rows = await jobs();
  expect(rows).toHaveLength(100);
  expect(JSON.stringify(rows)).not.toContain("private lead");
  expect(await f.db.select().from(schema.localAppRecords)).toHaveLength(100);
  const handler = f.handlers["local_app.event"];
  if (!handler) throw new Error("Missing app job handler");
  for (const job of rows) await handler(job, { finalAttempt: false });
  expect(await f.db.select().from(schema.routineRuns)).toHaveLength(1);
  const first = rows[0];
  if (!first) throw new Error();
  await f.db.update(schema.localAppSites).set({ wakeups: [] });
  expect(await processAppEventJob(deps, orgId, first.payload)).toBe(false);
  expect(await f.db.select().from(schema.routineRuns)).toHaveLength(1);
}, 30000);
test("named action deduplication and rolling daily limit", async () => {
  const { deps, orgId, appId } = await prepare();
  await expect(triggerAppAgent(deps, orgId, appId, "unknown")).rejects.toBeInstanceOf(ForbiddenError);
  const request = crypto.randomUUID();
  expect(await triggerAppAgent(deps, orgId, appId, "check", request)).toEqual({ queued: true });
  expect(await triggerAppAgent(deps, orgId, appId, "check", request)).toEqual({ queued: false });
  const [job] = await jobs();
  if (!job) throw new Error();
  const wakeups = Array.from({ length: 24 }, (_, i) => Date.now() - (i + 1) * 360000);
  await f.db.update(schema.localAppSites).set({ wakeups });
  expect(await processAppEventJob(deps, orgId, job.payload)).toBe(false);
  await f.db.update(schema.localAppSites).set({ wakeups: wakeups.slice(1) });
  expect(await processAppEventJob(deps, orgId, job.payload)).toBe(true);
  expect(await f.db.select().from(schema.routineRuns)).toHaveLength(1);
});
