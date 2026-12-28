import { afterEach, describe, expect, test } from "bun:test";
import { createHash, createHmac } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFakeWhatsAppGateway } from "@dougbot/adapters";
import { eq, schema } from "@dougbot/db";
import {
  completeUpload,
  createAgent,
  createFileArtifact,
  createUpload,
  findWhatsAppHookAccount,
  handleMetaWhatsAppWebhook,
  handleWhatsAppEvent,
  whatsappHookKnown,
} from "@dougbot/engine";
import { Hono } from "hono";
import { createApp } from "../src/app";
import { IN_MEMORY_UPLOAD_BYTES } from "../src/http/multipart-stream";
import { createPrecompressedStatic } from "../src/http/static-assets";
import { spoolMachineUpload } from "../src/routes/machines";
import { browser, createTestServer, pairComputer, portalIn, seedOrg, signUp, type TestServer } from "./harness";

let t: TestServer | undefined;
const tempDirs: string[] = [];
let savedTmpDir: string | undefined;
let tmpDirOverridden = false;

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function setIsolatedTmpDir(): string {
  if (!tmpDirOverridden) {
    savedTmpDir = process.env.TMPDIR;
    tmpDirOverridden = true;
  }
  const dir = makeTempDir("dougbot-spool-iso-");
  process.env.TMPDIR = dir;
  return dir;
}

afterEach(async () => {
  const current = t;
  t = undefined;
  await current?.close();
  if (tmpDirOverridden) {
    if (savedTmpDir === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = savedTmpDir;
    tmpDirOverridden = false;
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function chunkedStream(data: Uint8Array, chunkSize = 64 * 1024): ReadableStream<Uint8Array> {
  let offset = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= data.byteLength) return controller.close();
      const end = Math.min(offset + chunkSize, data.byteLength);
      controller.enqueue(data.slice(offset, end));
      offset = end;
    },
  });
}

