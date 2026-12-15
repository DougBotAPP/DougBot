import { afterEach, expect, test } from "bun:test";
import { eq, schema } from "@dougbot/db";
import {
  type AppManifestV1,
  ConflictError,
  checkSlugAvailability,
  createAppInvite,
  createArtifact,
  ForbiddenError,
  getAppSite,
  getLocalApp,
  getLocalAppDocument,
  listAppErrors,
  listAppReleases,
  listApps,
  publishAppRelease,
  recordAppError,
  removeLocalApp,
  requestReset,
  resetWorkspace,
  rollbackAppRelease,
  saveLocalApp,
  setAppSitePaused,
  syncLocalAppFromArtifact,
  unpublishApp,
  updateAppAccess,
  updateArtifact,
  updateLocalApp,
  ValidationError,
} from "../src";
import { addMember, type Fixture, setup } from "./fixtures";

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

test("concurrent saves have one installation and the registered HTML limit counts bytes", async () => {
  f = await setup();
  const orgId = f.org.id,
    userId = f.owner.id;
  const deps = { db: f.db, artifacts: f.artifactDeps };
  const actor = { type: "agent" as const, agentId: f.agent.id, channelId: f.general.id };
  const html = "é".repeat(1_000_000);
  const src = await createArtifact(f.artifactDeps, actor, orgId, {
    title: "Page",
    channelId: f.general.id,
    content: { kind: "html", html },
  });
  const saves = await Promise.all([1, 2].map(() => saveLocalApp(deps, userId, orgId, { artifactId: src.id })));
  expect(saves.filter((s) => s.created)).toHaveLength(1);
  expect(new Set(saves.map((s) => s.app.id)).size).toBe(1);
  await expect(
    syncLocalAppFromArtifact(f.db, undefined, orgId, src.id, 2, { kind: "html", html: `${html}x` }),
  ).rejects.toBeInstanceOf(ValidationError);
  await expect(
    updateArtifact(f.artifactDeps, actor, orgId, src.id, { content: { kind: "html", html: `${html}x` } }),
  ).rejects.toBeInstanceOf(ValidationError);
  expect(
    await syncLocalAppFromArtifact(f.db, undefined, orgId, crypto.randomUUID(), 2, { kind: "html", html: `${html}x` }),
  ).toBe(false);
});
test("immutable releases, additive schema, rollback, access invalidation, audit and permanent reservation", async () => {
  const initial: AppManifestV1 = {
    version: 1,
    collections: [{ name: "notes", preset: "shared", fields: { title: "string" } }],
  };
  const { deps, orgId, userId, appId, release, src, actor } = await install(initial);
  const outsider = await addMember(f.db, orgId, "member");
  const args = [deps, userId, orgId, appId] as const;
  await expect(publishAppRelease(deps, outsider.id, orgId, appId, {})).rejects.toBeInstanceOf(ForbiddenError);
  expect((await getAppSite(...args))?.currentRelease).toEqual(release);
  expect((await listApps(deps, userId, orgId)).find((a) => a.id === appId)?.site?.currentReleaseId).toBe(release.id);
  expect(Array.isArray(await listApps(deps.db, userId, orgId))).toBe(false);
  expect(Number.isFinite(Date.parse(release.scan.scannedAt))).toBe(true);
  expect((await checkSlugAvailability(f.db, "my-app")).available).toBe(false);
  await updateArtifact(f.artifactDeps, actor, orgId, src.id, { content: { kind: "html", html: "<p>New</p>" } });
  expect((await getAppSite(...args))?.currentRelease?.rev).toBe(1);
  const manifest: AppManifestV1 = {
    version: 1,
    collections: [{ name: "notes", preset: "shared", fields: { title: "string", score: "number" } }],
  };
  const second = await publishAppRelease(...args, { manifest, visibility: "workspace" });
  expect(second.n).toBe(2);
  expect((await getAppSite(...args))?.accessEpoch).toBe(2);
  await expect(publishAppRelease(...args, { manifest: initial })).rejects.toBeInstanceOf(ConflictError);
  expect((await rollbackAppRelease(...args, 1)).id).toBe(release.id);
  expect((await getAppSite(...args))?.accessEpoch).toBe(3);
  expect((await updateAppAccess(...args, [{ subjectType: "user", subjectId: outsider.id }]))?.accessEpoch).toBe(4);
  expect((await setAppSitePaused(...args, true))?.pausedAt).toBeTruthy();
  const invitation = await createAppInvite(...args, { email: "Jane@Example.org" });
  expect(invitation.invite.email).toBe("jane@example.org");
  expect(JSON.stringify(await f.db.select().from(schema.localAppInvites))).not.toContain(invitation.token);
  await unpublishApp(...args);
  expect((await getAppSite(...args))?.currentReleaseId).toBeNull();
  const audit = await f.db.select().from(schema.auditLog).where(eq(schema.auditLog.targetId, appId));
  expect(audit.map((r) => r.action)).toEqual(
    expect.arrayContaining(["local_app.published", "local_app.rolled_back", "local_app.unpublished"]),
  );
  await removeLocalApp(...args);
  expect((await checkSlugAvailability(f.db, "my-app", orgId, appId)).available).toBe(false);
  expect((await f.db.select().from(schema.instanceAppSlugs))[0]).toMatchObject({
    orgId: null,
    appId: null,
    status: "retired",
  });
});
test("warnings require acknowledgement, a block cannot be bypassed and a failed release claims no slug", async () => {
  const { deps, orgId, userId, appId, src, actor } = await install({ version: 1 });
  const args = [deps, userId, orgId, appId] as const;
  await updateArtifact(f.artifactDeps, actor, orgId, src.id, {
    content: { kind: "html", html: "<p>user@example.net</p>" },
  });
  await expect(publishAppRelease(...args, { slug: "new-slug" })).rejects.toMatchObject({
    code: "local_app.warnings_required",
  });
  expect((await checkSlugAvailability(f.db, "new-slug")).available).toBe(true);
  await publishAppRelease(...args, { slug: "new-slug", acknowledgeWarnings: true });
  await updateArtifact(f.artifactDeps, actor, orgId, src.id, {
    content: { kind: "html", html: "<script>eval('x')</script>" },
  });
  await expect(publishAppRelease(...args, { acknowledgeWarnings: true })).rejects.toMatchObject({
    code: "local_app.scan_blocked",
  });
  expect(await listAppReleases(...args)).toHaveLength(2);
  await requestReset(f.db, userId, orgId);
  expect(await resetWorkspace({ ...deps, blobs: f.artifactDeps.blobs }, orgId)).toBe(true);
  const claims = await f.db.select().from(schema.instanceAppSlugs);
  expect(claims).toHaveLength(2);
  expect(claims.every((c) => c.status === "retired" && c.retiredAt && c.orgId === null && c.appId === null)).toBe(true);
});
test("pinned and current revisions survive pruning alongside the ten newest releases", async () => {
  const { deps, userId, orgId, appId, src } = await install({ version: 1 });
  const args = [deps, userId, orgId, appId] as const;
  for (let i = 2; i <= 34; i++) {
    await syncLocalAppFromArtifact(f.db, undefined, orgId, src.id, i, { kind: "html", html: `<p>${i}</p>` });
    if (i === 2) await updateLocalApp(...args, { pinnedRev: 2 });
    if (i <= 12) await publishAppRelease(...args, { rev: i });
    if (i === 12) await rollbackAppRelease(...args, 1);
  }
  expect((await getLocalAppDocument(...args)).rev).toBe(2);
  const app = await getLocalApp(...args);
  expect(app.site?.currentRelease?.rev).toBe(1);
  expect(app.versions.map((v) => v.rev)).toEqual(expect.arrayContaining([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 34]));
  expect(app.versions.some((v) => v.rev === 13)).toBe(false);
});
test("error deduplication is scoped to the release, bounded and redacted", async () => {
  const { deps, userId, orgId, appId } = await install({ version: 1 });
  const message = "failed user@example.org token=abcdefghijk";
  for (const releaseN of [1, 1, 2])
    await recordAppError(deps, orgId, appId, { rev: 1, releaseN, message, stack: "Bearer secretpassword" });
  const errors = await listAppErrors(deps, userId, orgId, appId);
  expect(errors).toHaveLength(2);
  expect(errors.find((e) => e.releaseN === 1)?.occurrences).toBe(2);
  expect(JSON.stringify(errors)).not.toMatch(/secretpassword|user@example|abcdefghijk/);
  for (let i = 0; i < 101; i++) await recordAppError(deps, orgId, appId, { rev: 1, message: String(i) });
  expect(await listAppErrors(deps, userId, orgId, appId)).toHaveLength(100);
});

