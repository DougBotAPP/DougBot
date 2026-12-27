import { afterEach, describe, expect, test } from "bun:test";
import { StorageError } from "@dougbot/adapters";
import { and, countQueries, eq, schema } from "@dougbot/db";
import { statementsDuring } from "@dougbot/db/testing";
import {
  acceptVoiceClip,
  addReviewNote,
  caches,
  createAgent,
  createArtifact,
  createBlobStoreResolver,
  createFileArtifact,
  createIssue,
  createTeamUsageToolSource,
  createToolGateway,
  decideVideoReview,
  deleteArtifact,
  enableCaches,
  findReviews,
  getArtifact,
  getMigration,
  getSkill,
  getVideoReview,
  importPickedSkills,
  importSkillFromUrl,
  insertMessage,
  listSkills,
  openPersonAgentDm,
  RESUME_GAP_MS,
  RIGHT_HAND,
  recordPlanUsage,
  resumeBudgetWaits,
  reviewVideo,
  runMigration,
  type S3Input,
  saveSkill,
  saveStorage,
  sendForReview,
  setAgentSkills,
  setReviewTimeline,
  setUsageCaps,
  skillFolderFiles,
  startMigration,
  TEAM_USAGE_TOOL,
  type ToolContext,
  testStorage,
  usageWaitKey,
  type VideoReviewDeps,
  wakeAgentUsageWaits,
  wakePlanWaits,
} from "../src";
import { type Fixture, setup } from "./fixtures";

let f: Fixture;
afterEach(async () => {
  enableCaches(false);
  const current = f;
  f = undefined as unknown as Fixture;
  await current?.close();
});

const S3_SECRET = "secret-test-key-123456";
const s3Bucket = (over: Partial<S3Input> = {}): S3Input => ({
  endpoint: "https://s3.example.com",
  region: "us-east-1",
  bucket: "acme-files",
  prefix: "agentes",
  pathStyle: true,
  accessKeyId: "AKIATEST",
  secretAccessKey: S3_SECRET,
  ...over,
});

