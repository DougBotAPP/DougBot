import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { countQueries, eq, schema } from "@dougbot/db";
import { createAgent, enableCaches, markCredentialRefused, shareCacheInvalidations } from "@dougbot/engine";
import { readCacheRule } from "../src/http/read-cache";
import { isAppMiddleware } from "../src/routes/app/context";
import { browser, createTestServer, joinByInvitation, ORIGIN, seedOrg, signUp, type TestServer } from "./harness";

const AGENT_DEFAULTS = { model: "claude-sonnet-5-6" };

let t: TestServer;
let stopShare: (() => void) | undefined;

beforeEach(async () => {
  enableCaches(true);
  t = await createTestServer({ env: { ALLOW_SIGNUP: "true" } });
  stopShare = shareCacheInvalidations(t.adapters.pubsub);
});
afterEach(async () => {
  stopShare?.();
  stopShare = undefined;
  enableCaches(false);
  await t.close();
});

const cacheOf = (res: Response) => res.headers.get("x-cache");

describe("mountApp CSRF middleware deduplication & enforcement", () => {
  test("appCsrf is mounted exactly once on /api/app/* and still enforces origin and content-type on all write methods", async () => {
    const csrfRoutes = t.app.routes.filter((r) => r.method === "ALL" && isAppMiddleware(r.handler, "csrf"));
    expect(csrfRoutes).toHaveLength(1);
    expect(csrfRoutes[0]?.path).toBe("/api/app/*");

    const owner = browser(t);
    await signUp(owner, "csrf-owner@example.com");
    const { orgId, channelId } = await seedOrg(owner);
    const cookie = owner.cookie();
    const msgUrl = `/api/app/organizations/${orgId}/channels/${channelId}/messages`;

    // 1. Missing Origin on POST -> 403 bad_origin
    const noOrigin = await t.app.request(msgUrl, {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ body: "blocked" }),
    });
    expect(noOrigin.status).toBe(403);
    expect(((await noOrigin.json()) as { error?: { code?: string } }).error?.code).toBe("bad_origin");

    // 2. Foreign Origin on POST, PUT, PATCH, DELETE -> 403 bad_origin
    const evilHeaders = { cookie, origin: "https://evil.example", "content-type": "application/json" };
    for (const [method, url] of [
      ["POST", msgUrl],
      ["PUT", `/api/app/organizations/${orgId}/me/sidebar/view`],
      ["PATCH", `/api/app/organizations/${orgId}`],
      ["DELETE", `/api/app/organizations/${orgId}/channels/${channelId}`],
    ] as const) {
      const res = await t.app.request(url, {
        method,
        headers: evilHeaders,
        ...(method === "DELETE" ? {} : { body: JSON.stringify({}) }),
      });
      expect(res.status).toBe(403);
      expect(((await res.json()) as { error?: { code?: string } }).error?.code).toBe("bad_origin");
    }

    // 3. Valid Origin but non-JSON content-type on POST -> 415 unsupported_media_type
    const wrongType = await t.app.request(msgUrl, {
      method: "POST",
      headers: { cookie, origin: ORIGIN, "content-type": "text/plain" },
      body: "not json",
    });
    expect(wrongType.status).toBe(415);
    expect(((await wrongType.json()) as { error?: { code?: string } }).error?.code).toBe("unsupported_media_type");

    // 4. Valid Origin + JSON succeeds
    const validPost = await t.app.request(msgUrl, {
      method: "POST",
      headers: { cookie, origin: ORIGIN, "content-type": "application/json" },
      body: JSON.stringify({ body: "allowed" }),
    });
    expect(validPost.status).toBe(201);

    // 5. Multipart upload: non-multipart path returns 415; multipart path blocks foreign Origin (403) and accepts valid Origin
    const nonMultipartForm = new FormData();
    nonMultipartForm.append("file", new File(["hello"], "hello.txt", { type: "text/plain" }));
    const blockedNonMultipart = await t.app.request(`/api/app/organizations/${orgId}/artifacts`, {
      method: "POST",
      headers: { cookie, origin: ORIGIN },
      body: nonMultipartForm,
    });
    expect(blockedNonMultipart.status).toBe(415);

    const uploadUrl = `/api/app/organizations/${orgId}/artifacts/files`;
    const formBad = new FormData();
    formBad.append("file", new File(["hello"], "hello.txt", { type: "text/plain" }));
    const badUpload = await t.app.request(uploadUrl, {
      method: "POST",
      headers: { cookie, origin: "https://evil.example" },
      body: formBad,
    });
    expect(badUpload.status).toBe(403);

    const formOk = new FormData();
    formOk.append("file", new File(["hello"], "hello.txt", { type: "text/plain" }));
    const okUpload = await t.app.request(uploadUrl, {
      method: "POST",
      headers: { cookie, origin: ORIGIN },
      body: formOk,
    });
    expect(okUpload.status).not.toBe(403);
    expect(okUpload.status).not.toBe(415);
    expect(okUpload.status).toBeLessThan(300);
  });
});

