import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { brotliCompressSync, brotliDecompressSync, gunzipSync, gzipSync } from "node:zlib";
import { schema } from "@dougbot/db";
import { insertMessage, openAgentDm } from "@dougbot/engine";
import { createApp } from "../src/app";
import { FIRECRAWL_CHROMIUM_WRAPPER, findChromeExecutable } from "../src/chrome-path";
import { findFirecrawlChrome, startFirecrawlLocal } from "../src/firecrawl-local";
import { runnerBundlePath, runnerBundleSha256, runnerBundleSha256Async } from "../src/runner-bundle";
import { startServerBrowser } from "../src/server-browser";
import { startPostMigrationBoot, startPreEngineBoot } from "../src/start";
import { browser, createTestServer, seedOrg, signUp } from "./harness";

const cleanups: (() => Promise<unknown> | unknown)[] = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `dougbot-${prefix}-`));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function sha256Hex(content: string | Uint8Array): string {
  return createHash("sha256").update(content).digest("hex");
}

function silentLog() {
  const lines: string[] = [];
  return {
    lines,
    info: (message: string) => void lines.push(message),
    warn: (message: string) => void lines.push(message),
  };
}

describe("runnerBundleSha256 / runnerBundleSha256Async caching and invalidation", () => {
  test("returns null when missing or directory, matches Node sha256, shares cache across sync/async, and invalidates on mtime/size/delete", async () => {
    const webDir = makeTempDir("runner-hash");
    expect(runnerBundleSha256(webDir)).toBeNull();
    expect(await runnerBundleSha256Async(webDir)).toBeNull();

    const bundleFile = runnerBundlePath(webDir);
    // Directory in place of bundle file returns null safely.
    mkdirSync(bundleFile, { recursive: true });
    expect(runnerBundleSha256(webDir)).toBeNull();
    expect(await runnerBundleSha256Async(webDir)).toBeNull();
    rmSync(bundleFile, { recursive: true, force: true });

    mkdirSync(dirname(bundleFile), { recursive: true });
    const fixedTime = new Date(1_700_000_000_000);
    const v1 = "console.log('bundle-v1-aaaa');\n";
    const v1Hash = sha256Hex(v1);
    writeFileSync(bundleFile, v1);
    utimesSync(bundleFile, fixedTime, fixedTime);

    // Async cold read computes exact SHA-256 and populates the shared cache.
    expect(await runnerBundleSha256Async(webDir)).toBe(v1Hash);

    // Mutate bytes with identical length AND identical mtime: both sync and async serve from cache (no disk re-read).
    const v2SameLen = "console.log('bundle-v2-bbbb');\n";
    expect(Buffer.byteLength(v2SameLen)).toBe(Buffer.byteLength(v1));
    writeFileSync(bundleFile, v2SameLen);
    utimesSync(bundleFile, fixedTime, fixedTime);
    expect(runnerBundleSha256(webDir)).toBe(v1Hash);
    expect(await runnerBundleSha256Async(webDir)).toBe(v1Hash);

    // Changing mtime invalidates cache and recomputes hash.
    const newerTime = new Date(1_700_000_060_000);
    utimesSync(bundleFile, newerTime, newerTime);
    const v2Hash = sha256Hex(v2SameLen);
    expect(runnerBundleSha256(webDir)).toBe(v2Hash);
    expect(await runnerBundleSha256Async(webDir)).toBe(v2Hash);

    // Changing size invalidates cache even if mtime were unchanged.
    const v3Larger = `${v2SameLen}// extra bytes\n`;
    writeFileSync(bundleFile, v3Larger);
    utimesSync(bundleFile, newerTime, newerTime);
    const v3Hash = sha256Hex(v3Larger);
    expect(await runnerBundleSha256Async(webDir)).toBe(v3Hash);
    expect(runnerBundleSha256(webDir)).toBe(v3Hash);

    // Deleting the bundle clears the cache and returns null.
    rmSync(bundleFile);
    expect(runnerBundleSha256(webDir)).toBeNull();
    expect(await runnerBundleSha256Async(webDir)).toBeNull();
  });
});

