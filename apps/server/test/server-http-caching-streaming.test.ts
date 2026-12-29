import { afterEach, describe, expect, test } from "bun:test";
import { createECDH, createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { APP_LIBRARY_FILES } from "@dougbot/client/lib/local-app-libs";
import { eq, schema } from "@dougbot/db";
import { createTestDatabase } from "@dougbot/db/testing";
import { dougTeamTexts, sealHouseBundle } from "@dougbot/engine";
import { OpenAPIHono } from "@hono/zod-openapi";
import { registerAppLinks } from "../src/app-links";
import { appLibrary, threeFiles } from "../src/apps-site/libs";
import { matchesIfNoneMatch } from "../src/http/etag";
import { readStreamedUpload, readStreamedUploadBatch, UploadTooLarge } from "../src/http/multipart-stream";
import { createLogger } from "../src/logger";
import { issueSocketTicket, redeemSocketTicket, SOCKET_TICKET_MS } from "../src/realtime/socket-ticket";
import { registerHealth, workerHealth } from "../src/routes/health";
import { loadSourceOffer } from "../src/source-offer";
import { prepareTempDir, STALE_TEMP_MS } from "../src/temp-dir";
import { browser, createTestServer, seedOrg, signUp, type TestServer } from "./harness";
import { createWalletRelayPair, type WalletRelayPair } from "./wallet-relay-harness";

const sha256Of = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

function streamMultipart(raw: Uint8Array, boundary: string, cuts: number[]) {
  const chunks: Uint8Array[] = [];
  let pos = 0;
  for (const cut of cuts) {
    if (cut > pos && cut <= raw.length) {
      chunks.push(raw.subarray(pos, cut));
      pos = cut;
    }
  }
  if (pos < raw.length) chunks.push(raw.subarray(pos));
  let idx = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (idx >= chunks.length) return controller.close();
      const next = chunks[idx++];
      if (next) controller.enqueue(next);
    },
  });
  return new Request("http://local/upload", {
    method: "POST",
    headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
    body,
  });
}

describe("matchesIfNoneMatch", () => {
  test("matches strong, weak, comma-separated, and wildcard ETags", () => {
    expect(matchesIfNoneMatch(undefined, '"abc"')).toBe(false);
    expect(matchesIfNoneMatch('"abc"', '"abc"')).toBe(true);
    expect(matchesIfNoneMatch('W/"abc"', '"abc"')).toBe(true);
    expect(matchesIfNoneMatch('"abc"', 'W/"abc"')).toBe(true);
    expect(matchesIfNoneMatch('"x", W/"abc", "y"', '"abc"')).toBe(true);
    expect(matchesIfNoneMatch("*", '"abc"')).toBe(true);
    expect(matchesIfNoneMatch('"other"', '"abc"')).toBe(false);
  });
});

