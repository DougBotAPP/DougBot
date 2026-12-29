import { afterEach, describe, expect, test } from "bun:test";
import { gunzipSync, zstdDecompressSync } from "node:zlib";
import {
  type AgentMailAdapter,
  createFakeZimMedia,
  createMemoryBlobStore,
  createWalletRelayClient,
  type MailConnector,
  type WalletRelayIdentity,
} from "@dougbot/adapters";
import { and, eq, schema } from "@dougbot/db";
import { createIssue, insertMessage } from "@dougbot/engine";
import { statementsDuring } from "../../../packages/db/test/pglite";
import { createRouteTimings, MAX_ROUTES, OTHER_ROUTE } from "../src/http/route-timings";
import { withSharedPreview } from "../src/http/shared-page";
import { loggedPath } from "../src/logger";
import { parseBrowserClientFrame, parseFrameSocketMessage } from "../src/realtime/browser";
import { serviceOfPath } from "../src/routes/wallet-relay/kit";
import { browser, createTestServer, joinByInvitation, ORIGIN, seedOrg, signUp, type TestServer } from "./harness";

const openServers: TestServer[] = [];
async function startServer(options?: Parameters<typeof createTestServer>[0]): Promise<TestServer> {
  const s = await createTestServer(options);
  openServers.push(s);
  return s;
}

afterEach(async () => {
  while (openServers.length > 0) {
    await openServers.pop()?.close();
  }
});

/** Smallest valid JPEG-shaped bytes (SOI, scan, EOI) accepted by `setChannelIcon`. */
const SMALL_JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xda, 0x00, 0x02, 0x01, 0xff, 0xd9]);

/** Build a valid multipart MIME email with a single attachment. */
function buildMimeWithAttachment(filename: string, payload: Uint8Array): Uint8Array {
  const b64 = Buffer.from(payload).toString("base64");
  const mime = [
    "From: sender@example.com",
    "To: bot@mail.example.com",
    "Subject: Report",
    "MIME-Version: 1.0",
    'Content-Type: multipart/mixed; boundary="BOUND"',
    "",
    "--BOUND",
    "Content-Type: text/plain; charset=utf-8",
    "",
    "See attachment.",
    "--BOUND",
    `Content-Type: application/octet-stream; name="${filename}"`,
    `Content-Disposition: attachment; filename="${filename}"`,
    "Content-Transfer-Encoding: base64",
    "",
    b64,
    "--BOUND--",
    "",
  ].join("\r\n");
  return new TextEncoder().encode(mime);
}

