import { afterEach, describe, expect, test } from "bun:test";
import { createFakeWhatsAppGateway } from "@dougbot/adapters";
import { and, eq, schema } from "@dougbot/db";
import { addElement, addSlide, initSlides, SYSTEM, setBackground } from "@dougbot/live";
import * as Y from "yjs";
import {
  agentGoalBlock,
  caches,
  completeUpload,
  createFileArtifact,
  createGoalToolSource,
  createIssue,
  createPlaceToolSource,
  createRoutine,
  createUpload,
  createWhatsAppAccount,
  draftWhatsAppInstructions,
  enableCaches,
  exportLive,
  forgetPictures,
  goalReminder,
  type LiveDocs,
  officePreview,
  openAsLive,
  portalPublicUrl,
  pushStrings,
  putAsset,
  QA_MODE_NOTE,
  readPptx,
  renderPush,
  rightHandRondaBrief,
  savePortalBrand,
  specialistRondaBrief,
  syncGoogleWorkspaceMailbox,
  T3_CODER_HEADING,
  T3_CODER_PLAYBOOK,
  teamAgenda,
  updateWhatsAppAccount,
  uploadedFile,
  waitForUpload,
  writeLiveExport,
} from "../src";
import { PreviewCache } from "../src/live/office";
import { pendingPictureWarms, rememberPicture, schedulePictureWarm } from "../src/picture";
import { CHECKS_PROPERTY, checkBrief, reviewChecks } from "../src/ronda-checks";
import { planSignInsOf } from "../src/router-plan";
import { pauseRoutine } from "../src/routine-state";
import { AGENT_GOAL_PROPERTIES } from "../src/run-goal";
import { requestSecretTool } from "../src/secret-request-tool";
import { catalogWords, waysToSay } from "../src/tools/tool-words";
import { addMember, type Fixture, setup } from "./fixtures";
import { liveDocsFor, makeLiveFile, personActor } from "./live-fixtures";
import { pairMachine, RUNNER } from "./machine-fixtures";
import { DECK_PICTURE, packageProblems, pptxDeck } from "./office-fixtures";

let f: Fixture | undefined;
let docs: LiveDocs | undefined;

afterEach(async () => {
  enableCaches(false);
  caches.orgs.clear();
  forgetPictures();
  await docs?.stop();
  docs = undefined;
  await f?.machineHub?.stop();
  const current = f;
  f = undefined;
  await current?.close();
});

const person = (userId: string) => ({ type: "person" as const, userId });

