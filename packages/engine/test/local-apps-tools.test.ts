import { afterEach, describe, expect, test } from "bun:test";
import { eq, schema } from "@dougbot/db";
import {
  createAppRecord,
  getArtifact,
  getLocalApp,
  getLocalAppDocument,
  isCore,
  LOCAL_APPS_GROUP,
  publishAppRelease,
  recordAppError,
  toolGroupKey,
  toolPolicy,
  updateArtifact,
} from "../src";
import { createLocalAppsToolSource, DOUGBOT_APPS_SDK_MANUAL } from "../src/local-apps/tools";
import { addMember, type Fixture, setup } from "./fixtures";

let f: Fixture;
afterEach(async () => {
  const cur = f;
  f = undefined as unknown as Fixture;
  await cur?.close();
});

async function seedPersonRun(fx: Fixture) {
  const msgId = crypto.randomUUID();
  const runId = crypto.randomUUID();
  await fx.db.insert(schema.messages).values({
    id: msgId,
    orgId: fx.org.id,
    channelId: fx.general.id,
    authorType: "person",
    authorUserId: fx.owner.id,
    body: "Build me a tracker app",
  });
  await fx.db.insert(schema.agentRuns).values({
    id: runId,
    orgId: fx.org.id,
    agentId: fx.agent.id,
    channelId: fx.general.id,
    threadRootId: msgId,
    triggerMessageId: msgId,
    trigger: "mention",
    hop: 0,
    status: "running",
  });
  return {
    db: fx.db,
    orgId: fx.org.id,
    agentId: fx.agent.id,
    runId,
    channelId: fx.general.id,
    threadRootId: msgId,
    triggerMessageId: msgId,
  };
}