describe("streamed machine uploads", () => {
  test("keeps payloads <= 4 MiB in memory without touching disk and spools > 4 MiB to a temp file", async () => {
    const isoTmp = setIsolatedTmpDir();

    const small = new Uint8Array(256 * 1024);
    for (let i = 0; i < small.length; i++) small[i] = i & 0xff;
    const smallSha = createHash("sha256").update(small).digest("hex");
    const smallResult = await spoolMachineUpload(chunkedStream(small), 10 * 1024 * 1024);
    expect(smallResult).not.toBeNull();
    expect(smallResult?.file.bytes).toBeInstanceOf(Uint8Array);
    expect(smallResult?.file.path).toBeUndefined();
    expect(smallResult?.file.size).toBe(small.byteLength);
    expect(smallResult?.file.sha256).toBe(smallSha);
    expect(readdirSync(isoTmp)).toEqual([]);
    await smallResult?.discard();

    const largeSize = IN_MEMORY_UPLOAD_BYTES + 512 * 1024;
    const large = new Uint8Array(largeSize);
    for (let i = 0; i < large.length; i++) large[i] = (i * 31) & 0xff;
    const largeSha = createHash("sha256").update(large).digest("hex");
    const largeResult = await spoolMachineUpload(chunkedStream(large), 10 * 1024 * 1024);
    expect(largeResult).not.toBeNull();
    expect(largeResult?.file.bytes).toBeUndefined();
    expect(largeResult?.file.path).toBeTruthy();
    expect(largeResult?.file.size).toBe(largeSize);
    expect(largeResult?.file.sha256).toBe(largeSha);
    expect(largeResult?.file.head.byteLength).toBe(1024 * 1024);
    expect(existsSync(largeResult?.file.path ?? "")).toBe(true);
    await largeResult?.discard();
    expect(existsSync(largeResult?.file.path ?? "")).toBe(false);
    expect(readdirSync(isoTmp)).toEqual([]);
  });

  test("cleans up temp files on max-byte overflow and on mid-stream error/abort", async () => {
    const isoTmp = setIsolatedTmpDir();

    // Overflow past cap after spilling to disk.
    const big = new Uint8Array(IN_MEMORY_UPLOAD_BYTES + 2 * 1024 * 1024).fill(0x55);
    const overflow = await spoolMachineUpload(chunkedStream(big), IN_MEMORY_UPLOAD_BYTES + 1024 * 1024);
    expect(overflow).toBeNull();
    expect(readdirSync(isoTmp)).toEqual([]);

    // Mid-stream error after spilling to disk.
    let emitted = 0;
    const failing = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (emitted > IN_MEMORY_UPLOAD_BYTES + 256 * 1024) {
          controller.error(new Error("connection reset"));
          return;
        }
        const chunk = new Uint8Array(64 * 1024).fill(0x33);
        emitted += chunk.byteLength;
        controller.enqueue(chunk);
      },
    });
    await expect(spoolMachineUpload(failing, 20 * 1024 * 1024)).rejects.toThrow("connection reset");
    expect(readdirSync(isoTmp)).toEqual([]);
  });

  test("PUT /api/machines/uploads/:uploadId streams > 4 MiB via store.putFile, cleans up on success and error, and keeps completeUpload backward-compatible", async () => {
    t = await createTestServer({ env: { ALLOW_SIGNUP: "true" } });
    const isoTmp = setIsolatedTmpDir();
    const owner = browser(t);
    await signUp(owner, "owner@example.com");
    const { orgId, channelId, agentId } = await seedOrg(owner);

    // Pair a connected computer to obtain a valid machine token.
    const api = (path: string, init?: Parameters<typeof owner>[1]) =>
      owner(`/api/app/organizations/${orgId}${path}`, init);
    const { machineId, token } = await pairComputer(
      t,
      api,
      {
        hostname: "box",
        os: "linux",
        arch: "x64",
        version: "0.1.0",
        protocol: 1,
        workspace: "/srv/agentes",
        exec: true,
      },
      { name: "Worker" },
    );

    // Spy on blob store putFile vs put.
    const putFileCalls: { key: string; path: string; size: number; sha256: string }[] = [];
    const origPutFile = t.adapters.platformBlobs.putFile!.bind(t.adapters.platformBlobs);
    t.adapters.platformBlobs.putFile = async (key, path, opts) => {
      putFileCalls.push({ key, path, size: opts.size, sha256: opts.sha256 });
      return origPutFile(key, path, opts);
    };

    const payload = new Uint8Array(IN_MEMORY_UPLOAD_BYTES + 128 * 1024);
    for (let i = 0; i < payload.length; i++) payload[i] = (i * 17) & 0xff;
    const sha256 = createHash("sha256").update(payload).digest("hex");

    const upload = await createUpload(t.db, {
      orgId,
      agentId,
      channelId,
      computer: `machine:${machineId}`,
      machineId,
      path: "out/render.bin",
      title: "Render",
    });

    const putRes = await t.app.request(`/api/machines/uploads/${upload.id}`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/octet-stream",
        "x-dougbot-file-name": encodeURIComponent("render.bin"),
        "x-dougbot-sha256": sha256,
        "x-dougbot-upload-id": upload.id,
      },
      body: chunkedStream(payload),
    });
    expect(putRes.status).toBe(200);
    const done = (await putRes.json()) as { ok: boolean; artifactId: string; version: number };
    expect(done.ok).toBe(true);
    expect(done.version).toBe(1);
    expect(putFileCalls).toHaveLength(1);
    expect(putFileCalls[0]?.size).toBe(payload.byteLength);
    expect(putFileCalls[0]?.sha256).toBe(sha256);
    // Temp spool file was removed in finally.
    expect(existsSync(putFileCalls[0]?.path ?? "")).toBe(false);
    expect(readdirSync(isoTmp)).toEqual([]);

    // SHA-256 mismatch on > 4 MiB fails cleanly and cleans up the temp spool file.
    const badUpload = await createUpload(t.db, {
      orgId,
      agentId,
      channelId,
      computer: `machine:${machineId}`,
      machineId,
      path: "out/bad.bin",
    });
    const badRes = await t.app.request(`/api/machines/uploads/${badUpload.id}`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/octet-stream",
        "x-dougbot-file-name": encodeURIComponent("bad.bin"),
        "x-dougbot-sha256": "0".repeat(64),
        "x-dougbot-upload-id": badUpload.id,
      },
      body: chunkedStream(payload),
    });
    expect(badRes.status).toBe(400);
    expect(readdirSync(isoTmp)).toEqual([]);

    // Direct completeUpload remains backward-compatible with raw Uint8Array bytes AND supports spooled new versions.
    const [ownerRow] = await t.db.select().from(schema.users).where(eq(schema.users.email, "owner@example.com"));
    const target = await createFileArtifact(t.engine.artifacts, { type: "person", userId: ownerRow!.id }, orgId, {
      title: "Data",
      name: "data.bin",
      bytes: new Uint8Array([1, 2, 3]),
    });
    const bytesUpload = await createUpload(t.db, {
      orgId,
      agentId,
      channelId,
      computer: `machine:${machineId}`,
      machineId,
      path: "out/data.bin",
      targetArtifactId: target.id,
    });
    const v2 = await completeUpload(
      { db: t.db, artifacts: t.engine.artifacts, pubsub: t.adapters.pubsub },
      bytesUpload.id,
      {
        name: "data.bin",
        bytes: new Uint8Array([4, 5, 6, 7]),
        machineId,
      },
    );
    expect(v2.artifact.shownVersion).toBe(2);

    // Also verify spooled new version via completeUpload({ spooled, size, sha256 }).
    const spooledUpload = await createUpload(t.db, {
      orgId,
      agentId,
      channelId,
      computer: `machine:${machineId}`,
      machineId,
      path: "out/data-v3.bin",
      targetArtifactId: target.id,
    });
    const spooledPayload = await spoolMachineUpload(chunkedStream(payload), 10 * 1024 * 1024);
    expect(spooledPayload).not.toBeNull();
    try {
      const v3 = await completeUpload(
        { db: t.db, artifacts: t.engine.artifacts, pubsub: t.adapters.pubsub },
        spooledUpload.id,
        {
          name: "data.bin",
          spooled: spooledPayload!.file,
          size: spooledPayload!.file.size,
          sha256,
          machineId,
        },
      );
      expect(v3.artifact.shownVersion).toBe(3);
      expect(putFileCalls).toHaveLength(2);
    } finally {
      await spooledPayload?.discard();
    }
    expect(readdirSync(isoTmp)).toEqual([]);
  });
});

