import { afterEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import type { request as httpsRequest } from "node:https";
import { brotliDecompressSync } from "node:zlib";
import {
  createMillionSendSender,
  createPostgresDatabaseDriver,
  createS3BlobStore,
  createWebPushSender,
  generateVapidKeys,
  MILLIONSEND_TIMEOUT_MS,
  OutboundAddressError,
  VAPID_JWT_TTL_SECONDS,
  vapidAuthorization,
} from "@dougbot/adapters";
import { eq, schema, tracingLogger } from "@dougbot/db";
import {
  ConflictError,
  createCachedAddressResolver,
  createVaultItem,
  deriveSecret,
  enableCaches,
  enqueueVaultSyncs,
  importVaultCsv,
  listUnreachedConnections,
  listUsableVault,
  listVault,
  listVaultPlaces,
  outboundFetch,
  runHasVaultContact,
  setUserBlocked,
  VAULT_SYNC_EVERY_MS,
  VAULT_SYNC_JOB,
  vaultPersonOfRun,
} from "@dougbot/engine";
import { BITWARDEN_KEY_TTL_MS } from "../../../packages/adapters/src/vault/bitwarden";
import {
  constantTimeEqual,
  decryptBytes,
  decryptString,
  deriveMasterKey,
  encryptBytes,
  encryptString,
  fromBase64,
  stretchMasterKey,
  toBase64,
  toHex,
} from "../../../packages/adapters/src/vault/bitwarden-crypto";
import { createBoundedAuthRateLimitStorage, sessionOf } from "../src/auth";
import { createHumanPasses } from "../src/http/human-pass";
import { readCacheRule } from "../src/http/read-cache";
import { createLogger } from "../src/logger";
import { createOperatorApp, OPERATOR_API_PREFIX } from "../src/operator/app";
import { BOOT_PARTS } from "../src/routes/app/boot";
import { browser, createTestServer, joinByInvitation, seedOrg, signUp, type TestServer } from "./harness";

let activeServer: TestServer | null = null;

afterEach(async () => {
  enableCaches(false);
  if (activeServer) {
    const srv = activeServer;
    activeServer = null;
    await srv.close();
  }
});

/** Records SQL statements executed via Drizzle during `work`. */
async function traceSql<T>(work: () => Promise<T>): Promise<{ result: T; queries: string[] }> {
  const queries: string[] = [];
  const prev = tracingLogger.logQuery;
  tracingLogger.logQuery = (query = "", _params: unknown[] = []) => {
    queries.push(query);
    prev();
  };
  try {
    const result = await work();
    return { result, queries };
  } finally {
    tracingLogger.logQuery = prev;
  }
}

describe("OpenAPI caching and pre-compression", () => {
  test("GET/HEAD /api/openapi.json caches JSON, weak ETag (304), and br/zstd/gzip encodings", async () => {
    activeServer = await createTestServer();
    const plainRes = await activeServer.app.request("/api/openapi.json", {
      headers: { "accept-encoding": "identity" },
    });
    expect(plainRes.status).toBe(200);
    const etag = plainRes.headers.get("etag");
    expect(etag).toMatch(/^W\/"[A-Za-z0-9_-]+"$/);
    expect(plainRes.headers.get("vary")).toContain("Accept-Encoding");
    expect(plainRes.headers.get("content-encoding")).toBeNull();
    const plainText = await plainRes.text();
    expect(plainText.length).toBeGreaterThan(100_000);

    // 304 Not Modified on matching weak ETag.
    const notMod = await activeServer.app.request("/api/openapi.json", {
      headers: { "if-none-match": etag as string },
    });
    expect(notMod.status).toBe(304);
    expect(notMod.headers.get("etag")).toBe(etag);
    expect(await notMod.text()).toBe("");

    // HEAD returns empty body with matching ETag and Content-Length.
    const headRes = await activeServer.app.request("/api/openapi.json", {
      method: "HEAD",
      headers: { "accept-encoding": "gzip" },
    });
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get("etag")).toBe(etag);
    expect(headRes.headers.get("content-encoding")).toBe("gzip");
    expect(Number(headRes.headers.get("content-length"))).toBeGreaterThan(0);
    expect((await headRes.arrayBuffer()).byteLength).toBe(0);

    // Brotli, zstd and gzip all decompress to byte-identical JSON.
    const brRes = await activeServer.app.request("/api/openapi.json", {
      headers: { "accept-encoding": "br, gzip" },
    });
    expect(brRes.status).toBe(200);
    expect(brRes.headers.get("content-encoding")).toBe("br");
    const brBuf = new Uint8Array(await brRes.arrayBuffer());
    expect(brBuf.byteLength).toBeLessThan(plainText.length / 4);
    expect(brotliDecompressSync(brBuf).toString("utf8")).toBe(plainText);

    const zstdRes = await activeServer.app.request("/api/openapi.json", {
      headers: { "accept-encoding": "zstd" },
    });
    expect(zstdRes.status).toBe(200);
    expect(zstdRes.headers.get("content-encoding")).toBe("zstd");
    expect(new TextDecoder().decode(Bun.zstdDecompressSync(new Uint8Array(await zstdRes.arrayBuffer())))).toBe(
      plainText,
    );

    const gzipRes = await activeServer.app.request("/api/openapi.json", {
      headers: { "accept-encoding": "gzip" },
    });
    expect(gzipRes.status).toBe(200);
    expect(gzipRes.headers.get("content-encoding")).toBe("gzip");
    expect(new TextDecoder().decode(Bun.gunzipSync(new Uint8Array(await gzipRes.arrayBuffer())))).toBe(plainText);
  });

  test("operator /openapi.json caches, negotiates compression, honors 304, and requires bearer auth", async () => {
    activeServer = await createTestServer();
    const opApp = createOperatorApp(
      { db: activeServer.db, config: activeServer.config, version: "test", log: createLogger("error") },
      "op-secret-token",
    );
    const unauth = await opApp.request(`${OPERATOR_API_PREFIX}/openapi.json`);
    expect(unauth.status).toBe(401);

    const authHeaders = { authorization: "Bearer op-secret-token" };
    const plain = await opApp.request(`${OPERATOR_API_PREFIX}/openapi.json`, {
      headers: { ...authHeaders, "accept-encoding": "identity" },
    });
    expect(plain.status).toBe(200);
    const etag = plain.headers.get("etag");
    expect(etag).toMatch(/^W\/"/);
    const text = await plain.text();

    const notMod = await opApp.request(`${OPERATOR_API_PREFIX}/openapi.json`, {
      headers: { ...authHeaders, "if-none-match": etag as string },
    });
    expect(notMod.status).toBe(304);

    const gzip = await opApp.request(`${OPERATOR_API_PREFIX}/openapi.json`, {
      headers: { ...authHeaders, "accept-encoding": "gzip" },
    });
    expect(gzip.status).toBe(200);
    expect(gzip.headers.get("content-encoding")).toBe("gzip");
    expect(new TextDecoder().decode(Bun.gunzipSync(new Uint8Array(await gzip.arrayBuffer())))).toBe(text);
  });
});

describe("Auth session hot path and O(1) bounded rate limiter", () => {
  test("direct session lookup uses 1 INNER JOIN SQL, rejects tampered cookies in 0 SQL, and revokes immediately", async () => {
    activeServer = await createTestServer({ env: { ALLOW_SIGNUP: "true" } });
    const owner = browser(activeServer);
    await signUp(owner, "auth-fast@example.com");
    const cookie = owner.cookie();

    // Tampered signature and missing cookie short-circuit without touching the DB.
    const noCookie = await traceSql(() => sessionOf(activeServer?.auth as never, new Headers()));
    expect(noCookie.result).toBeNull();
    expect(noCookie.queries).toHaveLength(0);

    const badSig = await traceSql(() =>
      sessionOf(
        activeServer?.auth as never,
        new Headers({ cookie: "better-auth.session_token=fake-token.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=" }),
      ),
    );
    expect(badSig.result).toBeNull();
    expect(badSig.queries).toHaveLength(0);

    // Valid cookie hits 1 single INNER JOIN SQL (caches disabled).
    const valid = await traceSql(() => sessionOf(activeServer?.auth as never, new Headers({ cookie })));
    expect(valid.result?.user.email).toBe("auth-fast@example.com");
    expect(valid.queries).toHaveLength(1);
    expect(valid.queries[0]?.toLowerCase()).toContain("inner join");

    // Sign-out immediately revokes the cookie even with caches enabled.
    enableCaches(true);
    expect((await owner("/api/app/me")).status).toBe(200);
    expect((await owner("/api/auth/sign-out", { json: {} })).status).toBe(200);
    const afterSignOut = await activeServer.app.request("/api/app/me", { headers: { cookie } });
    expect(afterSignOut.status).toBe(401);

    // Account block also revokes immediately (even with session cache enabled).
    const member = browser(activeServer);
    await signUp(member, "blocked-fast@example.com");
    await seedOrg(member);
    const me = (await (await member("/api/app/me")).json()) as { user: { id: string } };
    expect((await member("/api/app/me")).status).toBe(200);
    await setUserBlocked({ db: activeServer.db, pubsub: activeServer.adapters.pubsub }, me.user.id, {
      blocked: true,
      reason: null,
    });
    expect((await member("/api/app/me")).status).toBe(401);
  });

  test("createBoundedAuthRateLimitStorage enforces rolling window limits and caps memory", async () => {
    let clock = 10_000;
    const store = createBoundedAuthRateLimitStorage(4, () => clock);

    expect(await store.consume("ip1:/sign-in/email", { window: 60, max: 2 })).toEqual({
      allowed: true,
      retryAfter: null,
    });
    expect(await store.consume("ip1:/sign-in/email", { window: 60, max: 2 })).toEqual({
      allowed: true,
      retryAfter: null,
    });
    const blocked = await store.consume("ip1:/sign-in/email", { window: 60, max: 2 });
    expect(blocked.allowed).toBe(false);
    expect(blocked.retryAfter).toBeGreaterThan(0);

    // Window expiry resets counter cleanly.
    clock += 60_000;
    expect(await store.consume("ip1:/sign-in/email", { window: 60, max: 2 })).toEqual({
      allowed: true,
      retryAfter: null,
    });

    // Bounded capacity never exceeds maxEntries.
    for (let i = 0; i < 20; i++) {
      await store.consume(`ip-${i}:/sign-in/email`, { window: 60, max: 5 });
    }
    expect(store.size()).toBeLessThanOrEqual(4);
  });
});

describe("GET /boot deduplication and read-cache epoch narrowing", () => {
  test("cold GET /boot shares agents, settings, credentials, and skips empty active-runs recursive CTEs", async () => {
    activeServer = await createTestServer({ env: { ALLOW_SIGNUP: "true" } });
    const owner = browser(activeServer);
    await signUp(owner, "boot-owner@example.com");
    const { orgId } = await seedOrg(owner);

    const { result: bootRes, queries } = await traceSql(() => owner(`/api/app/organizations/${orgId}/boot`));
    expect(bootRes.status).toBe(200);
    const boot = (await bootRes.json()) as { parts: Record<string, { status: number; body: unknown }> };

    // Verify snapshot deduplication drastically reduced duplicate table scans & skipped empty recursive CTEs.
    const lower = queries.map((q) => q.replace(/\s+/g, " ").toLowerCase());
    const agentScans = lower.filter((q) => q.includes('from "agents"'));
    const simpleAgentScans = lower.filter(
      (q) =>
        q.startsWith("select ") &&
        q.includes(' from "agents" where ') &&
        !q.includes(" join ") &&
        !q.includes(" from agent_runs "),
    );
    const settingsScans = lower.filter((q) => q.includes('from "organization_settings"'));
    const simpleSettingsScans = lower.filter(
      (q) => q.startsWith("select ") && q.includes(' from "organization_settings" where ') && !q.includes(" join "),
    );
    const credScans = lower.filter((q) => q.includes('from "provider_credentials"'));
    const recursiveCtes = lower.filter((q) => q.startsWith("with recursive up("));

    // All 8 simple `agents` queries and all simple `organization_settings` queries across the 13 /boot sub-routes
    // collapse into 1 shared snapshot scan each; only distinct complex joins/subqueries remain.
    expect(simpleAgentScans.length).toBeLessThanOrEqual(1);
    expect(agentScans.length).toBeLessThanOrEqual(6);
    expect(simpleSettingsScans.length).toBeLessThanOrEqual(1);
    expect(settingsScans.length).toBeLessThanOrEqual(2);
    expect(credScans.length).toBeLessThanOrEqual(2);
    expect(recursiveCtes.length).toBe(0);

    // Every part matches its own route byte for byte.
    for (const name of Object.keys(BOOT_PARTS) as (keyof typeof BOOT_PARTS)[]) {
      const direct = await owner(`/api/app/organizations/${orgId}${BOOT_PARTS[name]}`);
      expect(boot.parts[name]?.status).toBe(direct.status);
      expect(boot.parts[name]?.body).toEqual(await direct.json());
    }
  });

  test("ordinary chat messages do not bust /boot org-wide, while structural mutations still invalidate /boot", async () => {
    enableCaches(true);
    activeServer = await createTestServer({ env: { ALLOW_SIGNUP: "true" } });
    const owner = browser(activeServer);
    await signUp(owner, "cache-owner@example.com");
    const { orgId, channelId } = await seedOrg(owner);
    const member = await joinByInvitation(activeServer, owner, orgId, "cache-member@example.com");
    const org = `/api/app/organizations/${orgId}`;

    expect(readCacheRule(`${org}/boot`)?.partKind).toBe("boot");

    // Warm both users' /boot and member's /channels.
    expect((await owner(`${org}/boot`)).headers.get("x-cache")).toBe("MISS");
    expect((await owner(`${org}/boot`)).headers.get("x-cache")).toBe("HIT");
    expect((await member(`${org}/boot`)).headers.get("x-cache")).toBe("MISS");
    expect((await member(`${org}/boot`)).headers.get("x-cache")).toBe("HIT");
    expect((await member(`${org}/channels`)).headers.get("x-cache")).toBe("MISS");
    expect((await member(`${org}/channels`)).headers.get("x-cache")).toBe("HIT");

    // Owner posts a regular chat message: /channels busts org-wide, owner's own /boot busts, member's /boot stays HIT!
    const msgRes = await owner(`${org}/channels/${channelId}/messages`, { json: { body: "ola time" } });
    expect(msgRes.status).toBeLessThan(300);
    expect((await member(`${org}/channels`)).headers.get("x-cache")).toBe("MISS");
    expect((await owner(`${org}/boot`)).headers.get("x-cache")).toBe("MISS");
    expect((await member(`${org}/boot`)).headers.get("x-cache")).toBe("HIT");

    // Pub/sub chat activity also leaves member's /boot warm.
    await activeServer.adapters.pubsub.publish(`channel:${channelId}`, { type: "message.created" });
    expect((await member(`${org}/boot`)).headers.get("x-cache")).toBe("HIT");

    // Structural org mutation (creating a channel) MUST invalidate member's /boot!
    expect((await owner(`${org}/channels`, { json: { name: "design" } })).status).toBeLessThan(300);
    expect((await member(`${org}/boot`)).headers.get("x-cache")).toBe("MISS");
    expect((await member(`${org}/boot`)).headers.get("x-cache")).toBe("HIT");

    // Member's own channel read marks unread count changed -> invalidates member's /boot.
    expect((await member(`${org}/channels/${channelId}/read`, { json: {} })).status).toBeLessThan(300);
    expect((await member(`${org}/boot`)).headers.get("x-cache")).toBe("MISS");
  });
});

describe("Bitwarden native crypto, sync interval resonance, and Vault engine optimizations", () => {
  test("native Argon2id, HKDF-Expand, AES-256-CBC/HMAC and base64/hex helpers round-trip and reject tampering", async () => {
    const master = await deriveMasterKey("correct-horse-battery", "  User@Example.COM ", {
      type: "argon2id",
      iterations: 2,
      memoryMiB: 16,
      parallelism: 1,
    });
    expect(master.byteLength).toBe(32);
    // Deterministic across invocations with trimmed/lowercased salt.
    const masterAgain = await deriveMasterKey("correct-horse-battery", "user@example.com", {
      type: "argon2id",
      iterations: 2,
      memoryMiB: 16,
      parallelism: 1,
    });
    expect(constantTimeEqual(master, masterAgain)).toBe(true);

    const key = stretchMasterKey(master);
    expect(key.encKey.byteLength).toBe(32);
    expect(key.macKey.byteLength).toBe(32);
    expect(constantTimeEqual(key.encKey, key.macKey)).toBe(false);

    const enc = encryptString("hello bitwarden 🚀", key);
    expect(enc.startsWith("2.")).toBe(true);
    expect(decryptString(enc, key)).toBe("hello bitwarden 🚀");

    // Tampering with ciphertext fails MAC check before decrypting.
    const parts = enc.slice(2).split("|");
    const tamperedData = fromBase64(parts[1] ?? "") as Uint8Array;
    tamperedData[0] = (tamperedData[0] ?? 0) ^ 0xff;
    const badMac = `2.${parts[0]}|${toBase64(tamperedData)}|${parts[2]}`;
    expect(() => decryptBytes(badMac, key)).toThrow("Bitwarden crypto: mac");

    // Strict base64 & hex helpers.
    expect(fromBase64("not-valid!")).toBeNull();
    expect(fromBase64("AAA")).toBeNull();
    expect(toHex(new Uint8Array([0x00, 0x0a, 0xff]))).toBe("000aff");
    expect(encryptBytes(new Uint8Array([1, 2, 3]), key).startsWith("2.")).toBe(true);
  });

  test("periodic vault sync interval stays strictly below Bitwarden session key TTL (no 10-min miss resonance)", () => {
    expect(VAULT_SYNC_EVERY_MS).toBeLessThan(BITWARDEN_KEY_TTL_MS);
  });

  test("Vault engine deduplicates vault_list scans, filters runHasVaultContact, batches CSV updates and outbox syncs", async () => {
    activeServer = await createTestServer({ env: { ALLOW_SIGNUP: "true" } });
    const owner = browser(activeServer);
    await signUp(owner, "vault-owner@example.com");
    const { orgId, agentId, channelId } = await seedOrg(owner);
    const me = (await (await owner("/api/app/me")).json()) as { user: { id: string } };
    const vaultDeps = {
      db: activeServer.db,
      keyWrapper: activeServer.adapters.keyWrapper,
      keyWrappers: [activeServer.adapters.keyWrapper],
      sources: {},
      pubsub: activeServer.adapters.pubsub,
    };

    // Seed logins (no contacts yet).
    const firstCsv = [
      "name,url,username,password",
      "GitHub,https://github.com,octocat,pass-1",
      "Linear,https://linear.app,octocat,pass-2",
      "Vercel,https://vercel.com,octocat,pass-3",
    ].join("\n");
    const imported = await importVaultCsv(vaultDeps, me.user.id, orgId, {
      csv: firstCsv,
      scope: "personal",
      dryRun: false,
    });
    expect(imported).toMatchObject({ added: 3, updated: 0 });

    // Create a triggering person message + run for the owner so `vaultPersonOfRun` resolves the owner.
    const [triggerMsg] = await activeServer.db
      .insert(schema.messages)
      .values({
        orgId,
        channelId,
        authorType: "person",
        authorUserId: me.user.id,
        body: "@dev list vault logins",
      })
      .returning();
    if (!triggerMsg) throw new Error("missing trigger message");
    const [runRow] = await activeServer.db
      .insert(schema.agentRuns)
      .values({
        orgId,
        agentId,
        channelId,
        threadRootId: triggerMsg.id,
        triggerMessageId: triggerMsg.id,
        trigger: "mention",
        hop: 0,
        status: "running",
      })
      .returning();
    const run = { orgId, agentId, runId: runRow?.id as string, channelId, triggerMessageId: triggerMsg.id };

    // 1. `runHasVaultContact` returns false using 1 filtered query and 0 `vault_connections` scans.
    const contactCheck = await traceSql(() => runHasVaultContact(vaultDeps, run));
    expect(contactCheck.result).toBe(false);
    expect(contactCheck.queries.filter((q) => q.includes('"vault_connections"'))).toHaveLength(0);

    // 2. Sharing `person` across `listUsableVault` -> `listVaultPlaces` -> `listUnreachedConnections` runs 1 connection scan.
    const person = await vaultPersonOfRun(activeServer.db, run);
    const listTrace = await traceSql(async () => {
      const items = await listUsableVault(vaultDeps, run, {}, person);
      const places = await listVaultPlaces(vaultDeps, run, person);
      const unreached = await listUnreachedConnections(vaultDeps, run, person);
      return { items, places, unreached };
    });
    expect(listTrace.result.items).toHaveLength(3);
    expect(listTrace.result.places.length).toBeGreaterThanOrEqual(1);
    expect(listTrace.queries.filter((q) => q.includes('from "vault_connections"'))).toHaveLength(1);

    // 3. CSV re-import with 3 updated passwords executes 1 batched UPDATE (not 3 separate UPDATEs).
    const updatedCsv = [
      "name,url,username,password",
      "GitHub,https://github.com,octocat,pass-1-new",
      "Linear,https://linear.app,octocat,pass-2-new",
      "Vercel,https://vercel.com,octocat,pass-3-new",
    ].join("\n");
    const updateTrace = await traceSql(() =>
      importVaultCsv(vaultDeps, me.user.id, orgId, { csv: updatedCsv, scope: "personal", dryRun: false }),
    );
    expect(updateTrace.result).toMatchObject({ added: 0, updated: 3 });
    expect(updateTrace.queries.filter((q) => q.toLowerCase().includes('update "vault_items"'))).toHaveLength(1);

    // Optimistic concurrency: bumping secretVersion mid-flight fails with ConflictError.
    const storedBefore = (await listVault(vaultDeps, me.user.id, orgId)).items;
    expect(storedBefore).toHaveLength(3);
    const srv = activeServer;
    const slowWrapper = {
      ...srv.adapters.keyWrapper,
      wrap: async (dataKey: Uint8Array, aad: string) => {
        if (storedBefore[0]) {
          await srv.db
            .update(schema.vaultItems)
            .set({ secretVersion: 99 })
            .where(eq(schema.vaultItems.id, storedBefore[0].id));
        }
        return srv.adapters.keyWrapper.wrap(dataKey, aad);
      },
    };
    const conflictCsv = ["name,url,username,password", "GitHub,https://github.com,octocat,pass-1-v3"].join("\n");
    await expect(
      importVaultCsv({ ...vaultDeps, keyWrapper: slowWrapper }, me.user.id, orgId, {
        csv: conflictCsv,
        scope: "personal",
        dryRun: false,
      }),
    ).rejects.toBeInstanceOf(ConflictError);

    // 4. `enqueueVaultSyncs` inserts multiple due connections in 1 batched outbox INSERT.
    const staleAt = new Date(Date.now() - 30 * 60_000);
    await activeServer.db.insert(schema.vaultConnections).values([
      {
        orgId,
        kind: "bitwarden",
        label: "Agents A",
        secretCiphertext: "c1",
        wrappedDataKey: "k1",
        kekId: "local:v1",
        syncedAt: staleAt,
      },
      {
        orgId,
        kind: "bitwarden",
        label: "Agents B",
        secretCiphertext: "c2",
        wrappedDataKey: "k2",
        kekId: "local:v1",
        syncedAt: staleAt,
      },
    ]);
    const syncTrace = await traceSql(() => enqueueVaultSyncs(activeServer?.db as never, new Date()));
    expect(syncTrace.result).toBe(2);
    expect(syncTrace.queries.filter((q) => q.toLowerCase().includes('insert into "outbox"'))).toHaveLength(1);
    const queued = await activeServer.db.select().from(schema.outbox).where(eq(schema.outbox.kind, VAULT_SYNC_JOB));
    expect(queued).toHaveLength(2);

    // Verify `runHasVaultContact` returns true once a contact exists.
    await createVaultItem(vaultDeps, me.user.id, orgId, {
      kind: "contact",
      scope: "personal",
      title: "Acme",
      contact: { company: "Acme" },
    });
    expect(await runHasVaultContact(vaultDeps, run)).toBe(true);
  });
});

describe("Outbound adapters and crypto hygiene", () => {
  test("createCachedAddressResolver caches verified public IPs, never caches blocked IPs, and outboundFetch keeps rebinding protection", async () => {
    let now = 1_000;
    let calls = 0;
    const resolver = createCachedAddressResolver(
      async (host) => {
        calls++;
        if (host === "private.example") return [{ address: "10.0.0.5", family: 4 }];
        if (host === "empty.example") return [];
        return [{ address: "93.184.216.34", family: 4 }];
      },
      { ttlMs: 15_000, maxEntries: 2, now: () => now },
    );

    // Cached public resolution.
    expect(await resolver("public.example")).toEqual([{ address: "93.184.216.34", family: 4 }]);
    expect(await resolver("PUBLIC.EXAMPLE")).toEqual([{ address: "93.184.216.34", family: 4 }]);
    expect(calls).toBe(1);

    // Expired entry re-resolves.
    now += 15_000;
    await resolver("public.example");
    expect(calls).toBe(2);

    // Blocked and empty addresses are NEVER cached.
    await resolver("private.example");
    await resolver("private.example");
    await resolver("empty.example");
    await resolver("empty.example");
    expect(calls).toBe(6);

    // Injected `resolveHost` in `outboundFetch` still detects DNS rebinding on consecutive calls (no real network).
    const replies = [["93.184.216.34"], ["127.0.0.1"]];
    const fakeReq = ((_options: Record<string, unknown>, callback: (res: unknown) => void) => {
      const req = Object.assign(new EventEmitter(), {
        end: () => {
          const res = Object.assign(new EventEmitter(), {
            statusCode: 200,
            headers: {},
            pause: () => {},
            resume: () => {},
            destroy: () => {},
          });
          queueMicrotask(() => {
            callback(res);
            res.emit("data", Buffer.from("ok"));
            res.emit("end");
            req.emit("close");
          });
        },
        destroy: () => {},
      });
      return req;
    }) as unknown as typeof httpsRequest;
    const guarded = outboundFetch({
      resolveHost: async () => replies.shift() ?? ["127.0.0.1"],
      request: fakeReq,
    });
    expect(await (await guarded("https://rebind.example/secret")).text()).toBe("ok");
    const secondErr = await guarded("https://rebind.example/secret").then(
      () => null,
      (e: unknown) => e,
    );
    expect(secondErr).toBeInstanceOf(OutboundAddressError);
  });

  test("S3 caches daily SigV4 signing key and cancels response bodies on put/delete", async () => {
    let cancelled = 0;
    const makeRes = (status: number) => {
      const body = new ReadableStream({
        start(c) {
          c.enqueue(new Uint8Array([60, 47, 62]));
        },
        cancel() {
          cancelled++;
        },
      });
      return new Response(body, { status });
    };
    let day = new Date("2026-10-14T12:00:00Z");
    const store = createS3BlobStore(
      {
        endpoint: "https://s3.example.com",
        region: "us-east-1",
        bucket: "files",
        accessKeyId: "AKIA_TEST",
        secretAccessKey: "secret-key",
        pathStyle: true,
      },
      {
        now: () => day,
        fetch: async () => makeRes(200),
      },
    );

    const url1 = await store.signedUrl("a/b.txt", { expiresInSeconds: 60 });
    const url2 = await store.signedUrl("a/b.txt", { expiresInSeconds: 60 });
    expect(url1).toBe(url2);
    day = new Date("2026-10-15T12:00:00Z");
    const urlNextDay = await store.signedUrl("a/b.txt", { expiresInSeconds: 60 });
    expect(urlNextDay).not.toBe(url1);

    await store.put("a/b.txt", new Uint8Array([1, 2]), { contentType: "text/plain" });
    await store.delete("a/b.txt");
    expect(cancelled).toBe(2);
  });

  test("Web Push caches ES256 VAPID JWT per origin/subject/keys and cancels 2xx bodies", async () => {
    const keys = { ...generateVapidKeys(), subject: "mailto:ops@example.com" };
    const t0 = Date.UTC(2026, 9, 27, 12, 0, 0);
    const h1 = await vapidAuthorization("https://fcm.googleapis.com/fcm/send/sub-1", keys, t0);
    const h2 = await vapidAuthorization("https://fcm.googleapis.com/fcm/send/sub-2", keys, t0 + 60_000);
    expect(h2).toBe(h1);

    // Different origin gets its own JWT.
    const hOtherOrigin = await vapidAuthorization("https://web.push.apple.com/sub-1", keys, t0 + 60_000);
    expect(hOtherOrigin).not.toBe(h1);

    // Past the 11h refresh margin mints a fresh JWT.
    const hRefreshed = await vapidAuthorization(
      "https://fcm.googleapis.com/fcm/send/sub-1",
      keys,
      t0 + (VAPID_JWT_TTL_SECONDS - 3600) * 1000,
    );
    expect(hRefreshed).not.toBe(h1);

    // 2xx response body is cancelled for keep-alive reuse.
    let cancelled = 0;
    const sender = createWebPushSender({
      vapid: async () => keys,
      fetch: (async () =>
        new Response(
          new ReadableStream({
            start(c) {
              c.enqueue(new Uint8Array([111, 107]));
            },
            cancel() {
              cancelled++;
            },
          }),
          { status: 201 },
        )) as unknown as typeof fetch,
    });
    const browserKey = generateVapidKeys();
    const res = await sender.send({
      endpoint: "https://fcm.googleapis.com/fcm/send/sub-1",
      keys: { p256dh: browserKey.publicKey, auth: Buffer.alloc(16, 3).toString("base64url") },
      payload: { ok: true },
    });
    expect(res.ok).toBe(true);
    expect(cancelled).toBe(1);
  });

  test("MillionSend email sender passes AbortSignal timeout and drains unused response bodies", async () => {
    expect(MILLIONSEND_TIMEOUT_MS).toBe(30_000);
    let cancelled = 0;
    const signals: (AbortSignal | null | undefined)[] = [];
    const makeStreamRes = (status: number) =>
      new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(new Uint8Array([123, 125]));
          },
          cancel() {
            cancelled++;
          },
        }),
        { status },
      );

    const sender = createMillionSendSender({
      apiKey: "ms_test",
      from: "bot@example.com",
      timeoutMs: 5_000,
      fetch: (async (_url: string | URL | Request, init?: RequestInit) => {
        signals.push(init?.signal);
        return makeStreamRes(init?.method === "POST" ? 409 : 200);
      }) as typeof fetch,
    });

    const dup = await sender.send({
      to: ["a@example.com"],
      subject: "Hi",
      html: "<p>Hi</p>",
      text: "Hi",
      idempotencyKey: "k1",
    });
    expect(dup.id).toBe("duplicate:k1");
    await sender.saveContact?.({ email: "a@example.com", properties: { k: "v" } });

    expect(signals).toHaveLength(3);
    for (const s of signals) expect(s).toBeInstanceOf(AbortSignal);
    // 409 on send, 409 on POST /contacts, and 200 on PATCH /contacts all drained/cancelled.
    expect(cancelled).toBe(3);
  });

  test("createPostgresDatabaseDriver coalesces SET LOCAL settings into 1 roundtrip", async () => {
    const sent: string[] = [];
    const connect = (() => ({
      begin: async (_mode: string, fn: (tx: unknown) => Promise<unknown>) =>
        fn({
          unsafe: (text: string) => {
            sent.push(text);
            return Object.assign(Promise.resolve([]), { values: async () => Object.assign([], { columns: [] }) });
          },
        }),
      end: async () => {},
    })) as never;

    const client = await createPostgresDatabaseDriver({ connect }).open({
      host: "db.example.com",
      address: "93.184.216.34",
      port: 5432,
      database: "app",
      username: "reader",
      password: "x",
      sslmode: "require",
    });
    await client.readOnly({ statementTimeoutMs: 5_000, searchPath: "public" }, async (run) => {
      await run("select 1");
    });

    const setLocals = sent.filter((s) => s.startsWith("set local"));
    expect(setLocals).toHaveLength(1);
    expect(setLocals[0]).toContain("statement_timeout = 5000");
    expect(setLocals[0]).toContain("standard_conforming_strings = on");
    expect(setLocals[0]).toContain("search_path = 'public'");
  });

  test("deriveSecret caches deterministically and createHumanPasses bounds memory in O(1)", () => {
    const a = deriveSecret("master-secret-alpha", "human-pass");
    const b = deriveSecret("master-secret-alpha", "human-pass");
    const c = deriveSecret("master-secret-alpha", "sessions");
    expect(a).toBe(b);
    expect(a).not.toBe(c);
    // Overflowing the 128-entry cache still returns identical derived secrets.
    for (let i = 0; i < 160; i++) {
      expect(deriveSecret(`secret-${i}`, "human-pass")).toHaveLength(64);
    }
    expect(deriveSecret("master-secret-alpha", "human-pass")).toBe(a);

    // Bounded human passes evict expired/oldest entries in O(1) while enforcing per-pass use cap.
    let now = 50_000;
    const passes = createHumanPasses("pass-secret", () => now, 3);
    const p1 = passes.issue("a@example.com", "1.2.3.4");
    for (let i = 0; i < 5; i++) {
      expect(passes.accepts(p1, { action: "sign-in", email: "a@example.com", network: "1.2.3.4" })).toBe(true);
    }
    expect(passes.accepts(p1, { action: "sign-in", email: "a@example.com", network: "1.2.3.4" })).toBe(false);

    // Issuing and accepting more than `maxEntries` unique passes succeeds without error.
    for (let i = 0; i < 10; i++) {
      const p = passes.issue(`u${i}@example.com`, "1.2.3.4");
      expect(passes.accepts(p, { action: "sign-in", email: `u${i}@example.com`, network: "1.2.3.4" })).toBe(true);
      now += 1000;
    }
  });
});