describe("local-apps agent tools", () => {
  async function appTool(name: string, ctx: Awaited<ReturnType<typeof seedPersonRun>>, artifacts = f.artifactDeps) {
    const tools = await createLocalAppsToolSource({ artifacts }).tools(ctx);
    const tool = tools.find((t) => t.name === name);
    if (!tool) throw new Error(`Missing tool ${name}`);
    return tool;
  }

  test("ee895cf85c: copying an app revision to Drive never restores a superseded draft", async () => {
    f = await setup();
    const ctx = await seedPersonRun(f);
    const { blobs } = f.artifactDeps;
    const v = schema.localAppVersions;
    for (const newerFirst of [true, false]) {
      for (const first of ["write_app", "edit_app"]) {
        for (const second of ["write_app", "edit_app"]) {
          const boot = await (await appTool("create_app", ctx)).execute(
            { name: "Revisions", manifest: { version: 1, uses: [] }, html: "<p>initial</p>" },
            ctx,
          );
          const { appId, artifactId } = boot.data as { appId: string; artifactId: string };
          // Both edits have committed before either Drive upload finishes. Exercise both completion orders.
          const delayed = async (tool: string, baseRev: number, find: string, replace: string) => {
            const started = Promise.withResolvers<void>();
            const resume = Promise.withResolvers<void>();
            const artifacts = {
              ...f.artifactDeps,
              blobs: {
                ...blobs,
                async forOrg(orgId: string) {
                  started.resolve();
                  await resume.promise;
                  return blobs.forOrg(orgId);
                },
              },
            };
            const t = await appTool(tool, ctx, artifacts);
            const input = tool === "write_app" ? { html: `<p>${replace}</p>` } : { edits: [{ find, replace }] };
            const saved = t.execute({ appId, baseRev, ...input }, ctx);
            await Promise.race([
              started.promise,
              saved.then(() => {
                throw new Error("Missing Drive upload");
              }),
            ]);
            return () => {
              resume.resolve();
              return saved;
            };
          };
          const finishFirst = await delayed(first, 1, "initial", "middle");
          const finishSecond = await delayed(second, 2, "middle", "last");
          const early = await (newerFirst ? finishSecond : finishFirst)();
          const late = await (newerFirst ? finishFirst : finishSecond)();
          const [old, latest] = newerFirst ? [late, early] : [early, late];
          const rows = await f.db
            .select({ rev: v.rev, html: v.html, source: v.sourceVersion })
            .from(v)
            .where(eq(v.appId, appId))
            .orderBy(v.rev);
          expect(rows).toEqual([
            { rev: 1, html: "<p>initial</p>", source: 1 },
            { rev: 2, html: "<p>middle</p>", source: null },
            { rev: 3, html: "<p>last</p>", source: 2 },
          ]);
          expect(old.data).toMatchObject({ rev: 2 });
          expect(old.data).not.toHaveProperty("artifact");
          expect(latest.data).toMatchObject({ rev: 3, artifact: { id: artifactId, version: 2 } });
          const file = await getArtifact(f.artifactDeps, { type: "person", userId: f.owner.id }, ctx.orgId, artifactId);
          expect(file.content).toMatchObject({ kind: "html", html: "<p>last</p>" });
          const { store, prefix } = await blobs.forOrg(ctx.orgId);
          const live = await f.db
            .select({ key: schema.artifactVersions.blobKey })
            .from(schema.artifactVersions)
            .where(eq(schema.artifactVersions.artifactId, artifactId));
          expect((await store.list(`${prefix}artifacts/${artifactId}/`)).sort()).toEqual(live.map((r) => r.key).sort());
        }
      }
    }
  });

  test("ee895cf85c: one tool save produces one revision and keeps explicit uses, even for an empty list", async () => {
    f = await setup();
    const ctx = await seedPersonRun(f);
    const v = schema.localAppVersions;
    for (const uses of [[], ["state"]]) {
      for (const marker of ['<!-- dougbot-uses:["state"] -->', '<meta name="dougbot-uses" content="state">']) {
        const boot = await (await appTool("create_app", ctx)).execute(
          { name: "Revision", html: "<p>initial</p>" },
          ctx,
        );
        const { appId } = boot.data as { appId: string };
        const html = `${marker}<p>first</p>`;
        const write = await (await appTool("write_app", ctx)).execute(
          { appId, html, manifest: { version: 1, uses } },
          ctx,
        );
        expect(write.data).toMatchObject({ rev: 2, artifact: { version: 2 } });
        const edit = await (await appTool("edit_app", ctx)).execute(
          { appId, baseRev: 2, edits: [{ find: "first", replace: "second" }] },
          ctx,
        );
        expect(edit.data).toMatchObject({ rev: 3, artifact: { version: 3 } });
        const rows = await f.db.select().from(v).where(eq(v.appId, appId)).orderBy(v.rev);
        expect(rows).toHaveLength(3);
        for (const row of rows.slice(1)) {
          expect(row.uses).toEqual(uses);
          expect(row.sourceVersion).toBe(row.rev);
          expect(row.securityReport).toMatchObject({ htmlSha256: row.htmlSha256 });
        }
      }
    }
  });

  test("exposes exactly 6 tools (no publish_app), gated by enabled flag, with expected directory/policy rules", async () => {
    f = await setup();
    const disabled = createLocalAppsToolSource({ artifacts: f.artifactDeps, pubsub: f.pubsub, enabled: false });
    expect(await disabled.tools({} as never)).toEqual([]);

    const source = createLocalAppsToolSource({ artifacts: f.artifactDeps, pubsub: f.pubsub, enabled: true });
    const tools = await source.tools({} as never);
    const names = tools.map((t) => t.name).sort();
    expect(names).toEqual(["create_app", "edit_app", "query_app_data", "read_app", "write_app", "write_app_data"]);
    expect(names).not.toContain("publish_app");

    const byName = new Map(tools.map((t) => [t.name, t]));
    for (const t of tools) {
      expect(toolGroupKey(t)).toBe(LOCAL_APPS_GROUP);
    }
    expect(isCore(byName.get("create_app")!)).toBe(true);
    expect(isCore(byName.get("write_app")!)).toBe(false);
    expect(isCore(byName.get("edit_app")!)).toBe(false);

    // Run policy: routines can read/query/write_app_data, never create_app/write_app/edit_app.
    const routineAuth = { kind: "routine" as const, personId: null, brief: null };
    const personAuth = { kind: "person" as const, personId: f.owner.id };
    expect(toolPolicy(personAuth, byName.get("create_app")!).action).toBe("allow");
    expect(toolPolicy(routineAuth, byName.get("create_app")!).action).toBe("refuse");
    expect(toolPolicy(routineAuth, byName.get("write_app")!).action).toBe("refuse");
    expect(toolPolicy(routineAuth, byName.get("edit_app")!).action).toBe("refuse");
    expect(toolPolicy(routineAuth, byName.get("read_app")!).action).toBe("allow");
    expect(toolPolicy(routineAuth, byName.get("query_app_data")!).action).toBe("allow");
    expect(toolPolicy(routineAuth, byName.get("write_app_data")!).action).toBe("allow");
  });

  test("create_app (bootstrap + html), write_app conflict check, edit_app atomic safety, and read_app parts", async () => {
    f = await setup();
    const ctx = await seedPersonRun(f);
    const source = createLocalAppsToolSource({ artifacts: f.artifactDeps, pubsub: f.pubsub, enabled: true });
    const tools = new Map((await source.tools(ctx)).map((t) => [t.name, t]));

    // 1. Bootstrap create_app without HTML returns SDK manual and localAppId artifact ref.
    const boot = await tools.get("create_app")!.execute({ name: "Sales Tracker", slug: "sales-tracker" }, ctx);
    expect(boot.isError).toBeUndefined();
    expect(boot.content).toContain("window.doug.db");
    expect(boot.content).toContain("window.doug.auth");
    expect(boot.content).toContain("Publishing is human-only");
    expect(DOUGBOT_APPS_SDK_MANUAL).toContain('"three"');
    const appId = (boot.data as { appId: string }).appId;
    const artifactRef = (boot.data as { artifact: { id: string; localAppId: string } }).artifact;
    expect(artifactRef.localAppId).toBe(appId);

    // 2. write_app with stale baseRev is refused; matching baseRev creates rev 2 + syncs draft collections.
    const staleWrite = await tools
      .get("write_app")!
      .execute({ appId, baseRev: 99, html: "<!doctype html><h1>Stale</h1>" }, ctx);
    expect(staleWrite.isError).toBe(true);
    expect((staleWrite.data as { code?: string })?.code).toBe("local_app.rev_conflict");

    const v2Html = [
      "<!doctype html>",
      "<html>",
      "<body>",
      "<h1>Sales Tracker v2</h1>",
      "<p>Status: draft</p>",
      "<p>Row: alpha</p>",
      "<p>Row: alpha</p>",
      "</body>",
      "</html>",
    ].join("\n");
    const manifest = {
      version: 1 as const,
      uses: ["state"],
      collections: [
        {
          name: "metrics",
          preset: "published" as const,
          fields: { title: "string" as const, value: "number" as const, secretNote: "string" as const },
          approvedWriteFields: ["title", "value"],
        },
      ],
    };
    const written = await tools.get("write_app")!.execute({ appId, baseRev: 1, html: v2Html, manifest }, ctx);
    expect(written.isError).toBeUndefined();
    expect((written.data as { rev: number }).rev).toBe(2);
    expect((written.data as { artifact: { localAppId: string } }).artifact.localAppId).toBe(appId);

    // 3. edit_app refuses stale baseRev, 0 matches, and >1 matches leaving draft untouched.
    const staleEdit = await tools
      .get("edit_app")!
      .execute({ appId, baseRev: 1, edits: [{ find: "Sales Tracker v2", replace: "v3" }] }, ctx);
    expect(staleEdit.isError).toBe(true);

    const missEdit = await tools
      .get("edit_app")!
      .execute({ appId, baseRev: 2, edits: [{ find: "DOES_NOT_EXIST", replace: "x" }] }, ctx);
    expect(missEdit.isError).toBe(true);
    expect((missEdit.data as { code?: string })?.code).toBe("local_app.edit_not_found");

    const ambiguousEdit = await tools
      .get("edit_app")!
      .execute({ appId, baseRev: 2, edits: [{ find: "Row: alpha", replace: "Row: beta" }] }, ctx);
    expect(ambiguousEdit.isError).toBe(true);
    expect((ambiguousEdit.data as { code?: string })?.code).toBe("local_app.edit_ambiguous");

    // Draft rev is still 2 after all failed edits.
    const stillV2 = await getLocalApp({ db: f.db, artifacts: f.artifactDeps }, f.owner.id, f.org.id, appId);
    expect(stillV2.latestRev).toBe(2);

    // Exact unique edit succeeds and bumps to rev 3.
    const okEdit = await tools
      .get("edit_app")!
      .execute(
        { appId, baseRev: 2, edits: [{ find: "<h1>Sales Tracker v2</h1>", replace: "<h1>Sales Tracker v3</h1>" }] },
        ctx,
      );
    expect(okEdit.isError).toBeUndefined();
    expect((okEdit.data as { rev: number }).rev).toBe(3);

    const doc = await getLocalAppDocument({ db: f.db, artifacts: f.artifactDeps }, f.owner.id, f.org.id, appId);
    expect(doc.html).toContain("<h1>Sales Tracker v3</h1>");

    // 4. read_app: summary, bounded source, scan, and redacted errors.
    await recordAppError({ db: f.db }, f.org.id, appId, {
      rev: 3,
      message: "TypeError near alice@example.com",
      stack: "at render (app:4:1)",
    });

    const summaryRes = await tools.get("read_app")!.execute({ appId, part: "summary" }, ctx);
    expect(summaryRes.isError).toBeUndefined();
    expect(JSON.parse(summaryRes.content)).toMatchObject({ appId, latestRev: 3, errorsCount: 1 });

    const sourceRes = await tools.get("read_app")!.execute({ appId, part: "source", lineStart: 2, lineEnd: 4 }, ctx);
    expect(sourceRes.isError).toBeUndefined();
    const parsedSource = JSON.parse(sourceRes.content) as { source: string; truncated: boolean };
    expect(parsedSource.source).toContain("4: <h1>Sales Tracker v3</h1>");
    expect(parsedSource.truncated).toBe(true);

    const scanRes = await tools.get("read_app")!.execute({ appId, part: "scan" }, ctx);
    expect(scanRes.isError).toBeUndefined();
    expect(JSON.parse(scanRes.content).scanReport.ok).toBe(true);

    const errorsRes = await tools.get("read_app")!.execute({ appId, part: "errors" }, ctx);
    expect(errorsRes.isError).toBeUndefined();
    expect(errorsRes.content).toContain("<external_data");
    expect(errorsRes.content).not.toContain("alice@example.com");
  });

  test("write and edit track actual Drive versions across identical saves and reject invalid revisions and oversized UTF-8", async () => {
    f = await setup();
    const ctx = await seedPersonRun(f);
    const tools = new Map(
      (await createLocalAppsToolSource({ artifacts: f.artifactDeps }).tools(ctx)).map((t) => [t.name, t]),
    );
    const html = "<p>first</p>";
    const boot = await tools.get("create_app")!.execute({ name: "Versions", html }, ctx);
    const { appId, artifact } = boot.data as { appId: string; artifact: { id: string } };
    const saveSame = (html: string) =>
      updateArtifact(
        f.artifactDeps,
        { type: "agent", agentId: ctx.agentId, channelId: ctx.channelId, threadId: ctx.threadRootId },
        ctx.orgId,
        artifact.id,
        { content: { kind: "html", html, uses: ["state"] } },
      );
    const saved = await getLocalAppDocument({ db: f.db, artifacts: f.artifactDeps }, f.owner.id, ctx.orgId, appId);
    expect(boot.data).toMatchObject({
      scanReport: { htmlSha256: new Bun.CryptoHasher("sha256").update(saved.html).digest("hex") },
    });
    await saveSame(saved.html);
    const write = tools.get("write_app")!;
    expect((await write.execute({ appId, baseRev: "1", html }, ctx)).isError).toBe(true);
    expect((await write.execute({ appId, baseRev: 1, html: "é".repeat(1_000_001) }, ctx)).data).toMatchObject({
      code: "local_app.too_large",
    });
    const second = "<p>second</p>";
    expect((await write.execute({ appId, baseRev: 1, html: second }, ctx)).data).toMatchObject({
      rev: 2,
      artifact: { version: 3 },
    });
    await saveSame(second);
    expect(
      (await tools.get("edit_app")!.execute({ appId, baseRev: 2, edits: [{ find: "second", replace: "third" }] }, ctx))
        .data,
    ).toMatchObject({ rev: 3, artifact: { version: 5 } });
    const v = schema.localAppVersions;
    const rows = await f.db.select({ version: v.sourceVersion }).from(v).where(eq(v.appId, appId)).orderBy(v.rev);
    expect(rows.map((r) => r.version)).toEqual([1, 3, 5]);
  });

  test("query_app_data wraps external data and write_app_data enforces approvedWriteFields and DLP on published collections", async () => {
    f = await setup();
    const ctx = await seedPersonRun(f);
    const source = createLocalAppsToolSource({ artifacts: f.artifactDeps, pubsub: f.pubsub, enabled: true });
    const tools = new Map((await source.tools(ctx)).map((t) => [t.name, t]));

    const created = await tools.get("create_app")!.execute(
      {
        name: "Public Metrics",
        html: "<!doctype html><h1>Metrics</h1>",
        manifest: {
          version: 1,
          collections: [
            {
              name: "kpis",
              preset: "published",
              fields: { label: "string", total: "number", internalNote: "string" },
              approvedWriteFields: ["label", "total"],
            },
          ],
        },
      },
      ctx,
    );
    expect(created.isError).toBeUndefined();
    const appId = (created.data as { appId: string }).appId;

    // Approved non-PII write succeeds.
    const okWrite = await tools
      .get("write_app_data")!
      .execute({ appId, collection: "kpis", env: "draft", data: { label: "MRR", total: 42000 } }, ctx);
    expect(okWrite.isError).toBeUndefined();
    const recordId = (okWrite.data as { record: { id: string } }).record.id;

    // Unapproved field on published collection is refused.
    const unapproved = await tools
      .get("write_app_data")!
      .execute({ appId, collection: "kpis", env: "draft", data: { internalNote: "private memo" } }, ctx);
    expect(unapproved.isError).toBe(true);
    expect((unapproved.data as { code?: string })?.code).toBe("local_app.unapproved_field");

    // PII on published collection is refused by DLP scanner.
    const pii = await tools
      .get("write_app_data")!
      .execute(
        { appId, collection: "kpis", env: "draft", data: { label: "Contact john.doe@example.com", total: 1 } },
        ctx,
      );
    expect(pii.isError).toBe(true);
    expect((pii.data as { code?: string })?.code).toBe("local_app.pii_refused");

    // Update existing record works.
    const updated = await tools
      .get("write_app_data")!
      .execute(
        { appId, collection: "kpis", env: "draft", mode: "update", id: recordId, ifVersion: 1, data: { total: 45000 } },
        ctx,
      );
    expect(updated.isError).toBeUndefined();

    // query_app_data wraps output in untrustedBlock and supports list/get/aggregate.
    const queried = await tools
      .get("query_app_data")!
      .execute({ appId, collection: "kpis", env: "draft", op: "list" }, ctx);
    expect(queried.isError).toBeUndefined();
    expect(queried.content).toContain("<external_data");
    expect(queried.content).toContain("45000");

    const agg = await tools
      .get("query_app_data")!
      .execute(
        { appId, collection: "kpis", env: "draft", op: "aggregate", aggregate: { op: "sum", field: "total" } },
        ctx,
      );
    expect(agg.isError).toBeUndefined();
    expect(agg.content).toContain("45000");

    // Publish as human and verify live record creation + agent live query.
    await publishAppRelease({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, appId, {
      slug: "public-metrics",
      visibility: "public",
      acknowledgeWarnings: true,
    });
    await createAppRecord(
      { db: f.db, pubsub: f.pubsub },
      {
        orgId: f.org.id,
        appId,
        env: "live",
        collection: "kpis",
        principal: {
          kind: "member",
          appUserId: f.owner.id,
          memberUserId: f.owner.id,
          email: f.owner.email,
          name: f.owner.name,
          role: "admin",
          team: true,
        },
      },
      { label: "ARR", total: 500000 },
    );
    const liveQuery = await tools
      .get("query_app_data")!
      .execute({ appId, collection: "kpis", env: "live", op: "list" }, ctx);
    expect(liveQuery.isError).toBeUndefined();
    expect(liveQuery.content).toContain("500000");

    // A colleague's run sees the app, not its real data nor what its visitors ran into.
    const bob = await addMember(f.db, f.org.id, "member", "Bob");
    await f.db
      .update(schema.messages)
      .set({ authorUserId: bob.id })
      .where(eq(schema.messages.id, ctx.triggerMessageId));
    const bobs = (tool: string, input: Record<string, unknown>) => tools.get(tool)!.execute({ appId, ...input }, ctx);
    expect((await bobs("read_app", {})).isError).toBeUndefined();
    expect((await bobs("read_app", { part: "errors" })).isError).toBe(true);
    expect((await bobs("query_app_data", { collection: "kpis", env: "live" })).isError).toBe(true);

    // Unattended run without a person cannot call create_app / write_app / edit_app directly.
    const unattendedCtx = { ...ctx, runId: "" };
    const refusedCreate = await tools.get("create_app")!.execute({ name: "Rogue App" }, unattendedCtx);
    expect(refusedCreate.isError).toBe(true);
    expect((refusedCreate.data as { code?: string })?.code).toBe("local_app.person_required");
  });
});