describe("static Cache-Control, LRU maxEntryBytes cap, and cached text files", () => {
  test("sets public cache-control on non-/assets/* static files while preserving immutable /assets/* and no-cache HTML/favicon/release.json", async () => {
    const webDir = makeTempDir("dougbot-web-cache-");
    mkdirSync(join(webDir, "assets"), { recursive: true });
    mkdirSync(join(webDir, "video-templates"), { recursive: true });
    mkdirSync(join(webDir, "landing"), { recursive: true });
    mkdirSync(join(webDir, "brands"), { recursive: true });
    writeFileSync(join(webDir, "index.html"), '<!doctype html><div id="root"></div>');
    writeFileSync(join(webDir, "favicon.svg"), "<svg/>");
    writeFileSync(join(webDir, "favicon.ico"), "ico");
    writeFileSync(join(webDir, "release.json"), '{"version":"1"}');
    writeFileSync(join(webDir, "assets", "entry.js"), "console.log(1)");
    writeFileSync(join(webDir, "video-templates", "clip.webp"), "RIFFWEBP");
    writeFileSync(join(webDir, "landing", "hero.webp"), "RIFFHERO");
    writeFileSync(join(webDir, "brands", "mark.svg"), "<svg/>");
    writeFileSync(join(webDir, "og.jpg"), "JPGDATA");
    writeFileSync(join(webDir, "icon-512.png"), "PNGDATA");

    const app = createApp({
      edition: "selfhost",
      version: "test",
      modules: [],
      pingDatabase: async () => {},
      webDir,
    });

    for (const path of [
      "/video-templates/clip.webp",
      "/landing/hero.webp",
      "/brands/mark.svg",
      "/og.jpg",
      "/icon-512.png",
    ]) {
      const res = await app.request(path);
      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBe("public, max-age=86400, stale-while-revalidate=604800");
    }
    expect((await app.request("/assets/entry.js")).headers.get("cache-control")).toBe(
      "public, max-age=31536000, immutable",
    );
    for (const path of ["/", "/favicon.svg", "/favicon.ico", "/release.json"]) {
      expect((await app.request(path)).headers.get("cache-control")).toBe("no-cache");
    }
  });

  test("maxEntryBytes (default 512 KiB) keeps 100% of cached JS/CSS entries intact when fetching 10x 1 MiB .webp files", async () => {
    const dir = makeTempDir("dougbot-static-lru-");
    mkdirSync(join(dir, "assets"), { recursive: true });
    mkdirSync(join(dir, "video-templates"), { recursive: true });
    const fixedTime = new Date(1700000000000);
    const hotFiles = ["app.js", "vendor.js", "theme.css", "chat.js", "icons.css"];
    for (const file of hotFiles) {
      const full = join(dir, "assets", file);
      writeFileSync(full, "O".repeat(20 * 1024));
      utimesSync(full, fixedTime, fixedTime);
    }
    const oneMb = new Uint8Array(1024 * 1024).fill(0x57);
    for (let i = 0; i < 10; i++) {
      writeFileSync(join(dir, "video-templates", `t${i}.webp`), oneMb);
    }

    const app = new Hono();
    app.use("/*", createPrecompressedStatic({ root: dir, maxCacheBytes: 8 * 1024 * 1024 }));

    // Warm hot JS/CSS bundles in LRU.
    for (const file of hotFiles) {
      expect((await app.request(`/assets/${file}`)).status).toBe(200);
    }
    // Stream 10x 1 MiB .webp files (> 512 KiB default maxEntryBytes, > 8 MiB total cache).
    for (let i = 0; i < 10; i++) {
      const res = await app.request(`/video-templates/t${i}.webp`);
      expect(res.status).toBe(200);
      expect((await res.arrayBuffer()).byteLength).toBe(oneMb.byteLength);
    }
    // Mutate hot files in place with identical size + mtime to verify 100% are still served from RAM LRU.
    for (const file of hotFiles) {
      const full = join(dir, "assets", file);
      writeFileSync(full, "N".repeat(20 * 1024));
      utimesSync(full, fixedTime, fixedTime);
    }
    let intact = 0;
    for (const file of hotFiles) {
      const body = await (await app.request(`/assets/${file}`)).text();
      if (body.startsWith("O")) intact++;
    }
    expect(intact).toBe(hotFiles.length);
  });

  test("caches /install/setup.js and /s/:shareId index.html in memory per (mtime, size) and invalidates on change", async () => {
    const webDir = makeTempDir("dougbot-text-cache-");
    mkdirSync(join(webDir, "install"), { recursive: true });
    const fixedTime = new Date(1700000000000);
    const setupPath = join(webDir, "install", "setup.js");
    const indexPath = join(webDir, "index.html");

    const setupV1 = "console.log('setup-v1');";
    const setupMutSameStamp = "console.log('setup-XX');";
    const setupV2 = "console.log('setup-v2-updated');";
    writeFileSync(setupPath, setupV1);
    utimesSync(setupPath, fixedTime, fixedTime);

    const htmlV1 =
      '<!doctype html><html lang="en"><head><title>DougBot</title><meta name="description" content="a" /><meta property="og:url" content="https://x/" /><meta property="og:title" content="a" /><meta property="og:description" content="a" /><meta name="twitter:title" content="a" /><meta name="twitter:description" content="a" /></head><body>V1</body></html>';
    const htmlMutSameStamp = htmlV1.replace("<body>V1</body>", "<body>XX</body>");
    const htmlV2 = htmlV1.replace("<body>V1</body>", "<body>V2-UPDATED</body>");
    writeFileSync(indexPath, htmlV1);
    utimesSync(indexPath, fixedTime, fixedTime);

    t = await createTestServer({ env: { ALLOW_SIGNUP: "true" } });
    const fullApp = createApp({
      edition: "selfhost",
      version: "test",
      modules: [],
      pingDatabase: async () => {},
      services: { db: t.db, auth: t.auth, config: t.config, adapters: t.adapters },
      webDir,
    });

    // /install/setup.js warms cache, serves cached bytes when stamp is unchanged, and invalidates on size/mtime change.
    expect(await (await fullApp.request("/install/setup.js")).text()).toBe(setupV1);
    writeFileSync(setupPath, setupMutSameStamp);
    utimesSync(setupPath, fixedTime, fixedTime);
    expect(await (await fullApp.request("/install/setup.js")).text()).toBe(setupV1);
    writeFileSync(setupPath, setupV2);
    expect(await (await fullApp.request("/install/setup.js")).text()).toBe(setupV2);

    // /s/:shareId caches index.html per stamp and invalidates on change.
    const owner = browser(t);
    await signUp(owner, "owner@example.com");
    const { orgId } = await seedOrg(owner);
    const [ownerRow] = await t.db.select().from(schema.users).where(eq(schema.users.email, "owner@example.com"));
    const agent = await createAgent(
      t.db,
      ownerRow!.id,
      orgId,
      { name: "Garimpo", handle: "garimpo", role: "Research", instructions: "Help." },
      { model: "claude-sonnet-5-5" },
    );
    const shared = (await (
      await owner(`/api/app/organizations/${orgId}/marketplace/share`, { json: { agentId: agent.id } })
    ).json()) as { shareId: string };

    const share1 = await fullApp.request(`/s/${shared.shareId}`);
    expect(share1.status).toBe(200);
    const share1Text = await share1.text();
    expect(share1Text).toContain("Garimpo");
    expect(share1Text).toContain("<body>V1</body>");

    writeFileSync(indexPath, htmlMutSameStamp);
    utimesSync(indexPath, fixedTime, fixedTime);
    const share2 = await fullApp.request(`/s/${shared.shareId}`);
    expect(await share2.text()).toContain("<body>V1</body>");

    writeFileSync(indexPath, htmlV2);
    const share3 = await fullApp.request(`/s/${shared.shareId}`);
    expect(await share3.text()).toContain("<body>V2-UPDATED</body>");
  });
});