test("deleting an organization permanently retires a claim even if the cascade clears its owner first", async () => {
  f = await setup();
  const [org] = await f.db.insert(schema.organizations).values({ name: "Dissolved" }).returning();
  if (!org) throw new Error();
  await f.db.insert(schema.instanceAppSlugs).values({ orgId: org.id, appId: "app", slug: "no-reuse" });
  await f.db.delete(schema.organizations).where(eq(schema.organizations.id, org.id));
  const [claim] = await f.db.select().from(schema.instanceAppSlugs);
  expect(claim).toMatchObject({ orgId: null, appId: null, status: "retired" });
  expect(claim?.retiredAt).toBeTruthy();
  expect((await checkSlugAvailability(f.db, "no-reuse", f.org.id, "app")).available).toBe(false);
});

test("a release is the page that was reviewed, byte for byte", async () => {
  const { deps, orgId, userId, appId, release } = await install({ version: 1 });
  const args = [deps, userId, orgId, appId] as const;
  await expect(publishAppRelease(...args, { rev: 1, htmlSha256: "0".repeat(64) })).rejects.toMatchObject({
    code: "local_app.hash_mismatch",
  });
  const again = await publishAppRelease(...args, { rev: 1, htmlSha256: release.htmlSha256.toUpperCase() });
  expect(again.n).toBe(2);
  await f.db.update(schema.localAppVersions).set({ html: "<p>Changed under the review</p>" });
  await expect(publishAppRelease(...args, { rev: 1, htmlSha256: release.htmlSha256 })).rejects.toMatchObject({
    code: "local_app.hash_mismatch",
  });
  expect(await listAppReleases(...args)).toHaveLength(2);
});
test("an edit in the Drive reaches an app whose own edits ran ahead, and keeps what it may use", async () => {
  const { deps, orgId, userId, appId, src, actor } = await install({ version: 1, uses: ["state"] });
  const args = [deps, userId, orgId, appId] as const;
  await f.db.update(schema.localAppVersions).set({ sourceVersion: 9 });
  const edit = (html: string, uses?: string[]) =>
    updateArtifact(f.artifactDeps, actor, orgId, src.id, { content: { kind: "html", html, ...(uses && { uses }) } });
  await edit("<p>Two</p>");
  let app = await getLocalApp(...args);
  expect([app.versions.length, app.uses]).toEqual([2, ["state"]]);
  await edit("<p>Two</p>");
  expect((await getLocalApp(...args)).versions).toHaveLength(2);
  expect(
    await syncLocalAppFromArtifact(f.db, undefined, orgId, src.id, 1, { kind: "html", html: "<p>Stale</p>" }),
  ).toBe(false);
  await edit('<!-- dougbot-uses:["state","github:pull_request_read"] --><p>Three</p>');
  expect((await getLocalApp(...args)).uses).toEqual(["state", "github:pull_request_read"]);
  await edit("<p>Four</p>");
  app = await getLocalApp(...args);
  expect([app.versions.length, app.uses]).toEqual([4, []]);
});
test("a manifest that names no uses is no new revision by itself", async () => {
  const { deps, orgId, userId, appId, src } = await install({ version: 1 });
  await f.db.update(schema.localAppVersions).set({ manifest: { version: 1 }, uses: [] });
  expect(await syncLocalAppFromArtifact(f.db, undefined, orgId, src.id, 2, { kind: "html", html: "<p>App</p>" })).toBe(
    false,
  );
  expect((await getLocalApp(deps, userId, orgId, appId)).versions).toHaveLength(1);
});