describe("HTTP caching, single-flight TTS, Range, and static precompression", () => {
  test("desktop/picture returns weak ETag + 304 on conditional revalidation and enforces auth", async () => {
    const t = await startServer({ env: { ALLOW_SIGNUP: "true" } });
    const owner = browser(t);
    await signUp(owner, "owner@example.com");
    const { orgId, agentId } = await seedOrg(owner);
    const member = await joinByInvitation(t, owner, orgId, "member@example.com");

    const path = `/api/app/organizations/${orgId}/agents/${agentId}/desktop/picture`;
    const first = await owner(path);
    expect(first.status).toBe(200);
    const etag = first.headers.get("etag");
    expect(etag).toMatch(/^W\/".+"$/);
    expect(first.headers.get("cache-control")).toBe("private, no-cache");
    const payload = (await first.json()) as { picture: unknown; reason: string | null };
    expect(payload.picture).toBeNull();

    // Conditional exact and comma-separated ETag hits return 304 with empty body.
    const hit = await owner(path, { headers: { "if-none-match": etag ?? "" } });
    expect(hit.status).toBe(304);
    expect(hit.headers.get("etag")).toBe(etag);
    expect((await hit.arrayBuffer()).byteLength).toBe(0);

    const multiHit = await owner(path, { headers: { "if-none-match": `"other", ${etag}` } });
    expect(multiHit.status).toBe(304);

    const miss = await owner(path, { headers: { "if-none-match": 'W/"stale"' } });
    expect(miss.status).toBe(200);
    expect(await miss.json()).toEqual(payload);

    // Non-authorized member still gets 403 even with If-None-Match: *.
    const denied = await member(path, { headers: { "if-none-match": "*" } });
    expect(denied.status).toBe(403);
  });

  test("channel-icons returns ETag, serves 304 with 0 blob reads, rejects non-members and deleted icons", async () => {
    const t = await startServer({ env: { ALLOW_SIGNUP: "true" } });
    const owner = browser(t);
    await signUp(owner, "owner@example.com");
    const { orgId } = await seedOrg(owner);
    const made = await owner(`/api/app/organizations/${orgId}/channels`, { json: { name: "design" } });
    const { id: channelId } = (await made.json()) as { id: string };

    const put = await owner(`/api/app/organizations/${orgId}/channels/${channelId}/icon`, {
      method: "PUT",
      json: { imageBase64: Buffer.from(SMALL_JPEG).toString("base64"), contentType: "image/jpeg" },
    });
    expect(put.status).toBe(200);
    const { icon } = (await put.json()) as { icon: string };

    let blobGets = 0;
    const origGet = t.platformBlobs.get.bind(t.platformBlobs);
    t.platformBlobs.get = async (key) => {
      blobGets += 1;
      return origGet(key);
    };

    const res200 = await owner(icon);
    expect(res200.status).toBe(200);
    const etag = res200.headers.get("etag");
    expect(etag).toMatch(/^"[0-9a-f]{16}\.jpg"$/);
    expect(res200.headers.get("cache-control")).toBe("private, max-age=31536000, immutable");
    expect(blobGets).toBe(1);

    // Conditional revalidation skips blob storage completely.
    const res304 = await owner(icon, { headers: { "if-none-match": etag ?? "" } });
    expect(res304.status).toBe(304);
    expect(res304.headers.get("etag")).toBe(etag);
    expect((await res304.arrayBuffer()).byteLength).toBe(0);
    expect(blobGets).toBe(1);

    // Stranger with matching ETag still gets 404 (no oracle / auth bypass).
    const stranger = browser(t);
    await signUp(stranger, "stranger@example.com");
    expect((await stranger(icon, { headers: { "if-none-match": etag ?? "" } })).status).toBe(404);

    // After removing the icon, stale ETag must NOT return 304.
    expect(
      (await owner(`/api/app/organizations/${orgId}/channels/${channelId}/icon`, { method: "DELETE" })).status,
    ).toBe(204);
    expect((await owner(icon, { headers: { "if-none-match": etag ?? "" } })).status).toBe(404);
  });

  test("agent-mail attachments support ETag/304 (0 blob reads), Range 206/416, and prevent 404/auth oracles", async () => {
    const innerBlobs = createMemoryBlobStore();
    let blobGets = 0;
    const trackedBlobs = {
      ...innerBlobs,
      get kind() {
        return innerBlobs.kind;
      },
      async get(key: string) {
        blobGets += 1;
        return innerBlobs.get(key);
      },
    };
    const agentMail: AgentMailAdapter = {
      domain: "mail.example.com",
      secret: "test-agent-mail-secret",
      sends: false,
      blobs: trackedBlobs,
      connector: {} as MailConnector,
    };
    const t = await startServer({
      env: { ALLOW_SIGNUP: "true" },
      mail: { composio: null, imap: null, agentMail },
    });
    const owner = browser(t);
    await signUp(owner, "owner@example.com");
    const { orgId, agentId } = await seedOrg(owner);
    const member = await joinByInvitation(t, owner, orgId, "member@example.com");
    const { user } = (await (await owner("/api/app/me")).json()) as { user: { id: string } };

    const [mailAcc] = await t.db
      .insert(schema.mailAccounts)
      .values({
        orgId,
        provider: "agentmail",
        via: "agentmail",
        address: "bot.acme@mail.example.com",
        label: "Bot",
        status: "active",
        agentId,
        createdByUserId: user.id,
      })
      .returning();
    if (!mailAcc) throw new Error("Missing mail account");
    const attPayload = new TextEncoder().encode("0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ");
    const rawMime = buildMimeWithAttachment("data.bin", attPayload);
    const rawKey = `agent-mail/${orgId}/msg-1.eml`;
    await innerBlobs.put(rawKey, rawMime, { contentType: "message/rfc822" });

    const [msg] = await t.db
      .insert(schema.agentMailMessages)
      .values({
        orgId,
        accountId: mailAcc.id,
        deliveryId: "del-1",
        folder: "inbox",
        subject: "Report",
        sentAt: new Date(),
        attachments: [
          { index: 0, filename: "data.bin", contentType: "application/octet-stream", size: attPayload.length },
        ],
        rawKey,
        size: rawMime.byteLength,
      })
      .returning();
    if (!msg) throw new Error("Missing mail message");

    const url = `/api/app/organizations/${orgId}/agents/${agentId}/mailbox/messages/${msg.id}/attachments/0`;
    const full = await owner(url);
    expect(full.status).toBe(200);
    expect(await full.text()).toBe("0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ");
    const etag = full.headers.get("etag");
    expect(etag).toBe(`"mail-att-${msg.id}-0"`);
    expect(full.headers.get("accept-ranges")).toBe("bytes");
    expect(full.headers.get("content-disposition")).toContain("data.bin");
    expect(full.headers.get("cache-control")).toBe("private, no-cache");
    expect(blobGets).toBe(1);

    // Conditional revalidation returns 304 without touching blob store or mailparser.
    const cached = await owner(url, { headers: { "if-none-match": etag ?? "" } });
    expect(cached.status).toBe(304);
    expect((await cached.arrayBuffer()).byteLength).toBe(0);
    expect(blobGets).toBe(1);

    // Byte range 206 and unsatisfiable 416.
    const partial = await owner(url, { headers: { range: "bytes=0-9" } });
    expect(partial.status).toBe(206);
    expect(partial.headers.get("content-range")).toBe(`bytes 0-9/${attPayload.length}`);
    expect(await partial.text()).toBe("0123456789");
    expect(blobGets).toBe(2);

    const badRange = await owner(url, { headers: { range: "bytes=999-1000" } });
    expect(badRange.status).toBe(416);

    // Non-manager gets 403 even with matching ETag (no oracle).
    const denied = await member(url, { headers: { "if-none-match": etag ?? "" } });
    expect(denied.status).toBe(403);

    // Non-existent attachment index with guessed ETag returns 404 (never 304).
    const missingUrl = `/api/app/organizations/${orgId}/agents/${agentId}/mailbox/messages/${msg.id}/attachments/1`;
    expect((await owner(missingUrl, { headers: { "if-none-match": `"mail-att-${msg.id}-1"` } })).status).toBe(404);
  });

  test("doug-central briefing audio deduplicates concurrent TTS calls (single-flight), serves Range 206, and 304s on ETag", async () => {
    let speakCalls = 0;
    const mp3 = new Uint8Array(4096);
    for (let i = 0; i < mp3.length; i++) mp3[i] = i & 0xff;
    let savedIdentity: WalletRelayIdentity | null = { instanceId: "inst-1", secret: "sec-1" };
    const relayClient = createWalletRelayClient({
      url: "https://relay.test/api/wallet-relay/v1",
      publicUrl: ORIGIN,
      version: "test",
      credentials: {
        get: async () => savedIdentity,
        save: async (id) => {
          savedIdentity = id;
          return id;
        },
      },
      fetch: (async (input: string | URL | Request) => {
        const u = input instanceof Request ? input.url : String(input);
        if (u.endsWith("/services")) {
          return Response.json({
            pricing: { creditsPerUsd: 1000, marginBps: 0 },
            services: [{ id: "tts" }],
          });
        }
        if (u.endsWith("/speech/speak")) {
          speakCalls += 1;
          await Bun.sleep(40);
          return new Response(mp3, {
            status: 200,
            headers: { "content-type": "audio/mpeg", "content-length": String(mp3.byteLength) },
          });
        }
        return new Response("not found", { status: 404 });
      }) as typeof fetch,
    });
    // Mark relay as available before hitting briefing audio.
    await relayClient.services();

    const fakeMedia = { ...createFakeZimMedia({ credits: 100 }), mode: "relay" as const };
    const t = await startServer({ env: { ALLOW_SIGNUP: "true" }, walletRelay: relayClient, zimMedia: fakeMedia });
    const ana = browser(t);
    await signUp(ana, "ana@example.com");
    const { orgId } = await seedOrg(ana);

    const path = `/api/app/doug-central/briefing/${orgId}/audio`;
    // Fire 8 concurrent requests: 1 Safari probe (`bytes=0-1`) + 7 full fetches.
    const responses = await Promise.all([
      ana(path, { headers: { range: "bytes=0-1" } }),
      ...Array.from({ length: 7 }, () => ana(path)),
    ]);

    expect(speakCalls).toBe(1);

    const probe = responses[0];
    if (!probe) throw new Error("Missing probe response");
    expect(probe.status).toBe(206);
    expect(probe.headers.get("content-range")).toBe(`bytes 0-1/${mp3.byteLength}`);
    expect(probe.headers.get("accept-ranges")).toBe("bytes");
    expect(new Uint8Array(await probe.arrayBuffer())).toEqual(mp3.subarray(0, 2));

    const etag = probe.headers.get("etag");
    expect(etag).toMatch(/^"[0-9a-f]{16}"$/);

    for (const full of responses.slice(1)) {
      expect(full.status).toBe(200);
      expect(full.headers.get("etag")).toBe(etag);
      expect((await full.arrayBuffer()).byteLength).toBe(mp3.byteLength);
    }

    // Subsequent conditional request hits 304 with 0 bytes and 0 new TTS calls.
    const replay = await ana(path, { headers: { "if-none-match": etag ?? "" } });
    expect(replay.status).toBe(304);
    expect((await replay.arrayBuffer()).byteLength).toBe(0);
    expect(speakCalls).toBe(1);

    // Out-of-bounds range returns 416.
    expect((await ana(path, { headers: { range: "bytes=99999-100000" } })).status).toBe(416);
  });

  test("static immutable routes serve ETag/304, max-age=3600, and precompressed zstd/gzip for home-widgets/templates", async () => {
    const t = await startServer({ env: { ALLOW_SIGNUP: "true", HOME_WIDGETS: "true" } });
    const owner = browser(t);
    await signUp(owner, "owner@example.com");
    const { orgId } = await seedOrg(owner);
    const member = await joinByInvitation(t, owner, orgId, "member@example.com");

    // 1. home-widgets/templates (pre-gzip, pre-zstd, identity, 304)
    const tplPath = `/api/app/organizations/${orgId}/home-widgets/templates`;
    const rawRes = await owner(tplPath, { headers: { "accept-encoding": "identity" } });
    expect(rawRes.status).toBe(200);
    expect(rawRes.headers.get("content-encoding")).toBeNull();
    expect(rawRes.headers.get("cache-control")).toBe("private, max-age=3600");
    const tplEtag = rawRes.headers.get("etag");
    expect(tplEtag).toMatch(/^W\/"[0-9a-f]{16}"$/);
    const rawText = await rawRes.text();
    const rawJson = JSON.parse(rawText) as { templates: unknown[] };
    expect(rawJson.templates.length).toBeGreaterThan(0);

    const gzRes = await owner(tplPath, { headers: { "accept-encoding": "gzip" } });
    expect(gzRes.status).toBe(200);
    expect(gzRes.headers.get("content-encoding")).toBe("gzip");
    expect(gzRes.headers.get("vary")).toContain("Accept-Encoding");
    expect(gunzipSync(new Uint8Array(await gzRes.arrayBuffer())).toString("utf8")).toBe(rawText);

    const zstdRes = await owner(tplPath, { headers: { "accept-encoding": "zstd, gzip" } });
    expect(zstdRes.status).toBe(200);
    expect(zstdRes.headers.get("content-encoding")).toBe("zstd");
    expect(zstdDecompressSync(new Uint8Array(await zstdRes.arrayBuffer())).toString("utf8")).toBe(rawText);

    const tpl304 = await owner(tplPath, {
      headers: { "accept-encoding": "zstd, gzip", "if-none-match": tplEtag ?? "" },
    });
    expect(tpl304.status).toBe(304);
    expect((await tpl304.arrayBuffer()).byteLength).toBe(0);

    // 2. ai-governance/questionnaire (ETag/304 + auth gate)
    const qPath = `/api/app/organizations/${orgId}/ai-governance/questionnaire`;
    const qRes = await owner(qPath);
    expect(qRes.status).toBe(200);
    const qEtag = qRes.headers.get("etag");
    expect(qEtag).toMatch(/^W\/"[0-9a-f]{16}"$/);
    expect(qRes.headers.get("cache-control")).toBe("private, max-age=3600");
    expect((await owner(qPath, { headers: { "if-none-match": qEtag ?? "" } })).status).toBe(304);
    expect((await member(qPath, { headers: { "if-none-match": "*" } })).status).toBe(403);

    // 3. ai-governance/access-reviews (parallelized)
    const arRes = await owner(`/api/app/organizations/${orgId}/ai-governance/access-reviews`);
    expect(arRes.status).toBe(200);
    expect(await arRes.json()).toMatchObject({ reviews: [], everyMonths: expect.any(Number) });
    expect((await member(`/api/app/organizations/${orgId}/ai-governance/access-reviews`)).status).toBe(403);

    // 4. /api/app/legal (public, ETag/304)
    const legalRes = await owner("/api/app/legal");
    expect(legalRes.status).toBe(200);
    const legalEtag = legalRes.headers.get("etag");
    expect(legalEtag).toMatch(/^W\/"[0-9a-f]{16}"$/);
    expect(legalRes.headers.get("cache-control")).toBe("public, max-age=3600");
    const legal304 = await owner("/api/app/legal", { headers: { "if-none-match": legalEtag ?? "" } });
    expect(legal304.status).toBe(304);
    expect((await legal304.arrayBuffer()).byteLength).toBe(0);
  });
});