describe("Chrome discovery deduplication and fallbackChrome", () => {
  test("fallbackChrome skips redundant filesystem and PATH scans when override and Firecrawl wrapper are absent", () => {
    let existsCalls = 0;
    let whichCalls = 0;
    const files = new Set<string>();
    const probes = {
      platform: "darwin" as const,
      env: {},
      homeDir: "/Users/dev",
      exists: (file: string) => {
        existsCalls++;
        return files.has(file);
      },
      which: () => {
        whichCalls++;
        return null;
      },
    };

    const first = findChromeExecutable(probes);
    expect(first).toBeNull();
    const firstExists = existsCalls;
    const firstWhich = whichCalls;
    expect(firstExists).toBeGreaterThan(10);
    expect(firstWhich).toBeGreaterThan(0);

    // Repeating with preferFirecrawlWrapper + fallbackChrome only checks FIRECRAWL_CHROMIUM_WRAPPER (1 exists, 0 which).
    existsCalls = 0;
    whichCalls = 0;
    const second = findChromeExecutable({
      ...probes,
      preferFirecrawlWrapper: true,
      fallbackChrome: first,
    });
    expect(second).toBeNull();
    expect(existsCalls).toBe(1);
    expect(whichCalls).toBe(0);
  });

  test("override and Firecrawl wrapper take precedence over fallbackChrome without invoking a lazy resolver", () => {
    let lazyCalls = 0;
    const lazyFallback = () => {
      lazyCalls++;
      return "/opt/shared-chrome";
    };

    const withOverride = findChromeExecutable({
      platform: "linux",
      env: {},
      override: "/opt/override-chrome",
      preferFirecrawlWrapper: true,
      fallbackChrome: lazyFallback,
      exists: (f) => f === "/opt/override-chrome",
      which: () => null,
    });
    expect(withOverride).toBe("/opt/override-chrome");
    expect(lazyCalls).toBe(0);

    const withWrapper = findChromeExecutable({
      platform: "linux",
      env: {},
      preferFirecrawlWrapper: true,
      fallbackChrome: lazyFallback,
      exists: (f) => f === FIRECRAWL_CHROMIUM_WRAPPER,
      which: () => null,
    });
    expect(withWrapper).toBe(FIRECRAWL_CHROMIUM_WRAPPER);
    expect(lazyCalls).toBe(0);

    const viaFallback = findChromeExecutable({
      platform: "linux",
      env: {},
      preferFirecrawlWrapper: true,
      fallbackChrome: lazyFallback,
      exists: () => false,
      which: () => null,
    });
    expect(viaFallback).toBe("/opt/shared-chrome");
    expect(lazyCalls).toBe(1);
  });

  test("startServerBrowser and startFirecrawlLocal reuse shared lazy Chrome probe without calling it when disabled", async () => {
    let probeCount = 0;
    const sharedChrome = () => {
      probeCount++;
      return null;
    };

    // Disabled subsystems never invoke the lazy Chrome probe.
    const browserOff = await startServerBrowser(
      {
        SERVER_BROWSER: "off",
        SERVER_BROWSER_BIN: undefined,
        SERVER_BROWSER_DIR: makeTempDir("sb-off"),
        SERVER_BROWSER_SESSIONS: 1,
      },
      silentLog(),
      {},
      { chrome: sharedChrome },
    );
    expect(browserOff).toBeNull();
    expect(probeCount).toBe(0);

    const firecrawlOff = await startFirecrawlLocal(
      {
        FIRECRAWL_LOCAL: "off",
        FIRECRAWL_LOCAL_BIN: undefined,
        FIRECRAWL_LOCAL_PORT: 0,
        FIRECRAWL_LOCAL_CLOUD: "off",
        FIRECRAWL_CHROME_PATH: undefined,
      },
      silentLog(),
      { fallbackChrome: sharedChrome },
    );
    expect(firecrawlOff).toBeNull();
    expect(probeCount).toBe(0);

    // When Firecrawl starts with a stub binary and explicit pre-resolved chrome, that chrome reaches FIRECRAWL_CHROME_PATH.
    const dir = makeTempDir("fc-shared");
    const bin = join(dir, "firecrawl-local");
    const envOut = join(dir, "env.json");
    writeFileSync(
      bin,
      `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.writeFileSync(${JSON.stringify(envOut)}, JSON.stringify({ chrome: process.env.FIRECRAWL_CHROME_PATH ?? null }));
Bun.serve({
  hostname: args[args.indexOf("--host") + 1],
  port: Number(args[args.indexOf("--port") + 1]),
  fetch: (req) => new Response("", { status: new URL(req.url).pathname === "/health" ? 200 : 404 }),
});
`,
    );
    chmodSync(bin, 0o755);

    const local = await startFirecrawlLocal(
      {
        FIRECRAWL_LOCAL: "on",
        FIRECRAWL_LOCAL_BIN: bin,
        FIRECRAWL_LOCAL_PORT: 0,
        FIRECRAWL_LOCAL_CLOUD: "off",
        FIRECRAWL_CHROME_PATH: undefined,
      },
      silentLog(),
      { chrome: "/custom/pre-resolved-chrome" },
    );
    expect(local).not.toBeNull();
    if (local) cleanups.push(() => local.close());
    const recorded = JSON.parse(await Bun.file(envOut).text()) as { chrome: string | null };
    expect(recorded.chrome).toBe("/custom/pre-resolved-chrome");

    // findFirecrawlChrome forwards fallbackChrome to findChromeExecutable.
    expect(findFirecrawlChrome("/nonexistent-chrome-override", "/fallback/chrome")).toBe("/fallback/chrome");
  });
});

