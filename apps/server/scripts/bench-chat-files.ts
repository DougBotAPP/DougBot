// Benchmark for chat file operations on the real DougBot server stack:
// 1. Preview a photo (right after upload, cold no-RAM-cache, warm)
// 2. Attach 4 files (4 concurrent uploads + attach to chat message)
// 3. List chat files (GET /organizations/:orgId/artifacts?channelId=:channelId cold & warm)
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import * as adaptersPkg from "@dougbot/adapters";
import { loadConfig } from "@dougbot/config";
import { ensureMessagePartitions, queryTotals } from "@dougbot/db";
import { createTestDatabase } from "@dougbot/db/testing";
import * as enginePkg from "@dougbot/engine";
import { PROVIDER_IDS } from "@dougbot/providers";
import type { PGlite, QueryOptions, Transaction } from "@electric-sql/pglite";
import { createApp } from "../src/app";
import { createAuth } from "../src/auth";
import { buildEngine } from "../src/engine";
import { createLogger } from "../src/logger";
import { applyBootSwitches } from "../src/start";

const ORIGIN = "http://localhost:3000";

function takeTurns(pg: PGlite) {
  const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve));
  let last: Promise<unknown> = Promise.resolve();
  let started = false;
  pg.waitReady.then(
    () => {
      started = true;
    },
    () => undefined,
  );
  const inTurn = <T>(work: () => Promise<T>): Promise<T> => {
    if (!started) return work();
    const run = last.then(nextTurn).then(work);
    last = run.catch(() => undefined);
    return run;
  };
  const query = pg.query.bind(pg);
  const exec = pg.exec.bind(pg);
  const transaction = pg.transaction.bind(pg);
  Object.assign(pg, {
    query: <T>(q: string, p?: unknown[], o?: QueryOptions) => inTurn(() => query<T>(q, p, o)),
    exec: (q: string, o?: QueryOptions) => inTurn(() => exec(q, o)),
    transaction: <T>(callback: (tx: Transaction) => Promise<T>) =>
      inTurn(() =>
        transaction((tx) =>
          callback(
            Object.create(tx, {
              query: {
                value: <R>(q: string, p?: unknown[], o?: QueryOptions) => nextTurn().then(() => tx.query<R>(q, p, o)),
              },
              exec: { value: (q: string, o?: QueryOptions) => nextTurn().then(() => tx.exec(q, o)) },
            }) as Transaction,
          ),
        ),
      ),
  });
}