describe("SQL N+1, duplicate check elimination, and parallel waterfalls", () => {
  test("issues/{issueId}/consultations avoids N+1 sub-issue SQL and keeps visibility parity", async () => {
    const t = await startServer({ env: { ALLOW_SIGNUP: "true" } });
    const owner = browser(t);
    await signUp(owner, "owner@example.com");
    const { orgId, channelId } = await seedOrg(owner);
    const member = await joinByInvitation(t, owner, orgId, "member@example.com");
    const { user: ownerUser } = (await (await owner("/api/app/me")).json()) as { user: { id: string } };

    const parent = await createIssue({ db: t.db }, { type: "person", userId: ownerUser.id }, orgId, {
      title: "Epic",
      channelId,
    });
    for (let i = 0; i < 15; i++) {
      await createIssue({ db: t.db }, { type: "person", userId: ownerUser.id }, orgId, {
        title: `Sub ${i}`,
        parentIssueId: parent.id,
        channelId,
      });
    }

    const path = `/api/app/organizations/${orgId}/issues/${parent.id}/consultations`;
    const stmts = await statementsDuring(async () => {
      const res = await member(path);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ consultations: [] });
    });
    // Previously ran 2*N + 13 (~43+) statements because getIssueDetail checked visibility of every sub-issue.
    expect(stmts.length).toBeLessThan(15);

    // Non-member is refused.
    const stranger = browser(t);
    await signUp(stranger, "stranger@example.com");
    expect((await stranger(path)).status).toBe(403);
  });

  test("browser/control eliminates duplicate requireBrowserAccess SQL and preserves desktop/seat parity", async () => {
    const t = await startServer({ env: { ALLOW_SIGNUP: "true" } });
    const owner = browser(t);
    await signUp(owner, "owner@example.com");
    const { orgId, agentId, channelId } = await seedOrg(owner);
    const member = await joinByInvitation(t, owner, orgId, "member@example.com");
    const { user: memberUser } = (await (await member("/api/app/me")).json()) as { user: { id: string } };

    // Grant `own_browsers` to everyone role and attach an active run for member so member may watch, not control.
    const [everyoneRole] = await t.db
      .select()
      .from(schema.orgRoles)
      .where(and(eq(schema.orgRoles.orgId, orgId), eq(schema.orgRoles.kind, "everyone")));
    if (everyoneRole) {
      await t.db
        .update(schema.orgRoles)
        .set({ permissions: [...new Set([...everyoneRole.permissions, "own_browsers"])] })
        .where(eq(schema.orgRoles.id, everyoneRole.id));
    }
    const msg = await insertMessage(t.db, {
      orgId,
      channelId,
      author: { type: "person", userId: memberUser.id },
      body: "Check page",
    });
    await t.db.insert(schema.agentRuns).values({
      orgId,
      channelId,
      agentId,
      triggerMessageId: msg.id,
      threadRootId: msg.id,
      trigger: "mention",
      hop: 0,
      status: "running",
    });

    // Owner/admin gets canControl: true without running a second requireBrowserAccess chain.
    const ownerCtrlPath = `/api/app/organizations/${orgId}/agents/${agentId}/browser/control`;
    const ownerStmts = await statementsDuring(async () => {
      const res = await owner(ownerCtrlPath);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ canControl: true });
    });
    // Session check + single membership/agent lookup (no second requireBrowserAccess / openHandoffOf).
    expect(ownerStmts.length).toBeLessThanOrEqual(8);

    // Non-admin watcher gets canControl: false on browser/control and null handoff on browser/handoff.
    const memCtrl = await member(ownerCtrlPath);
    expect(memCtrl.status).toBe(200);
    expect(await memCtrl.json()).toEqual({ canControl: false });

    const handoffRes = await owner(`/api/app/organizations/${orgId}/agents/${agentId}/browser/handoff`);
    expect(handoffRes.status).toBe(200);
    expect(await handoffRes.json()).toEqual({ handoff: null });

    // Right-hand (built-in) seat: browser/control is false (driven on desktop), desktop/control is true.
    const [doug] = await t.db
      .select({ id: schema.agents.id })
      .from(schema.agents)
      .where(and(eq(schema.agents.orgId, orgId), eq(schema.agents.builtin, "right_hand")));
    if (doug) {
      const seatBrowser = await owner(`/api/app/organizations/${orgId}/agents/${doug.id}/browser/control`);
      expect(seatBrowser.status).toBe(200);
      expect(await seatBrowser.json()).toEqual({ canControl: false });
      const seatDesktop = await owner(`/api/app/organizations/${orgId}/agents/${doug.id}/desktop/control`);
      expect(seatDesktop.status).toBe(200);
      expect(await seatDesktop.json()).toEqual({ canControl: true });
    }
  });

  test("parallelized routes preserve auth error precedence and response parity", async () => {
    const t = await startServer({ env: { ALLOW_SIGNUP: "true" } });
    const owner = browser(t);
    await signUp(owner, "owner@example.com");
    const { orgId, channelId } = await seedOrg(owner);
    const member = await joinByInvitation(t, owner, orgId, "member@example.com");
    const stranger = browser(t);
    await signUp(stranger, "stranger@example.com");

    // channels/roster
    expect((await owner(`/api/app/organizations/${orgId}/channels/${channelId}/roster`)).status).toBe(200);
    expect((await stranger(`/api/app/organizations/${orgId}/channels/${channelId}/roster`)).status).toBe(403);

    // tab-link + panel-sessions
    const tabRes = await owner(`/api/app/organizations/${orgId}/tab-link`);
    expect(tabRes.status).toBe(200);
    expect(await tabRes.json()).toEqual({ connected: false, allowed: false, mode: null });
    expect((await stranger(`/api/app/organizations/${orgId}/tab-link`)).status).toBe(403);
    expect((await owner(`/api/app/organizations/${orgId}/panel-sessions`)).status).toBe(200);
    expect((await stranger(`/api/app/organizations/${orgId}/panel-sessions`)).status).toBe(403);

    // storage
    expect((await owner(`/api/app/organizations/${orgId}/storage`)).status).toBe(200);
    expect((await member(`/api/app/organizations/${orgId}/storage`)).status).toBe(403);

    // sandbox-settings
    expect((await owner(`/api/app/organizations/${orgId}/sandbox-settings`)).status).toBe(200);
    expect((await stranger(`/api/app/organizations/${orgId}/sandbox-settings`)).status).toBe(403);

    // wiki/resolve
    const wikiRes = await owner(`/api/app/organizations/${orgId}/wiki/resolve`, { json: { text: "See [[home]]" } });
    expect(wikiRes.status).toBe(200);
    expect(
      (await stranger(`/api/app/organizations/${orgId}/wiki/resolve`, { json: { text: "See [[home]]" } })).status,
    ).toBe(403);

    // governance/dlp/test (non-admin member must still get 403)
    const dlpRes = await owner(`/api/app/organizations/${orgId}/governance/dlp/test`, { json: { text: "hello" } });
    expect(dlpRes.status).toBe(200);
    expect(
      (await member(`/api/app/organizations/${orgId}/governance/dlp/test`, { json: { text: "hello" } })).status,
    ).toBe(403);

    // routines/parse-rule: non-member with invalid timezone MUST still get 403 (not 400).
    const ruleRes = await owner(`/api/app/organizations/${orgId}/routines/parse-rule`, {
      json: { phrase: "dias úteis às 9h" },
    });
    expect(ruleRes.status).toBe(200);
    const badTzStranger = await stranger(`/api/app/organizations/${orgId}/routines/parse-rule`, {
      json: { phrase: "dias úteis às 9h", timezone: "Not/A_Real_Zone" },
    });
    expect(badTzStranger.status).toBe(403);

    // apps list
    const appsRes = await owner(`/api/app/organizations/${orgId}/apps`);
    expect(appsRes.status).toBe(200);
    expect(await appsRes.json()).toMatchObject({ serverPublic: false, apps: [], tokens: [] });
    expect((await stranger(`/api/app/organizations/${orgId}/apps`)).status).toBe(403);

    // jev GET
    expect((await owner("/api/app/jev")).status).toBe(200);
    expect((await member("/api/app/jev")).status).toBe(404);
  });
});