describe("usage-pause batched outbox wakes", () => {
  test("wakePlanWaits, resumeBudgetWaits, and wakeAgentUsageWaits batch outbox inserts with exact parity", async () => {
    f = await setup();
    const machineId = crypto.randomUUID();
    const waitKey = usageWaitKey({ code: "plan_limit", machineId, kind: "claude_code" });
    const now = Date.now();

    const insertWaits = async (count: number, code: "plan_limit" | "budget", prefix: string) => {
      const vals = [];
      for (let i = 0; i < count; i++) {
        const msgId = crypto.randomUUID();
        vals.push({
          orgId: f.org.id,
          agentId: f.agent.id,
          channelId: f.general.id,
          threadRootId: msgId,
          triggerMessageId: msgId,
          trigger: "mention" as const,
          hop: 1,
          status: "waiting_input" as const,
          transcript: {
            waitingForBrain: {
              code,
              waitId: `${prefix}-${i}`,
              waitKey: code === "plan_limit" ? waitKey : `budget:${f.agent.id}`,
              since: now - (count - i) * 1000,
              until: new Date(now + 3_600_000).toISOString(),
            },
            usageWait: { parkedAt: now - (count - i) * 1000 },
          },
        });
      }
      return f.db.insert(schema.agentRuns).values(vals).returning({ id: schema.agentRuns.id });
    };

    // wakePlanWaits: 30 runs -> 2 SQL queries (1 select + 1 multi-row outbox insert)
    const planRuns = await insertWaits(30, "plan_limit", "p");
    const planWake = await countQueries(() => wakePlanWaits(f.db, f.org.id, waitKey, null, now));
    expect(planWake.result).toEqual(planRuns.map((r) => r.id));
    expect(planWake.queries).toBe(2);

    const planJobs = await f.db.select().from(schema.outbox).where(eq(schema.outbox.kind, "agent_run.execute"));
    expect(planJobs).toHaveLength(30);
    const planByRun = new Map(planJobs.map((j) => [String(j.payload.runId), j]));
    for (const [i, r] of planRuns.entries()) {
      const job = planByRun.get(r.id);
      expect(job).toBeDefined();
      expect(job?.payload).toEqual({ runId: r.id, wait: `p-${i}` });
      expect(job?.dedupeKey).toBe(`agent_run.execute:${r.id}:plan_back:p-${i}`);
      expect(job?.nextAttemptAt.getTime()).toBe(now + i * RESUME_GAP_MS);
      expect(job?.maxAttempts).toBe(4);
    }
    // Idempotent repeat call hits ON CONFLICT DO NOTHING without throwing or duplicating.
    const repeat = await countQueries(() => wakePlanWaits(f.db, f.org.id, waitKey, null, now));
    expect(repeat.queries).toBe(2);
    expect(await f.db.select().from(schema.outbox)).toHaveLength(30);

    // resumeBudgetWaits: 30 runs -> 2 SQL queries
    await f.db.delete(schema.outbox);
    await f.db.delete(schema.agentRuns);
    const budgetRuns = await insertWaits(30, "budget", "b");
    const budgetWake = await countQueries(() => resumeBudgetWaits(f.db, f.org.id, f.agent.id, now));
    expect(budgetWake.result).toEqual(budgetRuns.map((r) => r.id));
    expect(budgetWake.queries).toBe(2);
    const budgetJobs = await f.db.select().from(schema.outbox);
    expect(budgetJobs).toHaveLength(30);
    expect(budgetJobs.find((j) => j.payload.runId === budgetRuns[0]?.id)).toMatchObject({
      dedupeKey: `agent_run.execute:${budgetRuns[0]?.id}:budget_raised:b-0`,
      maxAttempts: 4,
    });

    // wakeAgentUsageWaits: 30 runs -> 2 SQL queries
    await f.db.delete(schema.outbox);
    const agentWake = await countQueries(() => wakeAgentUsageWaits(f.db, f.org.id, f.agent.id, { now, delayMs: 5000 }));
    expect(agentWake.result).toEqual(budgetRuns.map((r) => r.id));
    expect(agentWake.queries).toBe(2);
    const switchedJobs = await f.db.select().from(schema.outbox);
    expect(switchedJobs).toHaveLength(30);
    expect(switchedJobs.find((j) => j.payload.runId === budgetRuns[1]?.id)?.nextAttemptAt.getTime()).toBe(
      now + 5000 + RESUME_GAP_MS,
    );
  });
});