describe("single-query WhatsApp webhooks", () => {
  test("Evolution and Meta webhooks perform exactly 1 whatsapp_accounts query per request while keeping direct calls backward-compatible", async () => {
    const gateway = createFakeWhatsAppGateway();
    t = await createTestServer({ whatsapp: gateway, env: { WHATSAPP_HOOK_URL: "http://agentes:3000" } });
    const owner = browser(t);
    await signUp(owner, "owner@example.com");
    const { orgId } = await seedOrg(owner);

    await owner(`/api/app/organizations/${orgId}/whatsapp/accounts`, { json: { label: "Evo" } });
    const evoSecret = gateway.last("connect")!.webhookUrl.split("/").at(-1)!;
    const metaMade = (await (
      await owner(`/api/app/organizations/${orgId}/whatsapp/accounts/meta`, {
        json: { label: "Meta", phoneNumberId: "12345678", accessToken: "EAAG-tok", appSecret: "app-sec" },
      })
    ).json()) as { webhookPath: string };
    const metaSecret = metaMade.webhookPath.split("/").at(-1)!;

    // Direct helper checks.
    expect((await findWhatsAppHookAccount({ db: t.db }, evoSecret))?.provider).toBe("evolution");
    expect(await findWhatsAppHookAccount({ db: t.db }, evoSecret, "meta")).toBeNull();
    expect((await findWhatsAppHookAccount({ db: t.db }, metaSecret, "meta"))?.provider).toBe("meta");
    expect(await whatsappHookKnown({ db: t.db }, evoSecret)).toBe(true);
    expect(await whatsappHookKnown({ db: t.db }, metaSecret, "meta")).toBe(true);

    // Count SQL queries against whatsapp_accounts.
    const client = (t.db as unknown as { $client: { query: (...args: unknown[]) => Promise<unknown> } }).$client;
    const origQuery = client.query.bind(client);
    let accountQueries = 0;
    client.query = async (...args: unknown[]) => {
      const text = typeof args[0] === "string" ? args[0] : ((args[0] as { text?: string })?.text ?? "");
      if (/from\s+"?whatsapp_accounts"?/i.test(text)) accountQueries++;
      return origQuery(...args);
    };

    // Evolution webhook -> 1 lookup.
    accountQueries = 0;
    const evoRes = await t.app.request(`/api/webhooks/whatsapp/${evoSecret}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ event: "Presence", data: {}, instanceId: "instance-1" }),
    });
    expect(evoRes.status).toBe(200);
    expect(accountQueries).toBe(1);

    // Meta webhook -> 1 lookup.
    const metaPayload = JSON.stringify({
      entry: [{ changes: [{ field: "messages", value: { metadata: { phone_number_id: "12345678" } } }] }],
    });
    const metaSig = `sha256=${createHmac("sha256", "app-sec").update(metaPayload).digest("hex")}`;
    accountQueries = 0;
    const metaRes = await t.app.request(metaMade.webhookPath, {
      method: "POST",
      headers: { "content-type": "application/json", "x-hub-signature-256": metaSig },
      body: metaPayload,
    });
    expect(metaRes.status).toBe(200);
    expect(accountQueries).toBe(1);

    // Cross-provider isolation -> 404 in 1 lookup.
    accountQueries = 0;
    expect(
      (
        await t.app.request(`/api/webhooks/whatsapp/${metaSecret}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ event: "Presence", data: {}, instanceId: "12345678" }),
        })
      ).status,
    ).toBe(404);
    expect(accountQueries).toBe(1);

    // Backward-compatible direct calls without resolvedAccount still resolve from DB.
    const directEvo = await handleWhatsAppEvent({ db: t.db, pubsub: t.adapters.pubsub }, evoSecret, {
      event: "Presence",
      data: {},
      instanceId: "instance-1",
    });
    expect(directEvo).toEqual({ kind: "ignored" });
    const directMeta = await handleMetaWhatsAppWebhook(
      {
        db: t.db,
        pubsub: t.adapters.pubsub,
        keyWrappers: [t.adapters.keyWrapper, ...t.adapters.legacyKeyWrappers],
      },
      metaSecret,
      metaPayload,
      metaSig,
    );
    expect(directMeta).toEqual({ events: 0 });
  });
});