describe("60 FPS realtime parsers and hot CPU utilities", () => {
  test("parseFrameSocketMessage and parseBrowserClientFrame fast paths preserve exact validation", () => {
    const a1 = parseFrameSocketMessage('{"type":"ack"}');
    const a2 = parseFrameSocketMessage('{"type":"ack"}');
    expect(a1).toEqual({ type: "ack" });
    expect(a1).toBe(a2); // Frozen singleton
    expect(parseFrameSocketMessage('{"type": "ack"}')).toEqual({ type: "ack" });
    expect(parseFrameSocketMessage('{"type":"nope"}')).toBeNull();
    expect(parseFrameSocketMessage(Buffer.from('{"type":"ack"}'))).toBeNull();

    const uuid = "01950000-0000-7000-8000-000000000001";
    expect(parseBrowserClientFrame(`{"type":"browser.ack","agentId":"${uuid}"}`)).toEqual({
      type: "browser.ack",
      agentId: uuid,
    });
    expect(parseBrowserClientFrame(`{"type":"browser.ack","agentId":"profile:${uuid}"}`)).toEqual({
      type: "browser.ack",
      agentId: `profile:${uuid}`,
    });
    expect(parseBrowserClientFrame(`{"type":"browser.ack","agentId":"${uuid}","seq":0}`)).toEqual({
      type: "browser.ack",
      agentId: uuid,
    });
    expect(parseBrowserClientFrame(`{"type":"browser.ack","agentId":"${uuid}","seq":42}`)).toEqual({
      type: "browser.ack",
      agentId: uuid,
    });
    // Leading zero is invalid JSON and must NOT match the fast path.
    expect(parseBrowserClientFrame(`{"type":"browser.ack","agentId":"${uuid}","seq":01}`)).toBeNull();
    // Invalid UUID must return null.
    expect(parseBrowserClientFrame('{"type":"browser.ack","agentId":"not-a-uuid"}')).toBeNull();
    // Non-browser Buffer exits before UTF-8 conversion; valid browser Buffer still parses.
    expect(parseBrowserClientFrame(Buffer.alloc(16_384, 0x61))).toBeNull();
    expect(parseBrowserClientFrame(Buffer.from(`{"type":"browser.ack","agentId":"${uuid}","seq":7}`))).toEqual({
      type: "browser.ack",
      agentId: uuid,
    });
  });

  test("loggedPath masks all secret path families and leaves edge cases intact", () => {
    const cases: [string, string][] = [
      [
        "/api/app/organizations/01950000-0000-7000-8000-000000000001/messages",
        "/api/app/organizations/01950000-0000-7000-8000-000000000001/messages",
      ],
      ["/api/hooks/tok123/fire", "/api/hooks/…/fire"],
      ["/api/webhooks/whatsapp/sec", "/api/webhooks/whatsapp/…"],
      ["/api/webhooks/whatsapp-meta/sec/v", "/api/webhooks/whatsapp-meta/…/v"],
      ["/api/webhooks/whatsapp-other/sec", "/api/webhooks/whatsapp-other/sec"],
      ["/api/webhooks/phone-call/id1/sec", "/api/webhooks/phone-call/id1/…"],
      ["/api/webhooks/phone-verify/u1/sec/ok", "/api/webhooks/phone-verify/u1/…/ok"],
      ["/api/wallet-relay/v1/phone-hooks/c1/sec", "/api/wallet-relay/v1/phone-hooks/c1/…"],
      ["/api/wallet-relay/v1/phone-verify-hooks/u1/sec", "/api/wallet-relay/v1/phone-verify-hooks/u1/…"],
      ["/api/connector-media/tok", "/api/connector-media/…"],
      ["/api/feedback-files/tok", "/api/feedback-files/…"],
      ["/api/home-widgets/v1/tok/snapshot", "/api/home-widgets/v1/…/snapshot"],
      ["/api/app/invitations/tok/accept", "/api/app/invitations/…/accept"],
      ["/api/app/push/devices/tok", "/api/app/push/devices/…"],
      ["/api/machines/connect-links/tok", "/api/machines/connect-links/…"],
      ["/p/api/tok/items", "/p/api/…/items"],
      ["/f/api/tok", "/f/api/…"],
      ["/p/api/", "/p/api/"],
      ["/p/api", "/p/…"],
      ["/p/slug1", "/p/…"],
      ["/f/slug2", "/f/…"],
      ["/i/inv1", "/i/…"],
      ["/invite/inv2", "/invite/…"],
      ["/api/health", "/api/health"],
      ["/", "/"],
    ];
    for (const [input, expected] of cases) {
      expect(loggedPath(input)).toBe(expected);
    }
  });

  test("withSharedPreview rewrites head tags in one pass and keeps body and $ tokens intact", () => {
    const html = [
      "<!doctype html><html><head>",
      "<title>Old</title>",
      '<meta name="description" content="Old desc" />',
      '<meta property="og:url" content="https://old.test" />',
      '<meta property="og:title" content="Old" />',
      '<meta property="og:description" content="Old og" />',
      '<meta name="twitter:title" content="Old" />',
      '<meta name="twitter:description" content="Old tw" />',
      "</head><body><title>Keep body title</title></body></html>",
    ].join("");
    const out = withSharedPreview(html, {
      title: 'Price $& <100> "Pro"',
      description: "Fast & $1 safe",
      url: "https://dougbot.test/s/abc",
    });
    expect(out).toContain("<title>Price $&amp; &lt;100&gt; &quot;Pro&quot;</title>");
    expect(out).toContain('<meta name="description" content="Fast &amp; $1 safe" />');
    expect(out).toContain('<meta property="og:url" content="https://dougbot.test/s/abc" />');
    expect(out).toContain('<meta property="og:title" content="Price $&amp; &lt;100&gt; &quot;Pro&quot;" />');
    expect(out).toContain('<meta name="twitter:description" content="Fast &amp; $1 safe" />');
    expect(out).toContain("<body><title>Keep body title</title></body>");
  });

  test("createRouteTimings resets route cap on take() and classifies all status bands", () => {
    const timings = createRouteTimings();
    for (let i = 0; i < MAX_ROUTES + 10; i++) {
      timings.record("GET", `/api/r/${i}`, 200, 1);
    }
    timings.record("POST", "/api/r/0", 604, 2);
    const first = timings.take();
    expect(first.length).toBe(MAX_ROUTES + 2); // 600 GET routes + GET (other) + POST (other)
    expect(first.find((r) => r.method === "GET" && r.route === OTHER_ROUTE)?.count).toBe(10);
    expect(first.find((r) => r.method === "POST" && r.route === OTHER_ROUTE)?.statuses).toEqual({ "6xx": 1 });

    // After take(), totalRoutes counter is reset so new routes are tracked directly again.
    timings.record("GET", "/api/fresh", 304, 0.5);
    expect(timings.snapshot()).toEqual([
      { method: "GET", route: "/api/fresh", count: 1, statuses: { "3xx": 1 }, p50Ms: 0.5, p95Ms: 0.5, maxMs: 0.5 },
    ]);
  });

  test("serviceOfPath matches all 15 wallet relay path rules and fallback", () => {
    const cases: [string, string][] = [
      ["/api/wallet-relay/v1/jev/systemone", "jev"],
      ["/api/wallet-relay/v1/speech/gpt-live/token", "gpt_live"],
      ["/api/wallet-relay/v1/speech/speak", "tts"],
      ["/api/wallet-relay/v1/speech/transcribe", "speech"],
      ["/api/wallet-relay/v1/web/search", "web_search"],
      ["/api/wallet-relay/v1/web/scrape", "web_scrape"],
      ["/api/wallet-relay/v1/places/find", "places"],
      ["/api/wallet-relay/v1/ai/house/chat", "house_ai"],
      ["/api/wallet-relay/v1/ai/navigator/step", "navigator"],
      ["/api/wallet-relay/v1/voice/gpt-live/session", "gpt_live"],
      ["/api/wallet-relay/v1/voice/gemini/session", "gemini_live"],
      ["/api/wallet-relay/v1/gifs/search", "gifs"],
      ["/api/wallet-relay/v1/meetings/join", "meetings"],
      ["/api/wallet-relay/v1/phone/call", "phone_call"],
      ["/api/wallet-relay/v1/voice/speak", "house_voice"],
      ["/api/wallet-relay/v1/services", "wallet"],
    ];
    for (const [path, expected] of cases) {
      expect(serviceOfPath(path)).toBe(expected);
    }
  });
});