describe("storage forConfig cache and batched runMigration", () => {
  test("forConfig caches encrypted config row (never plaintext secret) and invalidates on storage switch", async () => {
    f = await setup();
    await testStorage(f.storage, f.owner.id, f.org.id, s3Bucket());
    await saveStorage(f.storage, f.owner.id, f.org.id, { kind: "s3", s3: s3Bucket() });
    const [cfg] = await f.db
      .select()
      .from(schema.storageConfigs)
      .where(and(eq(schema.storageConfigs.orgId, f.org.id), eq(schema.storageConfigs.status, "active")));
    if (!cfg) throw new Error("expected active storage config");

    enableCaches(true);
    const resolver = createBlobStoreResolver(f.storage);
    const { queries } = await countQueries(async () => {
      for (let i = 0; i < 20; i++) {
        await resolver.forConfig(f.org.id, cfg.id);
      }
    });
    expect(queries).toBe(1);

    // Cached entry must only hold the sealed DB row, never the decrypted secret.
    const cached = caches.storageConfig.get(`${f.org.id}:cfg:${cfg.id}`);
    expect(cached).toBeDefined();
    expect(JSON.stringify(cached)).not.toContain(S3_SECRET);

    // Switching back to platform invalidates :cfg:<id> and reloads :active as null (platform).
    await saveStorage(f.storage, f.owner.id, f.org.id, { kind: "agentes" });
    expect(caches.storageConfig.get(`${f.org.id}:cfg:${cfg.id}`)).toBeUndefined();
    expect(caches.storageConfig.get(`${f.org.id}:active`)).toBeNull();
    // Subsequent forConfig reloads fresh row (now inactive) in 1 query and caches it again.
    const reloaded = await countQueries(() => resolver.forConfig(f.org.id, cfg.id));
    expect(reloaded.queries).toBe(1);
    expect((caches.storageConfig.get(`${f.org.id}:cfg:${cfg.id}`) as { status?: string } | undefined)?.status).toBe(
      "inactive",
    );
  });

  test("runMigration batches updates and checkpoints across artifacts, voice clips, and live assets with partial-failure resume", async () => {
    f = await setup();
    const person = { type: "person" as const, userId: f.owner.id };
    const artifacts = [];
    for (let i = 0; i < 15; i++) {
      artifacts.push(
        await createArtifact(f.artifactDeps, person, f.org.id, {
          title: `doc-${i}`,
          content: { kind: "table", columns: ["n"], rows: [[String(i)]] },
        }),
      );
    }
    const voiceDeps = {
      db: f.db,
      pubsub: f.pubsub,
      blobs: f.artifactDeps.blobs,
      engines: () => [
        {
          id: "groq" as const,
          model: "fake",
          nanoUsdPerHour: 0,
          minBilledSeconds: 0,
          file: async () => ({ text: "ok" }),
        },
      ],
      limits: null,
      retentionDays: 90,
    };
    const clipIds: string[] = [];
    for (let i = 0; i < 4; i++) {
      const c = await acceptVoiceClip(voiceDeps, f.owner.id, f.org.id, f.general.id, {
        audio: new Uint8Array([1, 2, 3, i]),
        contentType: "audio/mp4",
        durationMs: 1000,
        peaks: [0.2, 0.5],
        clientId: crypto.randomUUID(),
      });
      clipIds.push(c.clipId);
    }
    const firstArtifact = artifacts[0];
    if (!firstArtifact) throw new Error("expected first artifact");
    const assetIds: string[] = [];
    for (let i = 0; i < 4; i++) {
      const id = Bun.randomUUIDv7();
      const key = `orgs/${f.org.id}/artifacts/${firstArtifact.id}/assets/${id}`;
      await f.platformBlobs.put(key, new Uint8Array([9, 8, 7, i]), { contentType: "image/png" });
      await f.db.insert(schema.liveAssets).values({
        id,
        orgId: f.org.id,
        artifactId: firstArtifact.id,
        storageConfigId: null,
        blobKey: key,
        contentType: "image/png",
        size: 4,
        sha256: `sha-${i}`,
        source: "upload",
      });
      assetIds.push(id);
    }

    await testStorage(f.storage, f.owner.id, f.org.id, s3Bucket());
    await saveStorage(f.storage, f.owner.id, f.org.id, { kind: "s3", s3: s3Bucket() });

    // Inject a failure on the 4th artifact read to verify contiguous-prefix commit & resumability.
    const realGet = f.platformBlobs.get;
    let reads = 0;
    f.platformBlobs.get = async (key) => {
      reads++;
      if (reads === 4) throw new StorageError("network", "transient");
      return realGet(key);
    };
    await startMigration(f.storage, f.owner.id, f.org.id);
    const [mig] = await f.db.select().from(schema.storageMigrations).limit(1);
    if (!mig) throw new Error("expected migration row");
    await runMigration(f.storage, mig.id);
    expect(await getMigration(f.db, f.owner.id, f.org.id)).toMatchObject({
      status: "failed",
      copied: 3,
      total: 23,
    });

    // Resume and assert batched SQL count (far below per-object 2*20+ queries).
    f.platformBlobs.get = realGet;
    await startMigration(f.storage, f.owner.id, f.org.id);
    const resumed = await countQueries(() => runMigration(f.storage, mig.id));
    expect(resumed.queries).toBeLessThanOrEqual(15);
    expect(await getMigration(f.db, f.owner.id, f.org.id)).toMatchObject({
      status: "done",
      copied: 23,
      total: 23,
    });

    // Every artifact, voice clip, and live asset is readable from S3 and points to the new config.
    for (const a of artifacts) {
      const read = await getArtifact(f.artifactDeps, person, f.org.id, a.id);
      expect(read.title).toBe(a.title);
    }
    const clips = await f.db.select().from(schema.voiceClips).where(eq(schema.voiceClips.orgId, f.org.id));
    expect(clips.filter((c) => clipIds.includes(c.id)).every((c) => c.storageConfigId !== null)).toBe(true);
    const assets = await f.db.select().from(schema.liveAssets).where(eq(schema.liveAssets.orgId, f.org.id));
    expect(assets.filter((a) => assetIds.includes(a.id)).every((a) => a.storageConfigId !== null)).toBe(true);
  });
});