function makeTestPhoto(w: number, h: number) {
  const raw = Buffer.alloc((w * 3 + 1) * h);
  let seed = 1234567;
  for (let y = 0; y < h; y++) {
    const row = y * (w * 3 + 1);
    raw[row] = 0;
    for (let x = 0; x < w; x++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      const p = row + 1 + x * 3;
      raw[p] = ((x * 255) / w) ^ ((seed >>> 26) & 31);
      raw[p + 1] = ((y * 255) / h) ^ ((seed >>> 20) & 31);
      raw[p + 2] = (((x + y) * 127) / (w + h)) ^ ((seed >>> 14) & 31);
    }
  }
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const t = Buffer.from(type);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(Bun.hash.crc32(Buffer.concat([t, data])) >>> 0, 0);
    return Buffer.concat([len, t, data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw, { level: 1 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

function median(xs: number[]) {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)] ?? 0;
}

const filesDir = await mkdtemp(join(tmpdir(), "doug-chat-files-bench-"));
const { db, close, pglite } = await createTestDatabase();
if (pglite) takeTurns(pglite);
await ensureMessagePartitions(db);

try {
  const config = loadConfig({
    NODE_ENV: "production",
    DATABASE_URL: "pglite:///bench",
    DOUGBOT_SECRET: "bench-secret-".padEnd(48, "x"),
    PUBLIC_URL: ORIGIN,
    ROUTER_ENABLED: "false",
    FEEDBACK_RELAY: "false",
    WALLET_RELAY_URL: "off",
    COMPOSIO_RELAY_URL: "off",
    PUSH_SENDER: "off",
    TELEMETRY: "off",
    SERVER_UPDATE_CHECK: "off",
    SERVER_BROWSER: "off",
    LOG_LEVEL: "error",
  });
  const log = createLogger("error");
  const keyWrapper = enginePkg.createLocalKeyWrapper(config.DOUGBOT_SECRET);
  const platformBlobs = adaptersPkg.createDiskBlobStore(filesDir);
  const adapters = {
    search: adaptersPkg.createPostgresSearchResolver(db),
    pubsub: adaptersPkg.createMemoryPubSub(),
    presence: adaptersPkg.createMemoryPresence(),
    rateLimiter: adaptersPkg.createMemoryRateLimiter(),
    keyWrapper,
    legacyKeyWrappers: [],
    platformCredentials: adaptersPkg.noPlatformCredentials,
    email: adaptersPkg.createFakeEmailSender(),
    platformBlobs,
    push: adaptersPkg.createFakePushSender(),
    webPush: adaptersPkg.createFakeWebPushSender(),
    liveActivities: null,
    databases: null,
    humanCheck: null,
    gifs: null,
    whatsapp: null,
    meeting: null,
    approvalPortal: enginePkg.createWorkspacePortals({
      db,
      own: (orgId) =>
        enginePkg.createEmbeddedApprovalPortal({
          db,
          blobs: platformBlobs,
          publicUrl: config.PUBLIC_URL,
          secret: config.DOUGBOT_SECRET,
          orgId,
        }),
    }),
    approvalPortalEmbedded: true,
    zimMedia: null,
    walletRelay: null,
  };
  const fakeProvider = {
    id: "anthropic" as const,
    async stream() {
      return {
        text: "ok",
        content: [{ type: "text" as const, text: "ok" }],
        model: "m",
        stopReason: "end_turn" as const,
        usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
      };
    },
  };
  const engine = buildEngine({
    db,
    config,
    adapters,
    modelProviders: Object.fromEntries(PROVIDER_IDS.map((id) => [id, fakeProvider])),
    judge: enginePkg.createFakeJudge(),
    schedules: enginePkg.createFakeScheduleReader({}),
    routerQuietMs: 0,
    log,
  });
  enginePkg.enableCaches();
  enginePkg.shareCacheInvalidations(adapters.pubsub);
  applyBootSwitches(config);

  const auth = createAuth({
    db,
    config,
    log,
    emailDelivers: adapters.email.delivers,
    rateLimiter: adapters.rateLimiter,
    humanCheck: adapters.humanCheck,
    pubsub: adapters.pubsub,
  });
  const app = createApp({
    edition: "selfhost",
    version: "bench",
    modules: [],
    client: null,
    draining: () => false,
    pingDatabase: async () => {},
    services: {
      db,
      auth,
      config,
      adapters,
      firecrawlLocal: null,
      extras: {
        embed: engine.gateway.embed,
        storage: engine.storage,
        artifacts: engine.artifacts,
        context: engine.context,
        sandbox: engine.sandbox,
        browserLive: engine.browserLive,
        streams: engine.streams,
        router: engine.router,
        jevKey: engine.jevKey,
        githubApp: engine.githubApp,
        speech: engine.speech,
        voice: engine.voice,
        liveVoice: engine.liveVoice,
        house: engine.house,
        wallet: engine.wallet,
        walletRelayServices: engine.walletRelayServices,
        fixedIp: engine.fixedIp,
        phone: engine.phone,
        meetings: engine.meetings,
        meetingsHub: engine.meetingsHub,
        videoReviews: engine.videoReviews,
        whatsappAgent: engine.whatsappAgent,
        gitProxy: engine.gitProxy,
        live: engine.live,
        liveDeps: engine.liveDeps,
      },
    },
    log,
  });

  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (r) => app.fetch(r) });
  const baseUrl = `http://127.0.0.1:${server.port}`;

  // Sign up owner & create org + realistic channels + files
  const signUpRes = await auth.api.signUpEmail({
    body: { email: "owner@bench.example", password: "correct horse battery staple", name: "Owner" },
    headers: new Headers({ origin: ORIGIN }),
    asResponse: true,
  });
  const cookie = (signUpRes.headers.getSetCookie?.() ?? []).map((c) => c.split(";")[0]).join("; ");
  const apiFetch = (path: string, init: RequestInit = {}) => {
    const h = new Headers(init.headers);
    h.set("cookie", cookie);
    h.set("origin", ORIGIN);
    return fetch(`${baseUrl}${path}`, { ...init, headers: h });
  };
  const orgRes = await apiFetch("/api/app/organizations", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "BenchOrg" }),
  });
  const { organization, generalChannelId } = (await orgRes.json()) as {
    organization: { id: string };
    generalChannelId: string;
  };
  const orgId = organization.id;
  const orgBase = `/api/app/organizations/${orgId}`;

  // Create 15 channels & 60 artifacts across channels (30 in generalChannelId) to simulate a real workspace
  const runBatched = async <T, R>(
    items: readonly T[],
    concurrency: number,
    fn: (item: T) => Promise<R>,
  ): Promise<R[]> => {
    const out = new Array<R>(items.length);
    let cursor = 0;
    await Promise.all(
      Array.from({ length: Math.min(concurrency, items.length) }, async () => {
        while (cursor < items.length) {
          const idx = cursor++;
          out[idx] = await fn(items[idx] as T);
        }
      }),
    );
    return out;
  };
  const otherChannels = await runBatched(
    Array.from({ length: 15 }, (_, i) => i),
    6,
    async (i) => {
      const cr = await apiFetch(`${orgBase}/channels`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: `chan-${i}`, visibility: i % 2 === 0 ? "public" : "private" }),
      });
      const { id } = (await cr.json()) as { id: string };
      return id;
    },
  );
  const smallPayload = new Uint8Array(8 * 1024).fill(65);
  const uploadOne = async (name: string, bytes: Uint8Array, type: string, channelId: string) => {
    const form = new FormData();
    form.set("file", new File([bytes], name, { type }));
    form.set("channelId", channelId);
    const r = await apiFetch(`${orgBase}/artifacts/files`, { method: "POST", body: form });
    if (!r.ok) throw new Error(`upload failed: ${r.status} ${await r.text()}`);
    return (await r.json()) as { id: string; version: number };
  };
  await runBatched(
    Array.from({ length: 30 }, (_, i) => i),
    6,
    (i) => uploadOne(`doc-${i}.txt`, smallPayload, "text/plain", generalChannelId),
  );
  await runBatched(
    Array.from({ length: 30 }, (_, i) => i),
    6,
    (i) => {
      const ch = otherChannels[i % otherChannels.length] ?? generalChannelId;
      return uploadOne(`other-${i}.txt`, smallPayload, "text/plain", ch);
    },
  );

  // Prepare realistic test photo (2400x1600 JPEG + 1600x1200 JPEG)
  const pngRaw = makeTestPhoto(2400, 1600);
  const photoJpg = await new Bun.Image(pngRaw, { maxPixels: 50_000_000 }).jpeg({ quality: 88 }).bytes();
  const photoSmallJpg = await new Bun.Image(pngRaw, { maxPixels: 50_000_000 })
    .resize(1600, 1200, { fit: "inside" })
    .jpeg({ quality: 85 })
    .bytes();
  console.log(
    `Test photo 2400x1600 JPEG: ${(photoJpg.length / 1024).toFixed(0)} KB, PNG: ${(pngRaw.length / 1024).toFixed(0)} KB`,
  );

  // ── 1. Preview a photo ─────────────────────────────────────────────────────
  const previewTileCold: number[] = [];
  const previewViewCold: number[] = [];
  const previewViewSidecar: number[] = [];
  const previewTileWarm: number[] = [];
  const previewViewWarm: number[] = [];
  const previewAfterUploadTile: number[] = [];
  const previewTileQueries: number[] = [];
  for (let i = 0; i < 5; i++) {
    const uploaded = await uploadOne(`photo-${i}.jpg`, photoJpg, "image/jpeg", generalChannelId);
    // Immediately preview tile (right after upload, as chat UI does)
    const tUp = performance.now();
    const rUp = await apiFetch(`${orgBase}/artifacts/${uploaded.id}/picture?size=tile&version=1`);
    await rUp.arrayBuffer();
    previewAfterUploadTile.push(performance.now() - tUp);

    // Cold preview (RAM cache cleared, sidecar on disk) - tile
    enginePkg.forgetPictures();
    const q0 = queryTotals.count;
    const t0 = performance.now();
    const r0 = await apiFetch(`${orgBase}/artifacts/${uploaded.id}/picture?size=tile&version=1`);
    await r0.arrayBuffer();
    previewTileCold.push(performance.now() - t0);
    previewTileQueries.push(queryTotals.count - q0);

    // Warm preview - tile
    const t1 = performance.now();
    const r1 = await apiFetch(`${orgBase}/artifacts/${uploaded.id}/picture?size=tile&version=1`);
    await r1.arrayBuffer();
    previewTileWarm.push(performance.now() - t1);

    // Cold preview (never rendered before: no RAM, no sidecar) - view 2048
    enginePkg.forgetPictures();
    const t2 = performance.now();
    const r2 = await apiFetch(`${orgBase}/artifacts/${uploaded.id}/picture?size=view&version=1`);
    await r2.arrayBuffer();
    previewViewCold.push(performance.now() - t2);

    // Let fire-and-forget sidecar write settle, then clear RAM cache to test cold-from-sidecar
    await Bun.sleep(15);
    enginePkg.forgetPictures();
    const t2s = performance.now();
    const r2s = await apiFetch(`${orgBase}/artifacts/${uploaded.id}/picture?size=view&version=1`);
    await r2s.arrayBuffer();
    previewViewSidecar.push(performance.now() - t2s);

    // Warm preview - view
    const t3 = performance.now();
    const r3 = await apiFetch(`${orgBase}/artifacts/${uploaded.id}/picture?size=view&version=1`);
    await r3.arrayBuffer();
    previewViewWarm.push(performance.now() - t3);
  }

  // ── 2. Attach 4 files (upload 4 files + post message with 4 attachments) ───
  const attach4UploadTimes: number[] = [];
  const attach4UploadQueries: number[] = [];
  const attach4PostTimes: number[] = [];
  const attach4PostQueries: number[] = [];
  const attach4TotalTimes: number[] = [];
  const f1 = new Uint8Array(64 * 1024).fill(66);
  const f2 = new Uint8Array(128 * 1024).fill(67);
  const f3 = photoSmallJpg;
  const f4 = new Uint8Array(32 * 1024).fill(68);
  const probeBatch = await apiFetch(`${orgBase}/artifacts/files/batch`, { method: "POST", body: new FormData() });
  const supportsBatch = probeBatch.status !== 404 && probeBatch.status !== 415;
  const uploadBatchOrParallel = async (
    items: { name: string; bytes: Uint8Array; type: string }[],
    channelId: string,
  ): Promise<{ id: string; version: number }[]> => {
    if (!supportsBatch) {
      return Promise.all(items.map((item) => uploadOne(item.name, item.bytes, item.type, channelId)));
    }
    const form = new FormData();
    for (const item of items) form.append("file", new File([item.bytes], item.name, { type: item.type }));
    form.set("channelId", channelId);
    const r = await apiFetch(`${orgBase}/artifacts/files/batch`, { method: "POST", body: form });
    if (!r.ok) throw new Error(`batch upload failed: ${r.status} ${await r.text()}`);
    return ((await r.json()) as { artifacts: { id: string; version: number }[] }).artifacts;
  };
  // Let any background warm timers from section 1 finish before timing section 2.
  await Bun.sleep(150);
  for (let i = 0; i < 7; i++) {
    const q0 = queryTotals.count;
    const t0 = performance.now();
    const uploaded = await uploadBatchOrParallel(
      [
        { name: `report-${i}.pdf`, bytes: f1, type: "application/pdf" },
        { name: `notes-${i}.txt`, bytes: f2, type: "text/plain" },
        { name: `shot-${i}.jpg`, bytes: f3, type: "image/jpeg" },
        { name: `data-${i}.json`, bytes: f4, type: "application/json" },
      ],
      generalChannelId,
    );
    const tUp = performance.now() - t0;
    const qUp = queryTotals.count - q0;
    const qPost0 = queryTotals.count;
    const tPost0 = performance.now();
    const postRes = await apiFetch(`${orgBase}/channels/${generalChannelId}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ body: `Files batch ${i}`, attachments: uploaded.map((u) => u.id) }),
    });
    if (!postRes.ok) throw new Error(`post failed: ${postRes.status} ${await postRes.text()}`);
    await postRes.json();
    const tPost = performance.now() - tPost0;
    const qPost = queryTotals.count - qPost0;
    if (i >= 2) {
      attach4UploadTimes.push(tUp);
      attach4UploadQueries.push(qUp);
      attach4PostTimes.push(tPost);
      attach4PostQueries.push(qPost);
      attach4TotalTimes.push(tUp + tPost);
    }
    // Let background warm timer settle between independent user sends.
    await Bun.sleep(120);
  }

  // ── 3. List chat files ─────────────────────────────────────────────────────
  const listColdTimes: number[] = [];
  const listColdQueries: number[] = [];
  const listWarmTimes: number[] = [];
  const listWarmQueries: number[] = [];
  for (let i = 0; i < 10; i++) {
    // Cold read-cache miss (after upload, engine caches warm)
    await uploadOne(`list-trigger-${i}.txt`, smallPayload, "text/plain", generalChannelId);
    const q0 = queryTotals.count;
    const t0 = performance.now();
    const r0 = await apiFetch(`${orgBase}/artifacts?channelId=${generalChannelId}`);
    if (!r0.ok) throw new Error(`list failed: ${r0.status}`);
    await r0.json();
    const dt0 = performance.now() - t0;
    const dq0 = queryTotals.count - q0;

    // Warm: exact same query again
    const q1 = queryTotals.count;
    const t1 = performance.now();
    const r1 = await apiFetch(`${orgBase}/artifacts?channelId=${generalChannelId}`);
    await r1.json();
    const dt1 = performance.now() - t1;
    const dq1 = queryTotals.count - q1;

    if (i >= 2) {
      listColdTimes.push(dt0);
      listColdQueries.push(dq0);
      listWarmTimes.push(dt1);
      listWarmQueries.push(dq1);
    }
  }

  console.log("\n=== CHAT FILES BENCHMARK RESULTS (median) ===");
  console.log(`1. Preview a photo (tile, right after upload):  ${median(previewAfterUploadTile).toFixed(2)} ms`);
  console.log(
    `   Preview a photo (tile, cold from sidecar):   ${median(previewTileCold).toFixed(2)} ms (${median(previewTileQueries)} SQL queries)`,
  );
  console.log(`   Preview a photo (tile, warm RAM):            ${median(previewTileWarm).toFixed(2)} ms`);
  console.log(`   Preview a photo (view 2048, cold encode):    ${median(previewViewCold).toFixed(2)} ms`);
  console.log(`   Preview a photo (view 2048, cold sidecar):   ${median(previewViewSidecar).toFixed(2)} ms`);
  console.log(`   Preview a photo (view 2048, warm RAM):       ${median(previewViewWarm).toFixed(2)} ms`);
  console.log(
    `2. Attach 4 files (upload 4 files):             ${median(attach4UploadTimes).toFixed(2)} ms (${median(attach4UploadQueries)} SQL queries)`,
  );
  console.log(
    `   Attach 4 files (post message w/ 4 refs):     ${median(attach4PostTimes).toFixed(2)} ms (${median(attach4PostQueries)} SQL queries)`,
  );
  console.log(`   Attach 4 files (total upload + post):        ${median(attach4TotalTimes).toFixed(2)} ms`);
  console.log(
    `3. List chat files (cold after upload):         ${median(listColdTimes).toFixed(2)} ms (${median(listColdQueries)} SQL queries)`,
  );
  console.log(
    `   List chat files (warm):                      ${median(listWarmTimes).toFixed(2)} ms (${median(listWarmQueries)} SQL queries)`,
  );

  server.stop(true);
} finally {
  await close();
  await rm(filesDir, { recursive: true, force: true });
}