describe("portal ETag and 304 Not Modified", () => {
  test("team-note file and thumbnail routes emit ETag and return 304 with 0-byte body on matching If-None-Match", async () => {
    const png = readFileSync(join(import.meta.dir, "../../mobile/assets/images/icon.png"));
    t = await createTestServer({ approvalPortalEmbedded: true, env: { ALLOW_SIGNUP: "true" } });
    const owner = browser(t);
    await signUp(owner, "owner@example.com");
    const { orgId } = await seedOrg(owner);
    const api = (path: string, init?: Parameters<typeof owner>[1]) =>
      owner(`/api/app/organizations/${orgId}${path}`, init);

    const { client } = (await (
      await api("/portal-clients/acme", { method: "PUT", json: { name: "Acme" } })
    ).json()) as { client: { link: string } };
    const token = client.link.split("/").at(-1)!;
    const portal = await portalIn(t);
    const uploaded = await portal.upload("cover.png", png);
    const job = await portal.send({ client: "acme", type: "image", files: [uploaded], title: "Post", caption: "x" });
    const postId = job.item as string;

    const form = new FormData();
    form.append("version", "1");
    form.append("text", "Ajustar cor");
    form.append("files", new File([png], "ref.png", { type: "image/png" }));
    expect(
      (await t.app.request(`/p/api/${token}/posts/${postId}/request`, { method: "POST", body: form })).status,
    ).toBe(200);

    const history = (await (await api(`/portal/clients/acme/items/${postId}/history`)).json()) as {
      notes: { id: string; attachments: { id: string }[] }[];
    };
    const noteId = history.notes[0]!.id;
    const fileId = history.notes[0]!.attachments[0]!.id;

    // 1. Team-note file ETag + 304.
    const noteUrl = `/portal/notes/${noteId}/files/${fileId}`;
    const note200 = await api(noteUrl);
    expect(note200.status).toBe(200);
    const noteEtag = note200.headers.get("etag");
    expect(noteEtag).toMatch(/^"[0-9a-f]{64}"$/);
    expect((await note200.arrayBuffer()).byteLength).toBe(png.byteLength);

    const note304 = await api(noteUrl, { headers: { "if-none-match": noteEtag! } });
    expect(note304.status).toBe(304);
    expect(note304.headers.get("etag")).toBe(noteEtag);
    expect(note304.headers.get("cache-control")).toBe("private, max-age=3600");
    expect((await note304.arrayBuffer()).byteLength).toBe(0);

    const noteWeak304 = await api(noteUrl, { headers: { "if-none-match": `W/${noteEtag}, "other"` } });
    expect(noteWeak304.status).toBe(304);
    expect((await noteWeak304.arrayBuffer()).byteLength).toBe(0);

    const noteMiss = await api(noteUrl, { headers: { "if-none-match": '"mismatch"' } });
    expect(noteMiss.status).toBe(200);
    expect((await noteMiss.arrayBuffer()).byteLength).toBe(png.byteLength);

    // 2. Portal thumbnail ETag + 304 (with and without ?v=1).
    const thumbUrl = `/portal/clients/acme/items/${postId}/thumbnail?v=1`;
    const thumb200 = await api(thumbUrl);
    expect(thumb200.status).toBe(200);
    const thumbEtag = thumb200.headers.get("etag");
    expect(thumbEtag).toMatch(/^"[0-9a-f]{64}"$/);
    const thumbBody = await thumb200.arrayBuffer();
    expect(thumbBody.byteLength).toBeGreaterThan(0);

    const thumb304 = await api(thumbUrl, { headers: { "if-none-match": thumbEtag! } });
    expect(thumb304.status).toBe(304);
    expect(thumb304.headers.get("etag")).toBe(thumbEtag);
    expect(thumb304.headers.get("cache-control")).toBe("private, max-age=31536000, immutable");
    expect((await thumb304.arrayBuffer()).byteLength).toBe(0);

    const thumbNoVer304 = await api(`/portal/clients/acme/items/${postId}/thumbnail`, {
      headers: { "if-none-match": thumbEtag! },
    });
    expect(thumbNoVer304.status).toBe(304);
    expect(thumbNoVer304.headers.get("cache-control")).toBe("private, max-age=300");
    expect((await thumbNoVer304.arrayBuffer()).byteLength).toBe(0);
  });
});