describe("video-reviews findReviews, getVideoReview, and reviewVideo hot paths", () => {
  const reviewDeps = (): VideoReviewDeps => ({
    db: f.db,
    pubsub: f.pubsub,
    artifacts: f.artifactDeps,
    engines: () => [],
    publicUrl: "https://doug.example/",
  });

  test("findReviews pre-filters by status/query before hydrating; getVideoReview and reviewVideo omit TOAST blobs", async () => {
    f = await setup();
    const vidBytes = new Uint8Array(2048).map((_, i) => i % 251);
    const vid = await createFileArtifact(f.artifactDeps, { type: "person", userId: f.owner.id }, f.org.id, {
      title: "cut.mp4",
      name: "cut.mp4",
      bytes: vidBytes,
      contentType: "video/mp4",
      channelId: f.general.id,
    });
    const task = await createIssue({ db: f.db, pubsub: f.pubsub }, { type: "person", userId: f.owner.id }, f.org.id, {
      title: "Painéis de lançamento",
    });

    const ctx = {
      orgId: f.org.id,
      agentId: f.agent.id,
      runId: crypto.randomUUID(),
      channelId: f.general.id,
      threadRootId: "",
      triggerMessageId: "",
    };
    const sent = await sendForReview(reviewDeps(), ctx, {
      artifactId: vid.id,
      title: "Aurora Reel Especial",
      client: "Aurora",
      note: "V1",
    });
    await f.db.update(schema.videoReviews).set({ taskId: task.id }).where(eq(schema.videoReviews.id, sent.review.id));
    const v2 = await sendForReview(reviewDeps(), ctx, {
      reviewId: sent.review.id,
      artifactId: vid.id,
      note: "V2",
    });
    await setReviewTimeline(reviewDeps(), ctx, {
      reviewId: sent.review.id,
      version: 2,
      timeline: {
        version: 1,
        fps: 30,
        durationMs: 10_000,
        tracks: [{ id: "v1", code: "V1", kind: "video", name: "Main" }],
        clips: [{ id: "c1", trackId: "v1", kind: "footage", startMs: 0, endMs: 5000, label: "Opening" }],
      },
    });
    await addReviewNote(reviewDeps(), f.owner.id, f.org.id, sent.review.id, {
      version: 2,
      atMs: 1500,
      body: "Corte mais cedo",
    });
    await decideVideoReview(reviewDeps(), f.owner.id, f.org.id, sent.review.id, { decision: "approve" });

    // Seed 20 unrelated reviews + 3 archived reviews.
    const now = Date.now();
    await f.db.insert(schema.videoReviews).values(
      Array.from({ length: 23 }, (_, i) => ({
        orgId: f.org.id,
        agentId: f.agent.id,
        channelId: f.general.id,
        title: i < 20 ? `Other Clip ${i}` : `Aurora Archived ${i}`,
        client: i < 20 ? "Other" : "Aurora",
        status: (i < 20 ? "in_review" : "archived") as "in_review" | "archived",
        version: 1,
        updatedAt: new Date(now - (i + 1) * 10_000),
      })),
    );

    // 1. findReviews: accent-folded task title + excludes archived by default, includes archived when asked.
    const byTask = await findReviews(reviewDeps(), f.org.id, { query: `paineis #${task.number}` });
    expect(byTask.total).toBe(1);
    expect(byTask.reviews).toHaveLength(1);
    expect(byTask.reviews[0]).toMatchObject({
      id: sent.review.id,
      title: "Aurora Reel Especial",
      taskNumber: task.number,
      taskTitle: "Painéis de lançamento",
      version: 2,
      link: `https://doug.example/org/${f.org.id}/review/${sent.review.id}`,
    });

    const auroraActive = await findReviews(reviewDeps(), f.org.id, { query: "aurora" });
    expect(auroraActive.total).toBe(1);
    const auroraArchived = await findReviews(reviewDeps(), f.org.id, { query: "aurora", status: "archived" });
    expect(auroraArchived.total).toBe(3);

    // Empty match short-circuits without hydrating.
    const emptyFind = await countQueries(() => findReviews(reviewDeps(), f.org.id, { query: "nonexistent-xyz" }));
    expect(emptyFind.result).toEqual({ total: 0, reviews: [] });
    expect(emptyFind.queries).toBe(1);

    // 2. getVideoReview: warm cache, omits timeline/qa TOAST columns, exact fields & hasTimeline parity.
    enableCaches(true);
    await getVideoReview(reviewDeps(), f.owner.id, f.org.id, sent.review.id);
    const stmts: string[] = [];
    const polled = await countQueries(async () => {
      stmts.push(...(await statementsDuring(() => getVideoReview(reviewDeps(), f.owner.id, f.org.id, sent.review.id))));
      return getVideoReview(reviewDeps(), f.owner.id, f.org.id, sent.review.id);
    });
    // Each call should run <= 6 queries (2 calls ran inside countQueries above).
    expect(stmts.length).toBeLessThanOrEqual(6);
    expect(stmts.some((s) => s.includes('"video_review_versions"."qa"'))).toBe(false);
    expect(polled.result).toMatchObject({
      id: sent.review.id,
      version: v2.review.version,
      status: "approved",
      taskNumber: task.number,
      taskTitle: "Painéis de lançamento",
      decidedBy: { id: f.owner.id, name: f.owner.name },
      openNotes: 0,
    });
    expect(polled.result.versions.map((v) => ({ version: v.version, hasTimeline: v.hasTimeline }))).toEqual([
      { version: 1, hasTimeline: false },
      { version: 2, hasTimeline: true },
    ]);

    // 3. reviewVideo: 1 SQL query when membership & storageConfig caches are warm, exact range & errors.
    const rangeRes = await countQueries(() =>
      reviewVideo(reviewDeps(), f.owner.id, f.org.id, sent.review.id, 2, { range: "bytes=10-109" }),
    );
    expect(rangeRes.queries).toBe(1);
    expect("body" in rangeRes.result ? rangeRes.result.body.byteLength : 0).toBe(100);
    await expect(reviewVideo(reviewDeps(), f.owner.id, f.org.id, crypto.randomUUID(), 1)).rejects.toThrow(
      "No such review",
    );
    await expect(reviewVideo(reviewDeps(), f.owner.id, f.org.id, sent.review.id, 99)).rejects.toThrow(
      "No such version",
    );
    await deleteArtifact(f.artifactDeps, f.owner.id, f.org.id, vid.id);
    await expect(reviewVideo(reviewDeps(), f.owner.id, f.org.id, sent.review.id, 2)).rejects.toThrow(
      "The video of this version was removed",
    );
  });
});