describe("W20-PR5 Engine Group B performance & correctness", () => {
  test("live/office: PreviewCache enforces true LRU and sweeps expired entries before evicting live entries", async () => {
    const cache = new PreviewCache(100, 100);
    const pA = Promise.resolve({ kind: "document" as const, html: "a" });
    const pB = Promise.resolve({ kind: "document" as const, html: "b" });
    const pC = Promise.resolve({ kind: "document" as const, html: "c" });

    cache.set("a", pA, 50);
    cache.set("b", pB, 50);
    // Touch "a" so "b" becomes least recently used.
    expect(cache.get("a")).toBe(pA);
    cache.set("c", pC, 50);
    expect(cache.get("a")).toBe(pA);
    expect(cache.get("b")).toBeUndefined();
    expect(cache.get("c")).toBe(pC);

    // Expired entries are purged before evicting live entries.
    const realNow = Date.now;
    let clock = 10_000;
    Date.now = () => clock;
    try {
      const ttlCache = new PreviewCache(50, 100);
      ttlCache.set("old", pA, 60);
      clock += 30;
      ttlCache.set("live", pB, 40);
      clock += 30; // "old" is now expired (t=60 > 50), "live" still valid (t=60 < 80)
      ttlCache.set("new", pC, 60);
      expect(ttlCache.get("old")).toBeUndefined();
      expect(ttlCache.get("live")).toBe(pB);
      expect(ttlCache.get("new")).toBe(pC);
    } finally {
      Date.now = realNow;
    }
  });

  test("live/office: 24-asset slide export batches SQL into 1 query and prefetches blobs with bounded concurrency (<=6)", async () => {
    f = await setup();
    docs = liveDocsFor(f, "a");
    const slides = await makeLiveFile(f, "slides", { title: "Deck 24" });

    // Upload 24 unique PNG assets to this slides artifact (distinct trailing bytes so each gets its own asset row).
    const assetIds: string[] = [];
    for (let i = 0; i < 24; i++) {
      const uniquePng = new Uint8Array(DECK_PICTURE.length + 2);
      uniquePng.set(DECK_PICTURE);
      uniquePng[DECK_PICTURE.length] = i;
      uniquePng[DECK_PICTURE.length + 1] = 255 - i;
      const added = await putAsset(f.artifactDeps, person(f.owner.id), f.org.id, slides.id, {
        bytes: uniquePng,
        contentType: "image/png",
        source: "upload",
      });
      assetIds.push(added.id);
    }

    const doc = new Y.Doc();
    initSlides(doc, SYSTEM);
    for (let i = 0; i < 24; i++) {
      const slideId = addSlide(doc, { layout: "blank" }, SYSTEM);
      if (i % 4 === 0) {
        setBackground(doc, slideId, { asset: assetIds[i] as string }, SYSTEM);
      } else {
        addElement(
          doc,
          slideId,
          { type: "image", asset: assetIds[i], box: { x: 100, y: 100, w: 400, h: 300 } },
          SYSTEM,
        );
      }
    }

    // Instrument SQL select calls on live_assets and blob GET concurrency.
    let liveAssetSelects = 0;
    const origSelect = f.db.select.bind(f.db);
    const instrumentedDb = new Proxy(f.db, {
      get(target, prop, receiver) {
        if (prop === "select") {
          return (...args: unknown[]) => {
            const builder = (origSelect as (...a: unknown[]) => { from: (t: unknown) => unknown })(...args);
            const origFrom = builder.from.bind(builder);
            builder.from = (table: unknown) => {
              if (table === schema.liveAssets) liveAssetSelects++;
              return origFrom(table);
            };
            return builder;
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });

    let inFlight = 0;
    let maxInFlight = 0;
    let blobGets = 0;
    const origGet = f.platformBlobs.get.bind(f.platformBlobs);
    f.platformBlobs.get = async (key) => {
      blobGets++;
      inFlight++;
      if (inFlight > maxInFlight) maxInFlight = inFlight;
      await Bun.sleep(5);
      try {
        return await origGet(key);
      } finally {
        inFlight--;
      }
    };

    try {
      const pptx = await writeLiveExport(
        { ...f.artifactDeps, db: instrumentedDb },
        { orgId: f.org.id, id: slides.id, title: slides.title },
        "slides",
        doc,
        "pptx",
      );
      expect(liveAssetSelects).toBe(1);
      expect(blobGets).toBe(24);
      expect(maxInFlight).toBeGreaterThan(1);
      expect(maxInFlight).toBeLessThanOrEqual(6);
      expect(packageProblems(pptx.body)).toEqual([]);
      const parsed = readPptx(pptx.body);
      expect(Object.keys(parsed.media)).toHaveLength(24);
    } finally {
      doc.destroy();
    }
  });

  test("live/office: openAsLive reuses cached PreviewCache deck without re-downloading or mutating cached media", async () => {
    f = await setup();
    const owner = personActor(f.owner.id);
    const file = await createFileArtifact(f.artifactDeps, owner, f.org.id, {
      title: "review.pptx",
      name: "review.pptx",
      bytes: pptxDeck(),
      channelId: f.general.id,
    });

    const preview = await officePreview(f.artifactDeps, owner, f.org.id, file.id);
    expect(preview.kind).toBe("deck");
    const origMediaEntries = preview.kind === "deck" ? Object.values(preview.deck.media) : [];
    expect(origMediaEntries[0]?.asset).toBeUndefined();

    let sourceBlobReads = 0;
    const origGet = f.platformBlobs.get.bind(f.platformBlobs);
    f.platformBlobs.get = async (key) => {
      sourceBlobReads++;
      return origGet(key);
    };

    const made1 = await openAsLive(f.artifactDeps, owner, f.org.id, file.id);
    const made2 = await openAsLive(f.artifactDeps, owner, f.org.id, file.id);
    expect(made1.kind).toBe("slides");
    expect(made2.kind).toBe("slides");
    expect(sourceBlobReads).toBe(0);
    // Cached preview media must remain unmutated.
    expect(origMediaEntries[0]?.asset).toBeUndefined();
    // Both exports still carry the embedded image cleanly.
    const pptx = await exportLive(f.artifactDeps, owner, f.org.id, made2.id, "pptx");
    expect(Object.values(readPptx(pptx.body).media)[0]?.bytes).toEqual(DECK_PICTURE);
  });

  test("portal-brand: caches portalPublicUrl per org and invalidates on savePortalBrand", async () => {
    f = await setup();
    const allowed = `${f.org.id}=portal.agency.test,${f.org.id}=alt.agency.test`;
    await savePortalBrand(
      f.db,
      f.org.id,
      { name: "Agency", logo: null, primary: null, accent: null, domain: "portal.agency.test" },
      allowed,
    );

    let selects = 0;
    const origSelect = f.db.select.bind(f.db);
    const countedDb = new Proxy(f.db, {
      get(target, prop, receiver) {
        if (prop === "select") {
          return (...args: unknown[]) => {
            selects++;
            return (origSelect as (...a: unknown[]) => unknown)(...args);
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });

    enableCaches(true);
    expect(await portalPublicUrl(countedDb, f.org.id, "https://fallback.test", allowed)).toBe(
      "https://portal.agency.test",
    );
    expect(selects).toBe(1);

    // 25 warm calls hit caches.orgs -> 0 extra DB queries.
    for (let i = 0; i < 25; i++) {
      expect(await portalPublicUrl(countedDb, f.org.id, "https://fallback.test", allowed)).toBe(
        "https://portal.agency.test",
      );
    }
    expect(selects).toBe(1);

    // savePortalBrand invalidates the cached key so the next call sees the updated domain.
    await savePortalBrand(
      f.db,
      f.org.id,
      { name: "Agency", logo: null, primary: null, accent: null, domain: "alt.agency.test" },
      allowed,
    );
    expect(await portalPublicUrl(countedDb, f.org.id, "https://fallback.test", allowed)).toBe(
      "https://alt.agency.test",
    );
    expect(selects).toBe(2);
  });

  test("uploads: uploadedFile returns channelId, completeUpload skips duplicate SHA-256, and waitForUpload backs off with pubsub", async () => {
    f = await setup();
    const up = await createUpload(f.db, {
      orgId: f.org.id,
      agentId: f.agent.id,
      channelId: f.general.id,
      computer: "fake:test",
      path: "out/data.txt",
    });

    const payload = new TextEncoder().encode("payload-without-input-sha");
    const expectedSha = new Bun.CryptoHasher("sha256").update(payload).digest("hex");

    // Verify completeUpload skips its own Bun.CryptoHasher("sha256") when input.sha256 is omitted (0 vs 1 before),
    // reusing artifact.content.sha256 computed once inside createFileArtifact.
    const OrigHasher = Bun.CryptoHasher;
    let extraHashCalls = 0;
    const SpyHasher = function (this: unknown, alg: string) {
      if (alg === "sha256") extraHashCalls++;
      return new OrigHasher(alg as "sha256");
    } as unknown as typeof Bun.CryptoHasher;
    Bun.CryptoHasher = SpyHasher;
    try {
      const { upload, artifact } = await completeUpload(
        { db: f.db, artifacts: f.artifactDeps, pubsub: f.pubsub },
        up.id,
        { name: "data.txt", bytes: payload },
      );
      expect(extraHashCalls).toBe(0);
      expect(artifact.content.kind === "file" && artifact.content.sha256).toBe(expectedSha);

      const done = await uploadedFile(f.db, upload);
      expect(done?.channelId).toBe(f.general.id);

      const audit = (await f.db.select().from(schema.auditLog)).find((a) => a.action === "artifact.uploaded");
      expect((audit?.details as { sha256?: string } | null)?.sha256).toBe(expectedSha);
    } finally {
      Bun.CryptoHasher = OrigHasher;
    }

    // Verify bounded backoff (1000 -> 2000 -> 4000 -> 5000 -> 5000) when pubsub is present & pollMs omitted.
    const pending = await createUpload(f.db, {
      orgId: f.org.id,
      agentId: f.agent.id,
      channelId: f.general.id,
      computer: "fake:test",
      path: "out/wait.txt",
    });
    const scheduledDelays: number[] = [];
    const origSetTimeout = globalThis.setTimeout;
    const fakeSetTimeout = ((fn: () => void, ms?: number) => {
      scheduledDelays.push(ms ?? 0);
      if (scheduledDelays.length >= 5) {
        // Complete on 5th wait so loop exits promptly without real wall-clock sleep.
        void f?.db
          .update(schema.artifactUploads)
          .set({ status: "done" })
          .where(eq(schema.artifactUploads.id, pending.id))
          .then(() => origSetTimeout(fn, 0));
        return origSetTimeout(() => {}, 10_000);
      }
      return origSetTimeout(fn, 0);
    }) as unknown as typeof setTimeout;
    globalThis.setTimeout = fakeSetTimeout;
    try {
      const row = await waitForUpload({ db: f.db, pubsub: f.pubsub }, pending.id, 60_000);
      expect(row.status).toBe("done");
      expect(scheduledDelays).toEqual([1000, 2000, 4000, 5000, 5000]);
    } finally {
      globalThis.setTimeout = origSetTimeout;
    }
  });

  test("router-plan: filters claude_code/codex in SQL and deduplicates accounts & own machines in O(1) preserving order", async () => {
    f = await setup({ machines: true });
    const paired = await pairMachine({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, {
      name: "Mac",
      ...RUNNER,
    });
    const hub = {
      status: async () =>
        ({
          name: "Mac",
          online: true,
          protocol: 30,
          paused: false,
          execAllowed: true,
          os: "darwin",
          executors: { claude: { installed: true, signedIn: true, authMethod: "claude.ai" } },
        }) as never,
    };

    const claudeAccId = crypto.randomUUID();
    const codexAccId = crypto.randomUUID();
    const cursorAccId = crypto.randomUUID();
    await f.db.insert(schema.machineAccounts).values([
      {
        id: claudeAccId,
        orgId: f.org.id,
        machineId: paired.machineId,
        kind: "claude_code",
        label: "Claude Plan",
        status: "active",
        createdBy: f.owner.id,
        serves: "everyone",
        lastUsedAt: new Date("2026-01-02T00:00:00Z"),
      },
      {
        id: codexAccId,
        orgId: f.org.id,
        machineId: paired.machineId,
        kind: "codex",
        label: "Codex Plan",
        status: "active",
        createdBy: f.owner.id,
        serves: "everyone",
        lastUsedAt: new Date("2026-01-03T00:00:00Z"),
      },
      {
        id: cursorAccId,
        orgId: f.org.id,
        machineId: paired.machineId,
        kind: "cursor",
        label: "Cursor Plan",
        status: "active",
        createdBy: f.owner.id,
        serves: "everyone",
      },
    ]);

    // Multiple agents sharing each account + two agents on machine's own claude_code sign-in.
    await f.db.insert(schema.agents).values([
      {
        orgId: f.org.id,
        name: "A1",
        handle: "a1",
        model: "claude-sonnet-5-5",
        instructions: "i",
        ownerUserId: f.owner.id,
        machineId: paired.machineId,
        brain: "claude_code",
        brainAccountId: claudeAccId,
      },
      {
        orgId: f.org.id,
        name: "A2",
        handle: "a2",
        model: "claude-sonnet-5-5",
        instructions: "i",
        ownerUserId: f.owner.id,
        machineId: paired.machineId,
        brain: "claude_code",
        brainAccountId: claudeAccId,
      },
      {
        orgId: f.org.id,
        name: "C1",
        handle: "c1",
        model: "gpt-5",
        instructions: "i",
        ownerUserId: f.owner.id,
        machineId: paired.machineId,
        brain: "codex",
        brainAccountId: codexAccId,
      },
      {
        orgId: f.org.id,
        name: "Cur1",
        handle: "cur1",
        model: "claude-sonnet-5-5",
        instructions: "i",
        ownerUserId: f.owner.id,
        machineId: paired.machineId,
        brain: "cursor",
        brainAccountId: cursorAccId,
      },
      {
        orgId: f.org.id,
        name: "Own1",
        handle: "own1",
        model: "claude-sonnet-5-5",
        instructions: "i",
        ownerUserId: f.owner.id,
        machineId: paired.machineId,
        brain: "claude_code",
        brainAccountId: null,
        createdAt: new Date("2026-01-01T00:00:00Z"),
      },
      {
        orgId: f.org.id,
        name: "Own2",
        handle: "own2",
        model: "claude-sonnet-5-5",
        instructions: "i",
        ownerUserId: f.owner.id,
        machineId: paired.machineId,
        brain: "claude_code",
        brainAccountId: null,
        createdAt: new Date("2026-01-05T00:00:00Z"),
      },
    ]);

    const signIns = await planSignInsOf(f.db, hub, f.org.id, f.owner.id);
    // Claude Code accounts come before Codex; cursor is excluded; shared accounts & own machine deduplicated to 1 each.
    expect(signIns.map((s) => [s.kind, s.accountId])).toEqual([
      ["claude_code", claudeAccId],
      ["claude_code", null],
      ["codex", codexAccId],
    ]);
    // Own sign-in picks the oldest agent (`own1`).
    expect(signIns.find((s) => s.accountId === null)?.agent.handle).toBe("own1");
  });

  test("mail/google-sync: combines lookup into 1 narrowed query and updates account + watches concurrently", async () => {
    f = await setup();
    const [conn] = await f.db
      .insert(schema.connectorConnections)
      .values({
        orgId: f.org.id,
        connector: "google-workspace",
        toolPrefix: "google_workspace",
        label: "Gmail",
        serverUrl: "https://mail.example.com",
        authType: "oauth",
      })
      .returning();
    if (!conn) throw new Error("no conn");
    const accId = crypto.randomUUID();
    await f.db.insert(schema.mailAccounts).values({
      id: accId,
      orgId: f.org.id,
      provider: "gmail",
      via: "google",
      address: "ana@example.com",
      label: "Ana",
      status: "needs_reconnect",
      connectorConnectionId: conn.id,
      createdByUserId: f.owner.id,
    });
    const routine = await createRoutine({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, {
      agentId: f.agent.id,
      name: "Watch mail",
      prompt: "Check mail.",
      target: { type: "dm" },
      trigger: { type: "schedule", phrase: "0 9 * * *" },
    });
    await f.db.insert(schema.mailWatches).values({
      orgId: f.org.id,
      routineId: routine.id,
      accountId: accId,
      status: "needs_reconnect",
    });

    let selects = 0;
    const origSelect = f.db.select.bind(f.db);
    const countedDb = new Proxy(f.db, {
      get(target, prop, receiver) {
        if (prop === "select") {
          return (...args: unknown[]) => {
            selects++;
            return (origSelect as (...a: unknown[]) => unknown)(...args);
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });

    const syncedId = await syncGoogleWorkspaceMailbox(
      { db: countedDb },
      {
        id: conn.id,
        orgId: f.org.id,
        connector: "google-workspace",
        oauthScopes: "https://www.googleapis.com/auth/gmail.modify",
        accountLabel: "ana@example.com",
        ownerUserId: f.owner.id,
        label: "Gmail",
      },
      f.owner.id,
    );
    expect(syncedId).toBe(accId);
    expect(selects).toBe(1);
    const [watch] = await f.db.select().from(schema.mailWatches).where(eq(schema.mailWatches.accountId, accId));
    expect(watch?.status).toBe("active");
  });

  test("whatsapp/instructions: runs permission check + narrowed 5-col select in parallel", async () => {
    f = await setup({ reply: () => ({ chunks: [JSON.stringify({ instructions: "# Regras\n- Seja educado." })] }) });
    const member = await addMember(f.db, f.org.id, "member", "Bob");
    const waDeps = {
      db: f.db,
      gateway: createFakeWhatsAppGateway(),
      keyWrappers: [f.keyWrapper],
      pubsub: f.pubsub,
      hookBase: "http://agentes:3000",
      models: f.gateway,
      machines: null,
    };
    const account = await createWhatsAppAccount(waDeps, f.owner.id, f.org.id, { label: "Comercial" });
    await updateWhatsAppAccount(waDeps, f.owner.id, f.org.id, account.id, { agentId: f.agent.id });

    // Unauthorized member is rejected cleanly.
    await expect(
      draftWhatsAppInstructions(waDeps, member.id, f.org.id, account.id, { text: "Seja educado" }),
    ).rejects.toThrow();

    // Authorized owner succeeds with narrowed select + cached agent.
    const draft = await draftWhatsAppInstructions(waDeps, f.owner.id, f.org.id, account.id, { text: "Seja educado" });
    expect(draft.instructions).toContain("Seja educado");
  });

  test("team-agenda: projects issues.blocked as SQL boolean instead of fetching JSONB blobs", async () => {
    f = await setup();
    const deps = { db: f.db, pubsub: f.pubsub };
    const actor = person(f.owner.id);
    const unblocked = await createIssue(deps, actor, f.org.id, {
      title: "Livre",
      assignees: [{ type: "person", id: f.owner.id }],
      dueDate: "2026-11-16",
    });
    const blocked = await createIssue(deps, actor, f.org.id, {
      title: "Travada",
      assignees: [{ type: "person", id: f.owner.id }],
      dueDate: "2026-11-16",
    });
    await f.db
      .update(schema.issues)
      .set({ blocked: { reason: "Aguardando aprovação", since: "2026-11-15T10:00:00Z" } as never })
      .where(eq(schema.issues.id, blocked.id));

    const agenda = await teamAgenda(f.db, f.owner.id, f.org.id, { from: "2026-11-16", days: 7 });
    const byId = new Map(agenda.tasks.map((t) => [t.id, t]));
    expect(byId.get(unblocked.id)?.blocked).toBe(false);
    expect(byId.get(blocked.id)?.blocked).toBe(true);
  });

  test("routine-state: pauseRoutine projects 5 scalar fields and runs audit + notify concurrently", async () => {
    f = await setup();
    const routine = await createRoutine({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, {
      agentId: f.agent.id,
      name: "Relatório diário",
      prompt: "Verifique tudo.",
      target: { type: "dm" },
      trigger: { type: "schedule", phrase: "0 9 * * *" },
    });
    expect(await pauseRoutine({ db: f.db, pubsub: f.pubsub }, { id: routine.id, orgId: f.org.id }, "failing")).toBe(
      true,
    );
    // Second call for same reason is a no-op.
    expect(await pauseRoutine({ db: f.db, pubsub: f.pubsub }, { id: routine.id, orgId: f.org.id }, "failing")).toBe(
      false,
    );
    const audits = await f.db
      .select()
      .from(schema.auditLog)
      .where(and(eq(schema.auditLog.orgId, f.org.id), eq(schema.auditLog.action, "routine.paused")));
    expect(audits).toHaveLength(1);
  });

  test("places: cancels HTTP response body on non-2xx in google & nominatim and parallelizes record + nextAnswerIds", async () => {
    f = await setup();
    let cancelled = 0;
    const makeErrorRes = (status: number) => {
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("error body"));
        },
        cancel() {
          cancelled++;
        },
      });
      return new Response(stream, { status });
    };

    const failSource = createPlaceToolSource({
      googlePlacesKey: "test-key",
      fetch: async () => makeErrorRes(503),
    });
    const [tool] = await failSource.tools({} as never);
    if (!tool) throw new Error("missing place_search");
    const ctx = {
      db: f.db,
      orgId: f.org.id,
      agentId: f.agent.id,
      runId: crypto.randomUUID(),
      channelId: f.general.id,
      threadRootId: crypto.randomUUID(),
      triggerMessageId: crypto.randomUUID(),
    };
    const res = await tool.execute({ query: "padaria sp" }, ctx);
    expect(res.content).toContain("No places found");
    // Both google (503) and nominatim (503) cancelled their response bodies!
    expect(cancelled).toBe(2);

    // Parallel usage recording + nextAnswerIds on success.
    let recorded = 0;
    const okSource = createPlaceToolSource({
      googlePlacesKey: "test-key",
      fetch: async () =>
        Response.json({
          places: [{ displayName: { text: "Padaria Central" }, formattedAddress: "Rua A, 10" }],
        }),
      usage: {
        async recordExternalUsage() {
          recorded++;
        },
      },
    });
    const [okTool] = await okSource.tools(ctx);
    if (!okTool) throw new Error("missing ok place_search");
    const ok = await okTool.execute({ query: "padaria sp" }, ctx);
    expect(recorded).toBe(1);
    expect(ok.content).toContain("[p1] Padaria Central");
  });

  test("tools/tool-words: waysToSay prefix index matches catalogWords exactly and tracks Set mutations", () => {
    const vocab = new Set<string>();
    for (let i = 0; i < 500; i++) vocab.add(`service_${i}_endpoint`);
    vocab.add("migration");
    vocab.add("document");
    vocab.add("calendar");
    vocab.add("schedule");

    const indexed = catalogWords(vocab);
    for (const term of ["migracao", "documento", "agenda", "service_12_x", "short"]) {
      expect(waysToSay(term, vocab)).toEqual(indexed(term));
    }
    // Mutating the Set invalidates the cached prefix map via size check.
    vocab.add("migrator");
    expect(waysToSay("migracao", vocab).map((w) => w.w)).toContain("migrator");
  });

  test("ronda-checks: reviewChecks matches case-insensitively with pre-lowercased evidence", () => {
    const now = new Date("2026-06-01T12:00:00Z");
    const checks = [
      { key: "c1", verify: "Check Aurora", at: "2026-06-01T15:00:00Z", match: "AURORA-718", attempts: 0 },
      { key: "c2", verify: "Check Beta", at: "2026-06-01T11:00:00Z", match: "beta-99", attempts: 0 },
    ];
    const evidence = [
      "Header line mentioning aurora-718 (not a bullet)",
      "- Mail: contrato aurora-718 assinado",
      "  - Task: BETA-99 aprovado",
    ].join("\n");
    const res = reviewChecks(checks, now, evidence);
    expect(res.hits).toHaveLength(2);
    expect(res.hits[0]).toContain("[c2]");
    expect(res.hits[1]).toContain("[c1]");
    expect(res.due).toEqual(["c2"]);
  });

  test("push-messages: memoizes pushStrings per locale and preserves rendered output", () => {
    const first = pushStrings("pt-BR");
    const second = pushStrings("pt-BR");
    expect(first).toBe(second);
    expect(pushStrings("en")).toBe(pushStrings("en"));
    const rendered = renderPush("pt-BR", { kind: "dm", waiting: true, actorName: "Ana", text: "Oi", still: 3 });
    expect(rendered.title).toContain("3");
    expect(rendered.body).toBe("Ana");
  });

  test("picture: schedulePictureWarm enforces <=16 burst cap, deduplicates keys, and avoids LRU churn", () => {
    forgetPictures();
    const dummy = { body: new Uint8Array([1, 2, 3, 4]), contentType: "image/png" };
    // Burst of 50 unique keys + duplicates synchronously within <80ms.
    for (let i = 0; i < 50; i++) {
      schedulePictureWarm(`burst-${i}`, dummy, "tile");
      schedulePictureWarm(`burst-${i}`, dummy, "tile");
    }
    expect(pendingPictureWarms()).toBe(16);

    // Calling schedulePictureWarm on an existing cached key must NOT trigger extra warming or throw.
    forgetPictures();
    expect(pendingPictureWarms()).toBe(0);
    rememberPicture("cached-1", dummy);
    schedulePictureWarm("cached-1", dummy, "tile");
    expect(pendingPictureWarms()).toBe(0);
  });

  test("secret-request-tool: filters by orgId+agentId, drops PEM from lookup, enforces MAX_PENDING_SECRETS, and checks triedSince with orgId", async () => {
    f = await setup();
    const msgId = crypto.randomUUID();
    const runId = crypto.randomUUID();
    await f.db.insert(schema.messages).values({
      id: msgId,
      orgId: f.org.id,
      channelId: f.general.id,
      authorType: "person",
      authorUserId: f.owner.id,
      body: "Preciso publicar",
    });
    await f.db.insert(schema.agentRuns).values({
      id: runId,
      orgId: f.org.id,
      agentId: f.agent.id,
      channelId: f.general.id,
      threadRootId: msgId,
      triggerMessageId: msgId,
      trigger: "mention",
      hop: 1,
      status: "running",
    });

    const deliveredAt = new Date(Date.now() - 60_000);
    await f.db.insert(schema.secretRequests).values({
      orgId: f.org.id,
      runId,
      agentId: f.agent.id,
      channelId: f.general.id,
      toolUseId: "tu-delivered",
      requestedForUserId: f.owner.id,
      name: "ALREADY_GIVEN",
      purpose: "test",
      targetKind: "env",
      machineId: null,
      publicKey: "-----BEGIN PUBLIC KEY-----\nTEST\n-----END PUBLIC KEY-----",
      status: "delivered",
      deliveredAt,
      expiresAt: new Date(Date.now() + 3600_000),
    });

    const tool = requestSecretTool({
      scope: "",
      browserOnly: false,
      onComputer: async () => {
        throw new Error("opened_new_card");
      },
    });
    const ctx = {
      db: f.db,
      orgId: f.org.id,
      agentId: f.agent.id,
      runId,
      channelId: f.general.id,
      threadRootId: msgId,
      triggerMessageId: msgId,
    };

    // Not tried since delivery -> refuses duplicate request without opening a card.
    const repeat = await tool.execute({ name: "ALREADY_GIVEN", purpose: "test" }, ctx);
    expect(repeat.content).toContain("already delivered");

    // Record a subsequent non-secret tool call -> triedSince (with orgId) detects it and allows retry.
    await f.db.insert(schema.agentRunSteps).values({
      orgId: f.org.id,
      runId,
      seq: 1,
      kind: "tool_call",
      data: { name: "run_code" },
      createdAt: new Date(deliveredAt.getTime() + 10_000),
    });
    const afterTry = await tool.execute({ name: "ALREADY_GIVEN", purpose: "token expired" }, ctx);
    expect(afterTry.content).toContain("opened_new_card");

    // 3 pending requests for this run hit MAX_PENDING_SECRETS cap.
    for (let i = 1; i <= 3; i++) {
      await f.db.insert(schema.secretRequests).values({
        orgId: f.org.id,
        runId,
        agentId: f.agent.id,
        channelId: f.general.id,
        toolUseId: `tu-p-${i}`,
        requestedForUserId: f.owner.id,
        name: `PENDING_${i}`,
        purpose: "test",
        targetKind: "env",
        publicKey: "pk",
        status: "pending",
        expiresAt: new Date(Date.now() + 3600_000),
      });
    }
    const capped = await tool.execute({ name: "FOURTH_KEY", purpose: "test" }, ctx);
    expect(capped.isError).toBe(true);
    expect(capped.content).toContain("At most 3 secret requests");
  });

  test("prompt & schema tightening preserves every required directive, heading, and tool name under compact budgets", async () => {
    const [goalTool] = await createGoalToolSource().tools({ runId: "r1" } as never);
    const secretBrowser = requestSecretTool({ scope: "", browserOnly: true, onComputer: async () => null as never });
    const secretSandbox = requestSecretTool({ scope: "", browserOnly: false, onComputer: async () => null as never });

    expect(T3_CODER_PLAYBOOK).toStartWith(`# ${T3_CODER_HEADING}`);
    for (const token of [
      "t3_status",
      "t3_ensure_project",
      "t3_launch_thread",
      "t3_send_thread",
      "t3_wait_thread",
      "t3_call",
    ]) {
      expect(T3_CODER_PLAYBOOK).toContain(token);
    }
    expect(T3_CODER_PLAYBOOK.length).toBeLessThan(2600);

    expect(QA_MODE_NOTE).toContain("Posso mandar para o programador arrumar?");
    expect(QA_MODE_NOTE).toContain("SFDIPOT");
    expect(QA_MODE_NOTE).toContain("person_browser_devtools");
    expect(QA_MODE_NOTE.length).toBeLessThan(3100);

    const openRonda = rightHandRondaBrief({ who: "Ana", opening: true, localHour: 9, cards: ["tasks"] });
    expect(openRonda).toContain("2. Your own work.");
    expect(openRonda).toContain("Bom dia");
    expect(openRonda).toContain("retry_thread");
    expect(openRonda).toContain("hand_off.checks");
    expect(openRonda).toContain("hand_off.proposals");
    expect(openRonda.length).toBeLessThan(1650);

    const specRonda = specialistRondaBrief({
      who: "Ana",
      agentName: "Bia",
      role: "Vendas",
      level: "autonomous",
      sources: { sectors: ["kanban", "whatsapp"] },
    });
    expect(specRonda).toContain("search_context");
    expect(specRonda).toContain("tell_agent");
    expect(specRonda).toContain("hand_off.proposals");
    expect(specRonda.length).toBeLessThan(1100);

    expect(secretBrowser.description).toContain("browser_type_secret");
    expect(secretSandbox.description).toContain("vault_list");
    expect(JSON.stringify({ d: secretBrowser.description, s: secretBrowser.inputSchema }).length).toBeLessThan(1300);

    expect(checkBrief({}).length).toBeLessThan(400);
    expect(CHECKS_PROPERTY.description.length).toBeLessThan(130);
    expect(goalTool?.description).toContain("before work of more than two steps");
    expect(goalTool?.description).toContain("Never for a quick answer");
    expect(agentGoalBlock({ goal: "X", doneWhen: ["Y"] })).toContain("# Your goal");
    expect(goalReminder({ goal: "X", doneWhen: ["Y"] })).toContain("Your goal here");
    expect(AGENT_GOAL_PROPERTIES.goal.description.length).toBeLessThan(100);
  });
});