describe("multipart-stream zero-copy seam scanner", () => {
  test("splits across every single byte offset 1..delimiter.length-1 with exact SHA-256 parity", async () => {
    const boundary = "DougSeamBoundary0123456789";
    const delimiter = `\r\n--${boundary}`;
    const payload = new Uint8Array(4096);
    for (let i = 0; i < payload.length; i++) payload[i] = (i * 73 + 19) & 0xff;
    // Embed partial delimiter prefixes inside the file body so false starts are exercised.
    payload.set(Buffer.from("\r\n--DougSeam"), 128);
    payload.set(Buffer.from("\r\n--DougSeamBoundary012345678"), 2048);
    const expectedHash = sha256Of(payload);

    const head = Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="note"\r\n\r\nhello-world${delimiter}\r\nContent-Disposition: form-data; name="file"; filename="sample.bin"\r\nContent-Type: application/octet-stream\r\n\r\n`,
    );
    const tail = Buffer.from(
      `${delimiter}\r\nContent-Disposition: form-data; name="after"\r\n\r\ndone${delimiter}--\r\n`,
    );
    const raw = Buffer.concat([head, payload, tail]);
    const delimOffset = head.length + payload.length;

    for (let split = 1; split < delimiter.length; split++) {
      // Also split inside the embedded false prefix and across the real closing delimiter.
      const cuts = [head.length + 132, head.length + 2060, delimOffset + split];
      for (const inMemoryMaxBytes of [0, payload.length + 1024]) {
        const upload = await readStreamedUpload(streamMultipart(raw, boundary, cuts), {
          maxFileBytes: payload.length + 1024,
          fieldBytes: 1024,
          inMemoryMaxBytes,
        });
        try {
          expect(upload.fields).toEqual({ note: "hello-world", after: "done" });
          expect(upload.file?.size).toBe(payload.length);
          expect(upload.file?.sha256).toBe(expectedHash);
          const got =
            upload.file && "bytes" in upload.file
              ? upload.file.bytes
              : new Uint8Array(await Bun.file((upload.file as { path: string }).path).arrayBuffer());
          expect(got).toEqual(payload);
        } finally {
          await upload.discard();
        }
      }
    }
  });

  test("streams multi-megabyte files across HEAD_BYTES and DISK_FLUSH_BYTES with exact SHA-256", async () => {
    const boundary = "LargeFileBoundary9876";
    const size = 2 * 1024 * 1024 + 33_333;
    const payload = new Uint8Array(size);
    for (let i = 0; i < size; i++) payload[i] = (i * 17 + (i >> 8)) & 0xff;
    const expectedHash = sha256Of(payload);
    const head = Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="large.bin"\r\nContent-Type: application/octet-stream\r\n\r\n`,
    );
    const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
    const raw = Buffer.concat([head, payload, tail]);

    // 19 KiB chunks (misaligned with both 1 MiB head and 1 MiB disk flush thresholds).
    const cuts: number[] = [];
    for (let p = 19_456; p < raw.length; p += 19_456) cuts.push(p);

    const upload = await readStreamedUploadBatch(streamMultipart(raw, boundary, cuts), {
      maxFileBytes: size + 1024,
      maxTotalBytes: size + 1024,
      maxFiles: 2,
      fieldBytes: 4096,
      inMemoryMaxBytes: 0,
    });
    try {
      expect(upload.files).toHaveLength(1);
      const file = upload.files[0];
      expect(file?.size).toBe(size);
      expect(file?.sha256).toBe(expectedHash);
      expect(file?.head).toEqual(payload.subarray(0, 1024 * 1024));
      if (!file || !("path" in file) || !file.path) throw new Error("expected disk spooled file");
      const onDisk = new Uint8Array(await Bun.file(file.path).arrayBuffer());
      expect(onDisk).toEqual(payload);
    } finally {
      await upload.discard();
    }
  });

  test("truncated stream overflowing maxFileBytes inside seam throws UploadTooLarge", async () => {
    const boundary = "TruncBound";
    const head = Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="cut.bin"\r\n\r\n`,
    );
    const body = Buffer.alloc(105, 0x61);
    const raw = Buffer.concat([head, body]);
    await expect(
      readStreamedUpload(streamMultipart(raw, boundary, [head.length + 50]), {
        maxFileBytes: 100,
        fieldBytes: 100,
      }),
    ).rejects.toBeInstanceOf(UploadTooLarge);
  });
});

describe("socket-ticket sweep throttling", () => {
  test("throttles expired ws-ticket DELETE to once per SOCKET_TICKET_MS per DB while still refusing expired tickets", async () => {
    const { db, close } = await createTestDatabase();
    try {
      const pg = (db as unknown as { $client: { query: (sql: string, ...a: unknown[]) => Promise<unknown> } }).$client;
      const origQuery = pg.query.bind(pg);
      let deletes = 0;
      pg.query = (sql: string, ...a: unknown[]) => {
        if (/delete from "verifications"/i.test(sql) && /like/i.test(sql)) deletes++;
        return origQuery(sql, ...a);
      };

      const t0 = 1_700_000_000_000;
      const orgId = "00000000-0000-4000-8000-000000000001";
      const first = await issueSocketTicket(db, { sessionToken: "tok-0", orgId }, t0);
      for (let i = 1; i < 10; i++) {
        await issueSocketTicket(db, { sessionToken: `tok-${i}`, orgId }, t0 + i * 1000);
      }
      expect(deletes).toBe(1);

      // Even before the next sweep runs, redeeming an expired ticket is still rejected.
      expect(await redeemSocketTicket(db, first, orgId, t0 + SOCKET_TICKET_MS + 1)).toBeNull();

      // Once SOCKET_TICKET_MS has elapsed, the next issue triggers one sweep again.
      await issueSocketTicket(db, { sessionToken: "tok-later", orgId }, t0 + SOCKET_TICKET_MS);
      expect(deletes).toBe(2);
      pg.query = origQuery;
    } finally {
      await close();
    }
  });
});

describe("apps-site/libs zstd, ETag 304, and memoized sync parity", () => {
  test("memoizes default threeFiles() and supports zstd, gzip, q=0, and 304", async () => {
    const first = threeFiles();
    const second = threeFiles();
    expect(second).toBe(first);

    const zstdRes = appLibrary(APP_LIBRARY_FILES.chartGlobal, "gzip, zstd");
    expect(zstdRes?.status).toBe(200);
    expect(zstdRes?.headers.get("content-encoding")).toBe("zstd");
    const zstdEtag = zstdRes?.headers.get("etag");
    expect(zstdEtag).toBeString();
    const zstdRaw = new Uint8Array(await (zstdRes as Response).arrayBuffer());
    const plainRes = appLibrary(APP_LIBRARY_FILES.chartGlobal, null);
    const plainText = await (plainRes as Response).text();
    expect(new TextDecoder().decode(Bun.zstdDecompressSync(zstdRaw))).toBe(plainText);

    const notMod = appLibrary(APP_LIBRARY_FILES.chartGlobal, "gzip, zstd", zstdEtag);
    expect(notMod?.status).toBe(304);
    expect(notMod?.headers.get("etag")).toBe(zstdEtag);

    const gzipOnly = appLibrary(APP_LIBRARY_FILES.chartGlobal, "zstd;q=0, gzip");
    expect(gzipOnly?.status).toBe(200);
    expect(gzipOnly?.headers.get("content-encoding")).toBe("gzip");
    expect(gzipOnly?.headers.get("etag")).not.toBe(zstdEtag);
  });
});

describe("source-offer streaming SHA-256", () => {
  test("verifies multi-chunk (> 256 KiB) and empty archives and rejects corrupt hashes", () => {
    const dir = mkdtempSync(join(tmpdir(), "dougbot-offer-stream-"));
    try {
      const commit = "b".repeat(40);
      const file = `dougbot-source-${commit.slice(0, 12)}.tar.gz`;
      const big = new Uint8Array(700 * 1024);
      for (let i = 0; i < big.length; i++) big[i] = (i * 29) & 0xff;
      const hash = sha256Of(big);
      writeFileSync(join(dir, file), big);
      writeFileSync(join(dir, "source-offer.json"), JSON.stringify({ commit, file, sha256: hash, bytes: big.length }));

      const cfg = {
        SOURCE_ARCHIVE: "on" as const,
        SOURCE_ARCHIVE_DIR: dir,
        DOUG_COMMIT: commit,
        PUBLIC_URL: "https://dougbot.test",
      };
      const offer = loadSourceOffer(cfg, createLogger("error"));
      expect(offer).toMatchObject({ commit, file, sha256: hash, bytes: big.length });

      // Corrupt 1 byte -> refused
      big[600_000] = (big[600_000] ?? 0) ^ 0xff;
      writeFileSync(join(dir, file), big);
      expect(loadSourceOffer(cfg, createLogger("error"))).toBeNull();

      // Empty file -> exact empty SHA-256
      const emptyHash = sha256Of(new Uint8Array(0));
      writeFileSync(join(dir, file), new Uint8Array(0));
      writeFileSync(join(dir, "source-offer.json"), JSON.stringify({ commit, file, sha256: emptyHash, bytes: 0 }));
      expect(loadSourceOffer(cfg, createLogger("error"))).toMatchObject({ sha256: emptyHash, bytes: 0 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("temp-dir bounded concurrent cleanup", () => {
  test("removes > 16 stale entries concurrently while keeping fresh and managed folders", async () => {
    const root = mkdtempSync(join(tmpdir(), "dougbot-temp-conc-"));
    try {
      const files = join(root, "files");
      const dir = join(files, ".tmp");
      mkdirSync(dir, { recursive: true });
      const old = new Date(Date.now() - STALE_TEMP_MS - 5_000);
      const expected: string[] = [];
      for (let i = 0; i < 40; i++) {
        const name = `dougbot-upload-a${String(i).padStart(5, "0")}`;
        const sub = join(dir, name);
        mkdirSync(sub);
        writeFileSync(join(sub, "file"), "x");
        utimesSync(sub, old, old);
        expected.push(name);
      }
      mkdirSync(join(dir, "dougbot-managed"));
      utimesSync(join(dir, "dougbot-managed"), old, old);
      mkdirSync(join(dir, "fresh-entry"));

      const res = await prepareTempDir(files, { dir });
      expect(res?.removed.sort()).toEqual(expected.sort());
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("health single-flight ping coalescing", () => {
  test("coalesces concurrent probes into one pingDatabase call with zero staleness on sequential probes", async () => {
    let pings = 0;
    let healthy = true;
    const pingDatabase = async () => {
      pings++;
      await Bun.sleep(15);
      if (!healthy) throw new Error("down");
    };

    const app = new OpenAPIHono();
    registerHealth(app, { version: "1.0.0", edition: "selfhost", modules: [], pingDatabase });
    const burst = await Promise.all(Array.from({ length: 25 }, () => app.request("/health")));
    expect(pings).toBe(1);
    for (const r of burst) expect(r.status).toBe(200);

    // Next sequential call immediately probes fresh state (zero staleness).
    healthy = false;
    const after = await app.request("/health");
    expect(pings).toBe(2);
    expect(after.status).toBe(503);

    // Same for workerHealth
    pings = 0;
    healthy = true;
    const wf = workerHealth({ version: "1.0.0", edition: "selfhost", modules: [], pingDatabase });
    const wBurst = await Promise.all(Array.from({ length: 15 }, () => wf(new Request("http://local/api/health"))));
    expect(pings).toBe(1);
    for (const r of wBurst) expect(r.status).toBe(200);
  });
});

describe("app-links static JSON ETag and 304", () => {
  test("returns ETag, Cache-Control, and 304 on conditional requests", async () => {
    const app = new OpenAPIHono();
    registerAppLinks(app, {
      APPLE_TEAM_ID: "TEAM123456",
      APPLE_APP_BUNDLE_ID: "app.dougbot",
      ANDROID_APP_PACKAGE: "app.dougbot",
      ANDROID_APP_CERT_SHA256: "AA:BB",
      PUBLIC_URL: "https://dougbot.app",
    } as Parameters<typeof registerAppLinks>[1]);

    for (const path of [
      "/.well-known/apple-app-site-association",
      "/apple-app-site-association",
      "/.well-known/assetlinks.json",
      "/oauth/client-metadata.json",
      "/oauth/local-client-metadata.json",
    ]) {
      const res = await app.request(path);
      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBe("public, max-age=3600");
      const etag = res.headers.get("etag");
      expect(etag).toBeString();
      const cached = await app.request(path, { headers: { "if-none-match": etag ?? "" } });
      expect(cached.status).toBe(304);
      expect(cached.headers.get("etag")).toBe(etag);
    }
  });
});

describe("HTTP routes: push, immutable media 304s, and craft/bundle 304", () => {
  let t: TestServer | null = null;
  let pair: WalletRelayPair | null = null;
  let tmp: string | null = null;

  afterEach(async () => {
    await t?.close();
    t = null;
    await pair?.close();
    pair = null;
    if (tmp) {
      rmSync(tmp, { recursive: true, force: true });
      tmp = null;
    }
  });

  function webSub(endpoint: string) {
    const ecdh = createECDH("prime256v1");
    ecdh.generateKeys();
    return {
      platform: "web" as const,
      endpoint,
      keys: { p256dh: ecdh.getPublicKey().toString("base64url"), auth: Buffer.alloc(16, 3).toString("base64url") },
      locale: "en",
    };
  }

  test("push/web caches with ETag/304 and push/devices supports both single-account and multi-account browsers", async () => {
    t = await createTestServer({ env: { ALLOW_SIGNUP: "true" } });
    const b = browser(t);
    await signUp(b, "acct-one@example.test");

    // GET /push/web ETag + 304 + private cache-control
    const keyRes = await b("/api/app/push/web");
    expect(keyRes.status).toBe(200);
    expect(keyRes.headers.get("cache-control")).toBe("private, max-age=3600");
    const etag = keyRes.headers.get("etag");
    expect(etag).toBeString();
    expect((await b("/api/app/push/web", { headers: { "if-none-match": etag ?? "" } })).status).toBe(304);
    expect((await b("/api/app/push/web", { headers: { "if-none-match": `W/${etag}` } })).status).toBe(304);

    // Spy on multi-session auth calls: single-account browser skips BOTH listDeviceSessions and keepDeviceSessions.
    let listCalls = 0;
    let keepCalls = 0;
    const origList = t.auth.api.listDeviceSessions.bind(t.auth.api);
    const origKeep = t.auth.api.keepDeviceSessions.bind(t.auth.api);
    t.auth.api.listDeviceSessions = ((...args: Parameters<typeof origList>) => {
      listCalls++;
      return origList(...args);
    }) as typeof t.auth.api.listDeviceSessions;
    t.auth.api.keepDeviceSessions = ((...args: Parameters<typeof origKeep>) => {
      keepCalls++;
      return origKeep(...args);
    }) as typeof t.auth.api.keepDeviceSessions;

    // Single-account browser (even with its own single `_multi-<self>` cookie) skips multi-session lookup completely.
    const endpoint = "https://push.example.test/sub/shared-endpoint";
    expect((await b("/api/app/push/devices", { json: webSub(endpoint) })).status).toBe(204);
    expect(listCalls).toBe(0);
    expect(keepCalls).toBe(0);
    expect(await t.db.select().from(schema.pushDevices)).toHaveLength(1);

    // Sign in a second account in the same browser -> second `_multi-` cookie present -> listDeviceSessions runs, keepDeviceSessions still skipped.
    await signUp(b, "acct-two@example.test");
    expect((await b("/api/app/push/devices", { json: webSub(endpoint) })).status).toBe(204);
    expect(listCalls).toBe(1);
    expect(keepCalls).toBe(0);
  });

  test("phone call recording, feedback file, and voice audio return 304 without reading blobs while enforcing auth/expiry", async () => {
    t = await createTestServer({
      env: {
        ALLOW_SIGNUP: "true",
        FEEDBACK_EMAIL: "fb@example.test",
        GROQ_API_KEY: "groq-test-key-1234",
        PHONE_SERVICE_URL: "http://127.0.0.1:9",
        PHONE_SERVICE_SECRET: "secret-0123456789",
      },
      signedBlobs: false,
      speechFetch: (async () => Response.json({ text: "hello" })) as unknown as typeof fetch,
    });
    const owner = browser(t);
    await signUp(owner, "owner@example.test");
    const outsider = browser(t);
    await signUp(outsider, "outsider@example.test");
    const { orgId, channelId, agentId } = await seedOrg(owner);

    // Track platformBlobs.get calls
    let blobReads = 0;
    const origGet = t.adapters.platformBlobs.get.bind(t.adapters.platformBlobs);
    t.adapters.platformBlobs.get = async (k: string) => {
      blobReads++;
      return origGet(k);
    };

    // 1. Phone call recording
    const callId = crypto.randomUUID();
    const callKey = `orgs/${orgId}/phone/${callId}.mp3`;
    const callBytes = new Uint8Array(1024).fill(0x22);
    await t.adapters.platformBlobs.put(callKey, callBytes, { contentType: "audio/mpeg" });
    await t.db.insert(schema.phoneCalls).values({
      id: callId,
      orgId,
      channelId,
      agentId,
      to: "+15550009999",
      brief: "test call",
      hookHash: "f".repeat(64),
      status: "ended",
      recordingBlobKey: callKey,
      recordingMime: "audio/mpeg",
    });

    const rec1 = await owner(`/api/app/organizations/${orgId}/phone-calls/${callId}/recording`);
    expect(rec1.status).toBe(200);
    expect(rec1.headers.get("cache-control")).toBe("private, max-age=31536000, immutable");
    const recEtag = rec1.headers.get("etag");
    expect(recEtag).toBeString();
    expect(new Uint8Array(await rec1.arrayBuffer())).toEqual(callBytes);

    blobReads = 0;
    const rec304 = await owner(`/api/app/organizations/${orgId}/phone-calls/${callId}/recording`, {
      headers: { "if-none-match": recEtag ?? "" },
    });
    expect(rec304.status).toBe(304);
    expect(blobReads).toBe(0);
    // Outsider with matching ETag is still refused.
    const recDenied = await outsider(`/api/app/organizations/${orgId}/phone-calls/${callId}/recording`, {
      headers: { "if-none-match": recEtag ?? "" },
    });
    expect([403, 404]).toContain(recDenied.status);

    // 2. Feedback file zero-copy + 304 skipping blob read + expired 404
    const [usr] = await t.db.select().from(schema.users).where(eq(schema.users.email, "owner@example.test"));
    const fbId = crypto.randomUUID();
    const fbToken = "fbToken012345678901234567890";
    const fbBytes = new Uint8Array(2048).map((_, i) => i & 0xff);
    await t.adapters.platformBlobs.put(`feedback/${fbId}`, fbBytes, { contentType: "application/octet-stream" });
    await t.db.insert(schema.feedbackFiles).values({
      id: fbId,
      userId: usr?.id ?? "",
      name: "trace.bin",
      contentType: "application/octet-stream",
      size: fbBytes.byteLength,
      tokenHash: sha256Of(Buffer.from(fbToken)),
      expiresAt: new Date(Date.now() + 60_000),
    });

    const fb1 = await t.app.request(`/api/feedback-files/${fbToken}`);
    expect(fb1.status).toBe(200);
    expect(fb1.headers.get("cache-control")).toBe("private, max-age=31536000, immutable");
    const fbEtag = fb1.headers.get("etag");
    expect(fbEtag).toBeString();
    expect(new Uint8Array(await fb1.arrayBuffer())).toEqual(fbBytes);

    blobReads = 0;
    const fb304 = await t.app.request(`/api/feedback-files/${fbToken}`, {
      headers: { "if-none-match": fbEtag ?? "" },
    });
    expect(fb304.status).toBe(304);
    expect(blobReads).toBe(0);

    // Expired feedback file with matching ETag returns 404
    await t.db
      .update(schema.feedbackFiles)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(schema.feedbackFiles.id, fbId));
    expect(
      (await t.app.request(`/api/feedback-files/${fbToken}`, { headers: { "if-none-match": fbEtag ?? "" } })).status,
    ).toBe(404);

    // 3. Voice audio 304 skipping blob read + expired 410 still enforced
    const form = new FormData();
    form.set("file", new File([new Uint8Array(64).fill(0x11)], "clip.m4a"));
    form.set("durationMs", "1500");
    form.set("clientId", crypto.randomUUID());
    const sent = await owner(`/api/app/organizations/${orgId}/channels/${channelId}/voice`, {
      method: "POST",
      body: form,
    });
    expect(sent.status).toBe(202);
    const { clipId } = (await sent.json()) as { clipId: string };
    const v1 = await owner(`/api/app/organizations/${orgId}/voice/${clipId}/audio`);
    expect(v1.status).toBe(200);
    const vEtag = v1.headers.get("etag");
    expect(vEtag).toBeString();

    blobReads = 0;
    const v304 = await owner(`/api/app/organizations/${orgId}/voice/${clipId}/audio`, {
      headers: { "if-none-match": vEtag ?? "" },
    });
    expect(v304.status).toBe(304);
    expect(blobReads).toBe(0);

    // Outsider with matching ETag is still refused.
    expect([403, 404]).toContain(
      (
        await outsider(`/api/app/organizations/${orgId}/voice/${clipId}/audio`, {
          headers: { "if-none-match": vEtag ?? "" },
        })
      ).status,
    );

    // Swept/expired clip still returns 410 even with matching ETag.
    await t.db
      .update(schema.voiceClips)
      .set({ audioDeletedAt: new Date(), status: "sent" })
      .where(eq(schema.voiceClips.id, clipId));
    expect(
      (
        await owner(`/api/app/organizations/${orgId}/voice/${clipId}/audio`, {
          headers: { "if-none-match": vEtag ?? "" },
        })
      ).status,
    ).toBe(410);
  });

  test("wallet-relay craft/bundle returns ETag and 304 on conditional revalidation", async () => {
    tmp = mkdtempSync(join(tmpdir(), "dougbot-craft-etag-"));
    const key = "d".repeat(64);
    const org = "0c0c0c0c-0c0c-4c0c-8c0c-0c0c0c0c0c0c";
    const file = join(tmp, "bundle.enc");
    const texts = dougTeamTexts() ?? { agents: { doug: "demo" }, skills: {} };
    writeFileSync(file, sealHouseBundle(texts, key));
    pair = await createWalletRelayPair({ env: { DOUG_TEAM_TEXTS: file, DOUG_CRAFT_RELAY_KEY: key } });

    const r1 = await pair.installation.client.request("craft/bundle", { org });
    expect(r1.status).toBe(200);
    const etag = r1.headers.get("etag");
    expect(etag).toBeString();
    await r1.arrayBuffer();

    const r2 = await pair.installation.client.request("craft/bundle", {
      org,
      headers: { "if-none-match": etag ?? "" },
    });
    expect(r2.status).toBe(304);
    expect(r2.headers.get("etag")).toBe(etag);
  });
});