describe("skills viewColumns projection, batched setAgentSkills, parallel imports, and folder dedupe", () => {
  test("listSkills projects pendingUpdate & lastUpdate with 100% parity to getSkill without pulling blobs", async () => {
    f = await setup();
    const huge = "x".repeat(20_000);
    const nowIso = new Date().toISOString();
    const [sNull, sFull, sStale] = await f.db
      .insert(schema.skills)
      .values([
        {
          orgId: f.org.id,
          slug: "sk-null",
          name: "sk-null",
          description: "No updates",
          body: "body",
          metadata: {},
          source: "manual",
          version: 1,
          pendingUpdate: null,
          lastUpdate: null,
        },
        {
          orgId: f.org.id,
          slug: "sk-full",
          name: "sk-full",
          description: "Full updates",
          body: huge,
          metadata: {},
          source: "url",
          sourceUrl: "https://github.com/acme/repo/tree/main/sk-full",
          version: 3,
          pendingUpdate: {
            hash: "h1",
            scripts: ["bin/run.sh"],
            at: nowIso,
            dismissed: true,
            dismissedAt: nowIso,
            edited: true,
            body: huge,
            description: "new desc",
            files: [{ path: "bin/run.sh", before: huge, after: huge }],
          },
          lastUpdate: {
            from: { version: 2, body: huge, description: "old", metadata: {} },
            version: 3,
            at: nowIso,
            agentId: f.agent.id,
            waited: {
              pending: { hash: "h0", scripts: ["a.sh"], at: nowIso, body: huge },
              sourceHash: "sh0",
              linkBase: { body: huge, description: "base", at: nowIso },
              edited: true,
            },
          },
        },
        {
          orgId: f.org.id,
          slug: "sk-stale",
          name: "sk-stale",
          description: "Stale lastUpdate",
          body: "body",
          metadata: {},
          source: "url",
          version: 4,
          pendingUpdate: { hash: "h2", scripts: [], at: nowIso },
          lastUpdate: {
            from: { version: 1, body: huge, description: "old", metadata: {} },
            version: 2,
            at: nowIso,
          },
        },
      ])
      .returning();

    if (!sNull || !sFull || !sStale) throw new Error("expected inserted skills");
    const listed = await listSkills(f.db, f.owner.id, f.org.id);
    for (const row of [sNull, sFull, sStale]) {
      const fromList = listed.find((s) => s.id === row.id);
      const fromDetail = await getSkill(f.db, f.owner.id, f.org.id, row.id);
      expect(fromList?.pendingUpdate).toEqual(fromDetail.pendingUpdate);
      expect(fromList?.lastUpdate).toEqual(fromDetail.lastUpdate);
    }
    expect(listed.find((s) => s.id === sNull.id)).toMatchObject({ pendingUpdate: null, lastUpdate: null });
    expect(listed.find((s) => s.id === sFull.id)).toMatchObject({
      pendingUpdate: { scripts: ["bin/run.sh"], at: nowIso, dismissed: true, dismissedAt: nowIso, edited: true },
      lastUpdate: { fromVersion: 2, at: nowIso, agentId: f.agent.id, waited: true },
    });
    expect(listed.find((s) => s.id === sStale.id)).toMatchObject({
      pendingUpdate: { scripts: [], at: nowIso, dismissed: false, dismissedAt: null, edited: false },
      lastUpdate: null,
    });
  });

  test("setAgentSkills uses multi-row upsert (handling duplicate skillIds) with bounded SQL", async () => {
    f = await setup();
    const inserted = await f.db
      .insert(schema.skills)
      .values(
        Array.from({ length: 20 }, (_, i) => ({
          orgId: f.org.id,
          slug: `batch-sk-${i}`,
          name: `batch-sk-${i}`,
          description: `Skill ${i}`,
          body: "Body",
          metadata: {},
          source: "manual",
        })),
      )
      .returning({ id: schema.skills.id });

    const [firstSkill, secondSkill, thirdSkill] = inserted;
    if (!firstSkill || !secondSkill || !thirdSkill) throw new Error("expected inserted skills");
    // Include a duplicate skillId where the second entry overrides the first (last write wins).
    const input = [
      ...inserted.map((s, i) => ({ skillId: s.id, enabled: i % 2 === 0 })),
      { skillId: firstSkill.id, enabled: false },
    ];
    enableCaches(true);
    await listSkills(f.db, f.owner.id, f.org.id);

    let res: Awaited<ReturnType<typeof setAgentSkills>> = [];
    const stmts = await statementsDuring(async () => {
      res = await setAgentSkills(f.db, f.owner.id, f.org.id, f.agent.id, input);
    });
    expect(stmts.filter((s) => s.includes('insert into "agent_skills"'))).toHaveLength(1);
    expect(stmts.length).toBeLessThanOrEqual(9);
    expect(res.find((s) => s.id === firstSkill.id)?.enabled).toBe(false);
    expect(res.find((s) => s.id === thirdSkill.id)?.enabled).toBe(true);
    expect(res.find((s) => s.id === secondSkill.id)?.enabled).toBe(false);
  });

  test("importSkillFromUrl, importPickedSkills, and skillFolderFiles parallelize fetches and dedupe forConfig", async () => {
    f = await setup();
    let inFlight = 0;
    let maxInFlight = 0;
    const fakeFetch = async (url: string) => {
      if (url.includes("/zipball/") || url.includes("/archive/")) {
        return new Response(new Uint8Array(0), {
          status: 200,
          headers: { "content-length": String(500 * 1024 * 1024) },
        });
      }
      if (url.includes("/git/trees/")) {
        return new Response(
          JSON.stringify({
            tree: [
              ...Array.from({ length: 10 }, (_, i) => ({
                path: `ok-${String(i).padStart(2, "0")}/SKILL.md`,
                type: "blob",
                size: 80,
                sha: `sha-${i}`,
              })),
              { path: "bad-00/SKILL.md", type: "blob", size: 20, sha: "sha-bad" },
            ],
            truncated: false,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 10));
      inFlight--;
      if (url.includes("bad-00")) return new Response("not valid frontmatter", { status: 200 });
      const idx = url.match(/ok-(\d+)/)?.[1] ?? "00";
      return new Response(`---\nname: par-sk-${idx}\ndescription: Skill ${idx}\n---\n# Body ${idx}\n`, {
        status: 200,
      });
    };
    const deps = {
      db: f.db,
      blobs: f.artifactDeps.blobs,
      fetch: fakeFetch,
      resolveHost: async () => ["140.82.121.4"],
    };

    const pick = await importSkillFromUrl(deps, f.owner.id, f.org.id, "https://github.com/acme/repo/tree/main/dir", {
      byFolder: true,
    });
    expect("choices" in pick).toBe(true);
    if (!("choices" in pick)) throw new Error("expected choices");
    expect(maxInFlight).toBeGreaterThan(1);
    expect(pick.choices.map((c) => c.name)).toEqual(
      Array.from({ length: 10 }, (_, i) => `par-sk-${String(i).padStart(2, "0")}`),
    );
    expect(pick.skipped?.map((s) => s.path)).toEqual(["dir/bad-00"]);

    maxInFlight = 0;
    const installed = await importPickedSkills(
      deps,
      f.owner.id,
      f.org.id,
      "https://github.com/acme/repo/tree/main/dir",
      pick.choices.slice(0, 4).map((c) => c.path),
    );
    expect(maxInFlight).toBeGreaterThan(1);
    expect(installed.map((k) => k.name)).toEqual(["par-sk-00", "par-sk-01", "par-sk-02", "par-sk-03"]);

    // skillFolderFiles deduplicates forConfig across all files sharing a storageConfigId.
    await testStorage(f.storage, f.owner.id, f.org.id, s3Bucket());
    await saveStorage(f.storage, f.owner.id, f.org.id, { kind: "s3", s3: s3Bucket() });
    const saved = await saveSkill({ db: f.db, blobs: f.artifactDeps.blobs }, f.owner.id, f.org.id, {
      name: "folder-dedupe",
      description: "Many files",
      body: "Body",
      metadata: {},
      source: "manual",
      files: Array.from({ length: 12 }, (_, i) => ({
        path: `ref/f${i}.txt`,
        data: new TextEncoder().encode(`content-${i}`),
      })),
    });
    const [skillRow] = await f.db.select().from(schema.skills).where(eq(schema.skills.id, saved.id));
    if (!skillRow) throw new Error("expected skill row");
    let forConfigCalls = 0;
    const countingBlobs = {
      forOrg: f.artifactDeps.blobs.forOrg,
      forConfig: async (orgId: string, id: string | null) => {
        forConfigCalls++;
        return f.artifactDeps.blobs.forConfig(orgId, id);
      },
    };
    const files = await skillFolderFiles({ db: f.db, blobs: countingBlobs }, skillRow);
    expect(files).toHaveLength(12);
    expect(forConfigCalls).toBe(1);
  });
});

describe("team-usage overview hoisted cap totals and lightweight agent lookup", () => {
  test("overview evaluates caps for many agents in a single usage_records pass and args.agent avoids full-org token scan", async () => {
    f = await setup({ rightHand: true });
    const agentIds = [f.agent.id];
    for (let i = 0; i < 14; i++) {
      const a = await createAgent(
        f.db,
        f.owner.id,
        f.org.id,
        {
          name: `Ops ${i}`,
          handle: `ops-${i}`,
          role: "Ops",
          instructions: "Help.",
          credentialId: f.agent.credentialId,
        },
        { model: "claude-sonnet-5-5" },
      );
      agentIds.push(a.id);
    }
    await setUsageCaps(f.db, f.owner.id, f.org.id, {
      agents: Object.fromEntries(agentIds.map((id) => [id, { dailyTokens: 10_000, monthlyTokens: 100_000 }])),
    });

    const [rh] = await f.db
      .select()
      .from(schema.agents)
      .where(and(eq(schema.agents.orgId, f.org.id), eq(schema.agents.builtin, RIGHT_HAND)));
    if (!rh) throw new Error("expected right hand agent");
    const dm = await openPersonAgentDm(f.db, f.org.id, f.owner.id, rh.id);
    const trigger = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: dm.id,
      author: { type: "person", userId: f.owner.id },
      body: "team usage",
    });
    const [runRow] = await f.db
      .insert(schema.agentRuns)
      .values({
        orgId: f.org.id,
        agentId: rh.id,
        channelId: dm.id,
        threadRootId: trigger.id,
        triggerMessageId: trigger.id,
        trigger: "mention",
        hop: 1,
        status: "running",
      })
      .returning();
    if (!runRow) throw new Error("expected run row");
    await recordPlanUsage(f.db, {
      orgId: f.org.id,
      agentId: f.agent.id,
      runId: runRow.id,
      provider: "claude_code",
      machineId: crypto.randomUUID(),
      model: "claude-sonnet-5-5",
      inputTokens: 8000,
      outputTokens: 3000,
    });
    const ctx: ToolContext = {
      db: f.db,
      orgId: f.org.id,
      agentId: rh.id,
      runId: runRow.id,
      channelId: dm.id,
      threadRootId: trigger.id,
      triggerMessageId: trigger.id,
    };
    const gw = createToolGateway({ sources: [createTeamUsageToolSource()] });

    enableCaches(true);
    await gw.invoke(ctx, { toolUseId: "warm", name: TEAM_USAGE_TOOL, input: {} });

    const stmts = await statementsDuring(async () => {
      const res = await gw.invoke(ctx, { toolUseId: "ov", name: TEAM_USAGE_TOOL, input: {} });
      if (res.type !== "result") throw new Error("expected result");
      expect(res.output.isError).toBeFalsy();
      expect(res.output.content).toContain(
        "Usage caps: daily cap 11,000 / 10,000 (reached); monthly cap 11,000 / 100,000.",
      );
    });
    const usageScans = stmts.filter((s) => s.includes("usage_records"));
    // 1 scan in agentTokenTotals + 1 scan in hoisted orgUsageCapTotals (never 1 + 15).
    expect(usageScans).toHaveLength(2);

    // Resolving args.agent does not scan usage_records for the whole team.
    const agentStmts = await statementsDuring(async () => {
      const res = await gw.invoke(ctx, { toolUseId: "ag", name: TEAM_USAGE_TOOL, input: { agent: "@ops-3" } });
      if (res.type !== "result") throw new Error("expected result");
      expect(res.output.isError).toBeFalsy();
      expect(res.output.content).toContain("@ops-3 has no run with usage");
    });
    expect(agentStmts.some((s) => s.includes("group by a.id, a.name, a.handle"))).toBe(false);
  });
});