describe("GET /install/setup.js precompressed static delivery", () => {
  test("returns 404 without SPA fallback when missing, serves precompressed br/gzip + no-cache + 304 + RAM cache when present", async () => {
    const webDir = makeTempDir("setup-static");
    writeFileSync(join(webDir, "index.html"), '<!doctype html><div id="root">SPA</div>');

    const app = createApp({
      edition: "selfhost",
      version: "1.0.0",
      modules: [],
      pingDatabase: async () => {},
      webDir,
    });

    // Missing setup.js returns 404 and never falls through to SPA.
    const missing = await app.request("/install/setup.js", {
      headers: { "accept-encoding": "br, gzip" },
    });
    expect(missing.status).toBe(404);
    expect(await missing.text()).not.toContain("SPA");

    // Write setup.js alongside precompressed .br and .gz sidecars.
    mkdirSync(join(webDir, "install"), { recursive: true });
    const setupPath = join(webDir, "install", "setup.js");
    const source = `#!/usr/bin/env node\nconst payload = "${"setup-step-".repeat(200)}";\nconsole.log(payload);\n`;
    const raw = Buffer.from(source, "utf8");
    const fixedTime = new Date(1_700_000_000_000);
    writeFileSync(setupPath, raw);
    writeFileSync(`${setupPath}.br`, brotliCompressSync(raw));
    writeFileSync(`${setupPath}.gz`, gzipSync(raw));
    utimesSync(setupPath, fixedTime, fixedTime);
    utimesSync(`${setupPath}.br`, fixedTime, fixedTime);
    utimesSync(`${setupPath}.gz`, fixedTime, fixedTime);

    // Brotli negotiation
    const brRes = await app.request("/install/setup.js", {
      headers: { "accept-encoding": "br, gzip" },
    });
    expect(brRes.status).toBe(200);
    expect(brRes.headers.get("content-encoding")).toBe("br");
    expect(brRes.headers.get("cache-control")).toBe("no-cache");
    expect(brRes.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
    expect(brRes.headers.get("vary")).toContain("Accept-Encoding");
    const brBytes = Buffer.from(await brRes.arrayBuffer());
    expect(brBytes.byteLength).toBeLessThan(raw.byteLength);
    expect(brotliDecompressSync(brBytes).toString("utf8")).toBe(source);

    // Conditional ETag -> 304 Not Modified keeps cache-control: no-cache
    const etag = brRes.headers.get("etag");
    expect(etag).toBeTruthy();
    const notMod = await app.request("/install/setup.js", {
      headers: { "accept-encoding": "br, gzip", "if-none-match": etag ?? "" },
    });
    expect(notMod.status).toBe(304);
    expect(notMod.headers.get("cache-control")).toBe("no-cache");
    expect(await notMod.text()).toBe("");

    // Gzip fallback negotiation
    const gzRes = await app.request("/install/setup.js", {
      headers: { "accept-encoding": "gzip" },
    });
    expect(gzRes.status).toBe(200);
    expect(gzRes.headers.get("content-encoding")).toBe("gzip");
    expect(gzRes.headers.get("cache-control")).toBe("no-cache");
    expect(gzRes.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
    expect(gunzipSync(Buffer.from(await gzRes.arrayBuffer())).toString("utf8")).toBe(source);

    // Identity (uncompressed) negotiation
    const rawRes = await app.request("/install/setup.js", {
      headers: { "accept-encoding": "identity" },
    });
    expect(rawRes.status).toBe(200);
    expect(rawRes.headers.get("content-encoding")).toBeNull();
    expect(rawRes.headers.get("cache-control")).toBe("no-cache");
    expect(await rawRes.text()).toBe(source);

    // HEAD support
    const headRes = await app.request("/install/setup.js", {
      method: "HEAD",
      headers: { "accept-encoding": "br" },
    });
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get("content-encoding")).toBe("br");
    expect(headRes.headers.get("cache-control")).toBe("no-cache");
    expect(Number(headRes.headers.get("content-length"))).toBe(brBytes.byteLength);
    expect(await headRes.text()).toBe("");
  });
});

describe("parallel cold boot concurrency and partial-failure cleanup", () => {
  test("startPostMigrationBoot runs all 3 steps concurrently and cleans up started handles on partial failure", async () => {
    // 1. Barrier test: proves all 3 steps start concurrently before any settles.
    let started = 0;
    let releaseBarrier!: () => void;
    const barrier = new Promise<void>((resolve) => {
      releaseBarrier = resolve;
    });
    const enter = async () => {
      started++;
      if (started === 3) releaseBarrier();
      await barrier;
    };

    const ok = await startPostMigrationBoot({
      retireTokens: () => enter(),
      prepareTunnel: async () => {
        await enter();
        return { stop: async () => {} };
      },
      initPubSub: async () => {
        await enter();
        return { close: async () => {} };
      },
    });
    expect(started).toBe(3);
    expect(ok.publicTunnel).not.toBeNull();
    expect(ok.pubsub).toBeDefined();

    // 2. Partial failure: prepareTunnel rejects early while initPubSub finishes later -> pubsub.close() MUST run.
    let pubsubClosed = false;
    let finishPubSub!: () => void;
    const pubSubDone = new Promise<void>((resolve) => {
      finishPubSub = resolve;
    });

    const failing = startPostMigrationBoot({
      retireTokens: async () => {},
      prepareTunnel: async () => {
        // Resolve pubsub after tunnel rejects to verify Promise.allSettled waits and closes it cleanly.
        queueMicrotask(() => finishPubSub());
        throw new Error("tunnel boom");
      },
      initPubSub: async () => {
        await pubSubDone;
        return {
          close: async () => {
            pubsubClosed = true;
          },
        };
      },
    });
    await expect(failing).rejects.toThrow("tunnel boom");
    expect(pubsubClosed).toBe(true);

    // 3. Partial failure in opposite direction: initPubSub rejects while prepareTunnel succeeds -> tunnel.stop() MUST run.
    let tunnelStopped = false;
    await expect(
      startPostMigrationBoot({
        retireTokens: async () => {},
        prepareTunnel: async () => ({
          stop: async () => {
            tunnelStopped = true;
          },
        }),
        initPubSub: async () => {
          throw new Error("pubsub boom");
        },
      }),
    ).rejects.toThrow("pubsub boom");
    expect(tunnelStopped).toBe(true);
  });

  test("startPreEngineBoot runs all 6 steps concurrently and closes started browser/Firecrawl handles on partial failure", async () => {
    // 1. Barrier test: all 6 tasks enter before any resolves.
    let started = 0;
    let releaseBarrier!: () => void;
    const barrier = new Promise<void>((resolve) => {
      releaseBarrier = resolve;
    });
    const enter = async () => {
      started++;
      if (started === 6) releaseBarrier();
      await barrier;
    };

    const ok = await startPreEngineBoot({
      loadModelFeed: () => enter(),
      adoptOperatorEvents: async () => {
        await enter();
        return 4;
      },
      loadEmailArt: async () => {
        await enter();
        return { base: "https://example.com/email" };
      },
      hashRunnerBundle: async () => {
        await enter();
        return "deadbeef";
      },
      startBrowser: async () => {
        await enter();
        return { close: async () => {} };
      },
      startFirecrawl: async () => {
        await enter();
        return { close: async () => {} };
      },
    });
    expect(started).toBe(6);
    expect(ok.adoptedOperatorEvents).toBe(4);
    expect(ok.emailArt).toEqual({ base: "https://example.com/email" });
    expect(ok.runnerSha256).toBe("deadbeef");
    expect(ok.serverBrowser).not.toBeNull();
    expect(ok.firecrawlLocal).not.toBeNull();

    // 2. Partial failure: adoptOperatorEvents rejects while browser & firecrawl resolve -> BOTH close() MUST run.
    let browserClosed = false;
    let firecrawlClosed = false;
    let finishFirecrawl!: () => void;
    const fcReady = new Promise<void>((resolve) => {
      finishFirecrawl = resolve;
    });

    await expect(
      startPreEngineBoot({
        loadModelFeed: async () => {},
        adoptOperatorEvents: async () => {
          queueMicrotask(() => finishFirecrawl());
          throw new Error("operator events failed");
        },
        loadEmailArt: async () => ({ base: null }),
        hashRunnerBundle: async () => null,
        startBrowser: async () => ({
          close: async () => {
            browserClosed = true;
          },
        }),
        startFirecrawl: async () => {
          await fcReady;
          return {
            close: async () => {
              firecrawlClosed = true;
            },
          };
        },
      }),
    ).rejects.toThrow("operator events failed");
    expect(browserClosed).toBe(true);
    expect(firecrawlClosed).toBe(true);
  });
});

describe("consultation routes parallel auth/cost checks and error precedence", () => {
  test("preserves 403/404 parity, hides costs from non-admins, and overlaps requireChannelAccess with canViewCost", async () => {
    const t = await createTestServer({ env: { ALLOW_SIGNUP: "true" }, reply: () => ({ chunks: ["ok"] }) });
    cleanups.push(() => t.close());

    const owner = browser(t);
    await signUp(owner, "owner@example.com");
    const { orgId, channelId, agentId, credentialId } = await seedOrg(owner);

    // Add a regular member to the org and a private channel they have not joined.
    const member = browser(t);
    await signUp(member, "member@example.com");
    const invite = (await (
      await owner(`/api/app/organizations/${orgId}/invitations`, {
        json: { email: "member@example.com", role: "member" },
      })
    ).json()) as { url: string };
    await member(`/api/app/invitations/${invite.url.split("/invite/")[1]}/accept`, { json: {} });

    const outsider = browser(t);
    await signUp(outsider, "outsider@example.com");

    const privateChannel = (await (
      await owner(`/api/app/organizations/${orgId}/channels`, {
        json: { name: "secret-room", isPrivate: true },
      })
    ).json()) as { id: string };

    const infra = (await (
      await owner(`/api/app/organizations/${orgId}/agents`, {
        json: { name: "Infra", handle: "infra", instructions: "Ops", credentialId },
      })
    ).json()) as { id: string };

    const reply = await insertMessage(t.db, {
      orgId,
      channelId,
      author: { type: "agent", agentId, runId: null, hop: 0, stretchId: null },
      body: "Checking with Infra.",
    });
    const [asker] = await t.db
      .insert(schema.agentRuns)
      .values({
        orgId,
        agentId,
        channelId,
        threadRootId: reply.id,
        triggerMessageId: reply.id,
        trigger: "mention",
        hop: 0,
        status: "running",
      })
      .returning();
    if (!asker) throw new Error("missing asker run");
    const dm = await openAgentDm(t.db, orgId, agentId, infra.id);
    const consultationId = crypto.randomUUID();
    const question = await insertMessage(t.db, {
      orgId,
      channelId: dm.id,
      author: { type: "agent", agentId, runId: asker.id, hop: 0 },
      body: "Is staging green?",
      meta: { consultation: { id: consultationId } },
    });
    const [target] = await t.db
      .insert(schema.agentRuns)
      .values({
        orgId,
        agentId: infra.id,
        channelId: dm.id,
        threadRootId: question.id,
        triggerMessageId: question.id,
        trigger: "dm",
        hop: 1,
        status: "done",
      })
      .returning();
    if (!target) throw new Error("missing target run");
    await t.db.insert(schema.usageRecords).values({
      orgId,
      agentId: infra.id,
      runId: target.id,
      credentialId,
      provider: "anthropic",
      model: "claude-sonnet-4-5",
      requestedModel: "claude-sonnet-4-5",
      inputTokens: 100,
      outputTokens: 50,
      costNanoUsd: 1_500_000,
    });
    await t.db.insert(schema.agentConsultations).values({
      id: consultationId,
      orgId,
      askerRunId: asker.id,
      askerAgentId: agentId,
      targetAgentId: infra.id,
      channelId: dm.id,
      messageId: question.id,
      targetRunId: target.id,
      waitId: "w1",
      question: "Is staging green?",
      chain: [agentId],
      expiresAt: new Date(Date.now() + 60_000),
    });

    const listPath = `/api/app/organizations/${orgId}/channels/${channelId}/consultations`;
    const detailPath = `${listPath}/${consultationId}`;

    // 1. Outsider -> 403 on both routes (never leaks data).
    expect((await outsider(listPath)).status).toBe(403);
    expect((await outsider(detailPath)).status).toBe(403);

    // 2. Org member not in private channel -> 403 on both routes.
    expect((await member(`/api/app/organizations/${orgId}/channels/${privateChannel.id}/consultations`)).status).toBe(
      403,
    );
    expect(
      (await member(`/api/app/organizations/${orgId}/channels/${privateChannel.id}/consultations/${consultationId}`))
        .status,
    ).toBe(403);

    // 3. Unknown channel -> 404 on both routes; unknown consultationId -> 404 on detail route.
    const missingChannelId = crypto.randomUUID();
    expect((await owner(`/api/app/organizations/${orgId}/channels/${missingChannelId}/consultations`)).status).toBe(
      404,
    );
    expect(
      (await owner(`/api/app/organizations/${orgId}/channels/${missingChannelId}/consultations/${consultationId}`))
        .status,
    ).toBe(404);
    expect((await owner(`${listPath}/${crypto.randomUUID()}`)).status).toBe(404);

    // 4. Member in channel sees consultations (200) with costUsd redacted (null); owner sees 200 with numeric costUsd.
    type ConsultItem = { id: string; usage: { tokens: number; costUsd: number | null } | null };
    const memberListRes = await member(listPath);
    expect(memberListRes.status).toBe(200);
    const memberList = (await memberListRes.json()) as { consultations: ConsultItem[] };
    expect(memberList.consultations).toHaveLength(1);
    expect(memberList.consultations[0]?.usage?.costUsd).toBeNull();

    const memberDetailRes = await member(detailPath);
    expect(memberDetailRes.status).toBe(200);
    const memberDetail = (await memberDetailRes.json()) as { consultation: ConsultItem };
    expect(memberDetail.consultation.usage?.costUsd).toBeNull();

    const ownerListRes = await owner(listPath);
    expect(ownerListRes.status).toBe(200);
    const ownerList = (await ownerListRes.json()) as { consultations: ConsultItem[] };
    expect(ownerList.consultations[0]?.usage?.costUsd).toBeGreaterThan(0);

    const ownerDetailRes = await owner(detailPath);
    expect(ownerDetailRes.status).toBe(200);
    const ownerDetail = (await ownerDetailRes.json()) as { consultation: ConsultItem };
    expect(ownerDetail.consultation.usage?.costUsd).toBeGreaterThan(0);

    // 5. Structural concurrency check: during both consultation routes, requireChannelAccess and canViewCost
    // execute concurrently (peak in-flight DB queries >= 2).
    const rawSession = (t.db as unknown as { session?: { client?: { query?: (...a: unknown[]) => Promise<unknown> } } })
      .session;
    const client = rawSession?.client;
    if (!client || typeof client.query !== "function") throw new Error("expected PGlite client.query");
    const origQuery = client.query.bind(client);

    for (const path of [listPath, detailPath]) {
      let inFlight = 0;
      let peakInFlight = 0;
      client.query = async (...args: unknown[]) => {
        inFlight++;
        if (inFlight > peakInFlight) peakInFlight = inFlight;
        // Yield a microtask + macrotask slice so concurrent Promise.all queries overlap deterministically.
        await Promise.resolve();
        try {
          return await origQuery(...args);
        } finally {
          inFlight--;
        }
      };
      try {
        const res = await owner(path);
        expect(res.status).toBe(200);
        expect(peakInFlight).toBeGreaterThanOrEqual(2);
      } finally {
        client.query = origQuery;
      }
    }
  });
});