describe("GET /organizations/:orgId/ai-status read-cache & invalidation", () => {
  test("rule is registered, warm hit uses 0 SQL, viewer isolation holds, and all relevant mutations invalidate immediately", async () => {
    const owner = browser(t);
    await signUp(owner, "ai-owner@example.com");
    const { orgId } = await seedOrg(owner);
    const ownerId = ((await (await owner("/api/app/me")).json()) as { user: { id: string } }).user.id;
    const teammate = await joinByInvitation(t, owner, orgId, "ai-teammate@example.com");

    const path = `/api/app/organizations/${orgId}/ai-status`;
    const rule = readCacheRule(path);
    expect(rule).toMatchObject({ scope: "org", orgId, partKind: "list", ttlMs: 15_000 });

    // Create 12 agents to verify O(1) cold SQL too
    for (let i = 0; i < 12; i++) {
      await createAgent(
        t.db,
        ownerId,
        orgId,
        {
          handle: `bot-${i}`,
          name: `Bot ${i}`,
          model: i % 2 === 0 ? "auto" : "claude-sonnet-5-6",
          instructions: "help",
        },
        AGENT_DEFAULTS,
      );
    }

    // Cold MISS, then warm HIT with 0 SQL
    const miss = await countQueries(() => owner(path));
    expect(miss.result.status).toBe(200);
    expect(cacheOf(miss.result)).toBe("MISS");
    const missBody = await miss.result.json();

    const hit = await countQueries(() => owner(path));
    expect(hit.result.status).toBe(200);
    expect(cacheOf(hit.result)).toBe("HIT");
    expect(hit.queries).toBe(0);
    expect(await hit.result.json()).toEqual(missBody);

    // Viewer isolation: teammate gets a MISS (never owner's cached entry)
    const teamFirst = await teammate(path);
    expect(teamFirst.status).toBe(200);
    expect(cacheOf(teamFirst)).toBe("MISS");
    expect(cacheOf(await teammate(path))).toBe("HIT");

    const warm = async () => {
      await owner(path);
      expect(cacheOf(await owner(path))).toBe("HIT");
    };

    // 1. Credential HTTP mutation invalidates ai-status immediately (both owner and teammate)
    await warm();
    await teammate(path);
    expect(cacheOf(await teammate(path))).toBe("HIT");
    const credRes = await owner(`/api/app/organizations/${orgId}/credentials`, {
      json: { provider: "openai", label: "Key 1", apiKey: "sk-proj-test-key-12345678" },
    });
    expect(credRes.status).toBeLessThan(300);
    const credId = ((await credRes.json()) as { id: string }).id;
    expect(credId).toBeTruthy();
    expect(cacheOf(await owner(path))).toBe("MISS");
    expect(cacheOf(await teammate(path))).toBe("MISS");

    // 2. Worker-side markCredentialRefused (via CACHE_TOPIC) invalidates ai-status immediately
    await warm();
    await markCredentialRefused(t.db, orgId, credId);
    expect(cacheOf(await owner(path))).toBe("MISS");

    // 3. Agent HTTP mutation invalidates ai-status immediately
    const [agentRow] = await t.db
      .select({ id: schema.agents.id })
      .from(schema.agents)
      .where(eq(schema.agents.orgId, orgId));
    if (!agentRow) throw new Error("expected agent");
    await warm();
    const patchAgent = await owner(`/api/app/organizations/${orgId}/agents/${agentRow.id}`, {
      method: "PATCH",
      json: { model: "auto" },
    });
    expect(patchAgent.status).toBeLessThan(300);
    expect(cacheOf(await owner(path))).toBe("MISS");

    // 4. Org settings HTTP mutation invalidates ai-status immediately
    await warm();
    const patchOrg = await owner(`/api/app/organizations/${orgId}`, {
      method: "PATCH",
      json: { name: "Renamed Org" },
    });
    expect(patchOrg.status).toBeLessThan(300);
    expect(cacheOf(await owner(path))).toBe("MISS");

    // 5. Machine, account, agent status, and run events invalidate ai-status immediately
    for (const event of [
      { type: "machine.status", machineId: "m1", online: false },
      { type: "machine.updated", machineId: "m1", accounts: true },
      { type: "agent.status", agentId: agentRow.id, status: "idle" },
      { type: "run.finished", runId: crypto.randomUUID() },
    ]) {
      await warm();
      await t.adapters.pubsub.publish(`org:${orgId}`, event);
      expect(cacheOf(await owner(path))).toBe("MISS");
    }

    // 6. Cold SQL stays O(1) as more agents are added
    await t.adapters.pubsub.publish(`org:${orgId}`, { type: "agents.changed" });
    const cold12 = await countQueries(() => owner(path));
    expect(cacheOf(cold12.result)).toBe("MISS");

    for (let i = 0; i < 20; i++) {
      await createAgent(
        t.db,
        ownerId,
        orgId,
        {
          handle: `bot-extra-${i}`,
          name: `Bot Extra ${i}`,
          model: "auto",
          instructions: "help",
        },
        AGENT_DEFAULTS,
      );
    }
    await t.adapters.pubsub.publish(`org:${orgId}`, { type: "agents.changed" });
    const cold32 = await countQueries(() => owner(path));
    expect(cacheOf(cold32.result)).toBe("MISS");
    expect(cold32.queries).toBe(cold12.queries);
  });
});
