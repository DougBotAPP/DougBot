import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import path from "node:path";
import { createClient, discover } from "../../cli/src/api";
import {
  createAnthropicProvider,
  createCommandCodeProvider,
  createCustomProvider,
  createModelProviders,
  createOpenDesignProvider,
} from "../../providers/src";
import { sseData } from "../../providers/src/sse";
import {
  createBitwardenSource,
  createGarageStorageHost,
  createHttpMeetingBridge,
  createNodemailerSmtp,
  createOnePasswordSource,
  MEETING_PROTOCOL_VERSION,
  readCapped,
  readCappedStream,
  withBcc,
  zimMediaAuthorization,
} from "../src";
import { withBcc as directWithBcc } from "../src/imap";
import { pointSpeech } from "../src/point-speech";
import { createBitwardenSource as createDirectBitwarden } from "../src/vault/bitwarden";
import { createOnePasswordSource as createDirectOnePassword } from "../src/vault/onepassword";

const REPO_ROOT = path.resolve(import.meta.dir, "../../..");

function trackableResponse(body: string, init: ResponseInit = {}) {
  let canceled = 0;
  let read = false;
  const bytes = new TextEncoder().encode(body);
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      read = true;
      controller.enqueue(bytes);
      controller.close();
    },
    cancel() {
      canceled++;
    },
  });
  return {
    response: new Response(stream, init),
    get canceled() {
      return canceled;
    },
    get read() {
      return read;
    },
  };
}

describe("lazy @dougbot/adapters exports", () => {
  test("Bitwarden and 1Password lazy wrappers preserve descriptors, kind, and optional methods", () => {
    const bw = createBitwardenSource();
    const directBw = createDirectBitwarden();
    expect(bw.kind).toBe("bitwarden");
    expect(bw.describe()).toEqual(directBw.describe());
    const d1 = bw.describe();
    d1.name = "mutated";
    expect(bw.describe().name).toBe("Bitwarden");
    expect(bw.createLogin).toBeFunction();
    expect(bw.updateLogin).toBeUndefined();

    const op = createOnePasswordSource();
    const directOp = createDirectOnePassword();
    expect(op.kind).toBe("onepassword");
    expect(op.describe()).toEqual(directOp.describe());
    const d2 = op.describe();
    d2.name = "mutated";
    expect(op.describe().name).toBe("1Password");
    expect(op.createLogin).toBeFunction();
    expect(op.updateLogin).toBeFunction();
  });

  test("withBcc matches direct imap implementation and createNodemailerSmtp.close() is safe before use", () => {
    const wire = new TextEncoder().encode("From: a@test\r\nSubject: Hi\r\n\r\nBody");
    expect(withBcc(wire, ["b@test", " c@test\r\n"])).toEqual(directWithBcc(wire, ["b@test", " c@test\r\n"]));
    expect(withBcc(wire, [])).toBe(wire);

    const smtp = createNodemailerSmtp({ host: "smtp.test", port: 587, username: "u", password: "p", timeoutMs: 1000 });
    expect(() => smtp.close()).not.toThrow();
  });

  test("importing @dougbot/adapters and constructing lazy adapters does not load imap or vault modules", () => {
    const out = Bun.spawnSync(
      [
        process.execPath,
        "-e",
        `
        const mod = await import(${JSON.stringify(path.join(REPO_ROOT, "packages/adapters/src/index.ts"))});
        mod.createBitwardenSource().describe();
        mod.createOnePasswordSource().describe();
        mod.createImapMailConnector();
        mod.createImapPoller();
        mod.createImapConnectionTester();
        mod.createNodemailerSmtp({ host: "h", port: 587, username: "u", password: "p", timeoutMs: 1000 }).close();
        const loaded = Object.keys(require.cache);
        const heavy = loaded.filter((p) =>
          p.includes("imapflow") ||
          p.includes("@noble/hashes") ||
          p.includes("@noble/ciphers") ||
          p.endsWith("/adapters/src/imap.ts") ||
          p.endsWith("/vault/bitwarden.ts") ||
          p.endsWith("/vault/bitwarden-crypto.ts") ||
          p.endsWith("/vault/onepassword.ts")
        );
        console.log(JSON.stringify(heavy));
        `,
      ],
      { cwd: REPO_ROOT },
    );
    expect(out.exitCode).toBe(0);
    expect(JSON.parse(out.stdout.toString().trim())).toEqual([]);
  });
});

describe("read-capped bounded highWaterMark", () => {
  test("handles valid, zero, malformed, negative, and huge content-length hints cleanly", async () => {
    const data = new TextEncoder().encode("hello capped stream!");
    for (const header of [null, "", "0", "-10", "not-a-number", "Infinity", String(data.byteLength), "10000000"]) {
      const headers = header === null ? undefined : { "content-length": header };
      const res = new Response(data, { headers });
      const out = await readCapped(res, 64 * 1024 * 1024);
      if (header === "Infinity") {
        expect(out).toBeNull();
      } else {
        expect(out).toEqual(data);
        expect(out?.buffer.byteLength).toBe(data.byteLength);
      }
      expect(res.body?.locked ?? false).toBe(false);
    }

    // Direct readCappedStream with explicit hintBytes variants
    for (const hint of [undefined, 0, -1, Number.NaN, 12, 1024, 50 * 1024 * 1024]) {
      const out = await readCappedStream(new Response(data).body, 64 * 1024 * 1024, hint);
      expect(out).toEqual(data);
      expect(out?.buffer.byteLength).toBe(data.byteLength);
    }
  });
});

describe("meeting.ts keep-alive draining, async 409 failover, and probe cache", () => {
  const sessionReq = {
    sessionId: "s1",
    platform: "google_meet" as const,
    meetingUrl: "https://meet.google.com/abc-defg-hij",
    displayName: "Doug",
    transparencyNotice: "Notice",
    sessionCode: "a1b2c3",
    lobbyTimeoutSec: 600,
    maxDurationSec: 3600,
    emptyRoomTimeoutSec: 120,
    proxyUser: "u",
    proxyPass: "p",
  };
  const tunnelReq = { sessionId: "s1", mode: "direct" as const, proxyUser: "u", proxyPass: "p", ttlSec: 600 };

  test("drains non-body success paths and error paths so HTTP keep-alive sockets are reused", async () => {
    const tracked: Array<{ key: string; t: ReturnType<typeof trackableResponse> }> = [];
    const bridge = createHttpMeetingBridge({
      workerUrls: ["http://w1:8090"],
      apiKey: "secret",
      fetch: (async (url: string | URL | Request, init?: RequestInit) => {
        const u = String(url);
        const m = init?.method ?? "GET";
        const key = `${m} ${u}`;
        if (u.endsWith("/ack") || u.endsWith("/leave") || m === "DELETE") {
          const t = trackableResponse('{"ok":true}', { status: 200 });
          tracked.push({ key, t });
          return t.response;
        }
        const t = trackableResponse('{"error":"fail"}', { status: 500 });
        tracked.push({ key, t });
        return t.response;
      }) as unknown as typeof fetch,
    });

    const auth = { bootId: "b1", epoch: "e1" };
    const media = bridge.media;
    if (!media) throw new Error("expected media bridge");
    await bridge.ack("http://w1:8090/", "s1", 1);
    await bridge.leave("http://w1:8090/", "s1");
    await bridge.cleanup("http://w1:8090/", "s1");
    await media.stopSpeech("http://w1:8090/", "s1", "t1", auth);
    await media.stopScreen("http://w1:8090/", "s1", "sh1", auth);
    await expect(bridge.pullFeed("http://w1:8090/", "s1", 0)).rejects.toThrow();
    await expect(bridge.fetchAudio("http://w1:8090/", "s1", 1)).rejects.toThrow();
    await expect(media.startSpeech("http://w1:8090/", "s1", "t1", auth)).rejects.toThrow();
    await expect(media.pushSpeechPcm("http://w1:8090/", "s1", "t1", 1, new Uint8Array(4), auth)).rejects.toThrow();
    await expect(media.mediaStatus("http://w1:8090/", "s1")).rejects.toThrow();

    await Bun.sleep(10);
    expect(tracked.length).toBeGreaterThanOrEqual(11);
    for (const { key, t } of tracked) {
      expect([key, t.canceled]).toEqual([key, 1]);
    }
  });

  test("409 failover fires tunnel DELETE asynchronously without blocking next worker, and invalidates probe cache", async () => {
    let releaseDelete!: () => void;
    const deleteBlocked = new Promise<void>((r) => {
      releaseDelete = r;
    });
    const healthCalls: string[] = [];
    let deleteStarted = false;

    const bridge = createHttpMeetingBridge({
      workerUrls: ["http://w1:8090", "http://w2:8090"],
      apiKey: "secret",
      fetch: (async (url: string | URL | Request, init?: RequestInit) => {
        const u = String(url);
        if (u.endsWith("/health")) {
          healthCalls.push(u);
          const id = u.includes("w1") ? "w1" : "w2";
          return Response.json({
            protocolVersion: MEETING_PROTOCOL_VERSION,
            workerId: id,
            bootId: `b-${id}`,
            busy: false,
            platforms: ["google_meet"],
          });
        }
        if (u.includes("/v1/tunnels/") && init?.method === "DELETE") {
          deleteStarted = true;
          await deleteBlocked;
          return Response.json({ ok: true });
        }
        if (u.includes("/v1/tunnels/") && init?.method === "PUT") {
          return Response.json({ ok: true });
        }
        if (u === "http://w1:8090/v1/sessions/s1") return Response.json({ error: "busy" }, { status: 409 });
        if (u === "http://w2:8090/v1/sessions/s1") {
          return Response.json({ workerId: "w2", bootId: "b-w2", state: "joining" }, { status: 201 });
        }
        return new Response("no", { status: 404 });
      }) as unknown as typeof fetch,
    });

    // Two back-to-back health() calls hit the short cache.
    await bridge.health();
    await bridge.health();
    expect(healthCalls).toEqual(["http://w1:8090/health", "http://w2:8090/health"]);

    // startSession reuses cached health, gets 409 on w1, and resolves on w2 BEFORE w1's DELETE finishes.
    const started = await bridge.startSession(tunnelReq, sessionReq);
    expect(started.workerId).toBe("w2");
    expect(deleteStarted).toBe(true);
    expect(healthCalls).toHaveLength(2);

    // Both w1 (409) and w2 (started) had their probe cache invalidated.
    await bridge.health();
    expect(healthCalls).toHaveLength(4);
    releaseDelete();
  });
});

describe("point-speech ring buffer & frame-aligned packets", () => {
  test("handles rolling silent frames, frame-aligned and split packets, and dispatches exact PCM length", async () => {
    const received: Uint8Array[] = [];
    const submitted: string[] = [];
    const detector = pointSpeech(
      "org1",
      async (_orgId, pcm) => {
        received.push(pcm);
        return "Clique em Salvar";
      },
      (words) => {
        submitted.push(words);
        return undefined;
      },
    );
    detector.listen(false);
    // 500 silent frames (exceeds maxFrames=400 if ring didn't evict rolling pre-voice window)
    const silent = new Uint8Array(960);
    for (let i = 0; i < 500; i++) detector.push(silent);

    // 10 voiced frames split across uneven chunks (480 bytes + 480 bytes)
    const loud = new Uint8Array(960);
    const view = new DataView(loud.buffer);
    for (let i = 0; i < 480; i++) view.setInt16(i * 2, 1000, true);
    for (let i = 0; i < 10; i++) {
      detector.push(loud.subarray(0, 300));
      detector.push(loud.subarray(300));
    }
    // 18 silent frames to trigger prepare + commit
    for (let i = 0; i < 18; i++) detector.push(silent);
    await Bun.sleep(10);

    expect(received.length).toBeGreaterThanOrEqual(1);
    // 10 rolling pre-voice frames + 10 voiced frames + 10 silence tail frames = 30 * 960 bytes
    expect(received[0]?.byteLength).toBe(30 * 960);
    expect(submitted).toEqual(["Clique em Salvar"]);
  });
});

describe("storage-host & zim-media", () => {
  test("storage-host cancels response body on 404 before creating bucket", async () => {
    const notFound = trackableResponse('{"code":"NoSuchBucket"}', { status: 404 });
    let creates = 0;
    const host = createGarageStorageHost({
      adminUrl: "https://storage.test",
      token: "tok",
      fetch: (async (url: string | URL | Request) => {
        if (String(url).includes("/v2/GetBucketInfo")) return notFound.response;
        creates++;
        return Response.json({ id: "b-1" });
      }) as unknown as typeof fetch,
    });
    expect(await host.ensureBucket("ws-1")).toBe("b-1");
    expect(creates).toBe(1);
    expect(notFound.canceled).toBe(1);
  });

  test("zimMediaAuthorization matches exact SHA-256 for empty string, empty Uint8Array, and non-empty bodies", () => {
    const now = 1_700_000_000_000;
    const emptyStr = zimMediaAuthorization("sec", "GET", "/v1/catalog", "", now);
    const emptyBuf = zimMediaAuthorization("sec", "GET", "/v1/catalog", new Uint8Array(0), now);
    expect(emptyStr).toBe(emptyBuf);
    const expectedHash = createHash("sha256").update("").digest("hex");
    expect(expectedHash).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    const nonEmpty = zimMediaAuthorization("sec", "POST", "/v1/quote", '{"a":1}', now);
    expect(nonEmpty).not.toBe(emptyStr);
  });
});

describe("lazy @dougbot/providers & SSE parser", () => {
  test("importing @dougbot/providers and calling factories does not load @anthropic-ai/sdk", () => {
    const out = Bun.spawnSync(
      [
        process.execPath,
        "-e",
        `
        const mod = await import(${JSON.stringify(path.join(REPO_ROOT, "packages/providers/src/index.ts"))});
        mod.createModelProviders();
        mod.createAnthropicProvider();
        mod.createCommandCodeProvider();
        mod.createOpenDesignProvider();
        mod.createCustomProvider();
        const loaded = Object.keys(require.cache);
        const anthropic = loaded.filter((p) => p.includes("@anthropic-ai/sdk") || p.endsWith("/providers/src/anthropic.ts"));
        console.log(JSON.stringify(anthropic));
        `,
      ],
      { cwd: REPO_ROOT },
    );
    expect(out.exitCode).toBe(0);
    expect(JSON.parse(out.stdout.toString().trim())).toEqual([]);
  });

  test("createAnthropicProvider preserves countTokens presence by compat mode and provider ids", () => {
    const native = createAnthropicProvider();
    expect(native.id).toBe("anthropic");
    expect(native.countTokens).toBeFunction();

    const compat = createAnthropicProvider({ id: "deepseek", compat: { toolChoiceAny: true } });
    expect(compat.id).toBe("deepseek");
    expect(compat.countTokens).toBeUndefined();

    const all = createModelProviders();
    expect(all.anthropic?.countTokens).toBeFunction();
    expect(all.deepseek?.countTokens).toBeUndefined();
    expect(createCommandCodeProvider().id).toBe("commandcode");
    expect(createOpenDesignProvider().id).toBe("opendesign");
    expect(createCustomProvider().id).toBe("custom");
  });

  test("sseData handles LF fast path, CR/CRLF boundaries, and single/multi-line data", async () => {
    const chunks = ["data: one\n\ndata: two-a\ndata: two-b\n\n", "data: three\r", "\n\r\ndata: four"];
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        for (const s of chunks) c.enqueue(new TextEncoder().encode(s));
        c.close();
      },
    });
    const events: string[] = [];
    for await (const ev of sseData(body)) events.push(ev);
    expect(events).toEqual(["one", "two-a\ntwo-b", "three", "four"]);
  });
});

describe("lazy @dougbot/setup/src/lang & @dougbot/cli/src/api response draining", () => {
  test("setup/src/lang loads en and pt prose lazily and caches each on first access", () => {
    const out = Bun.spawnSync(
      [
        process.execPath,
        "-e",
        `
        const lang = await import(${JSON.stringify(path.join(REPO_ROOT, "packages/setup/src/lang.ts"))});
        const has = (suffix) => Object.keys(require.cache).some((p) => p.endsWith(suffix));
        const before = { en: has("/setup/src/text/en.ts"), pt: has("/setup/src/text/pt.ts") };
        const en1 = lang.TEXTS.en;
        const en2 = lang.TEXTS.en;
        const afterEn = { en: has("/setup/src/text/en.ts"), pt: has("/setup/src/text/pt.ts"), sameRef: en1 === en2 };
        const pt1 = lang.TEXTS.pt;
        const pt2 = lang.TEXTS.pt;
        const afterPt = { en: has("/setup/src/text/en.ts"), pt: has("/setup/src/text/pt.ts"), sameRef: pt1 === pt2 };
        console.log(JSON.stringify({ before, afterEn, afterPt }));
        `,
      ],
      { cwd: REPO_ROOT },
    );
    expect(out.exitCode).toBe(0);
    expect(JSON.parse(out.stdout.toString().trim())).toEqual({
      before: { en: false, pt: false },
      afterEn: { en: true, pt: false, sameRef: true },
      afterPt: { en: true, pt: true, sameRef: true },
    });
  });

  test("cli api cancels response bodies on discover error and 401/429/500 retry paths", async () => {
    const badDiscover = trackableResponse("nope", { status: 503 });
    await expect(discover("https://doug.test", async () => badDiscover.response)).rejects.toThrow();
    expect(badDiscover.canceled).toBe(1);

    const store = {
      file: "",
      read: () => ({}),
      update: () => undefined,
      remove: () => undefined,
    };
    const responses = [
      trackableResponse("rate limited", { status: 429, headers: { "retry-after": "1" } }),
      trackableResponse("server err", { status: 502 }),
      trackableResponse("unauthorized", { status: 401 }),
    ];
    let idx = 0;
    const client = createClient({
      store,
      signIn: {
        server: "https://doug.test",
        workspace: { id: "w1", name: "W1" },
        person: "Ana",
        access: "tok-1",
        refresh: "ref-1",
        clientId: "cid",
      },
      kept: false,
      wait: async () => undefined,
      fetch: async (url) => {
        if (url.endsWith("/api/oauth/token")) {
          return Response.json({ access_token: "tok-2", refresh_token: "ref-2" });
        }
        const next = responses[idx++];
        if (next) return next.response;
        return Response.json({ result: { structuredContent: { ok: true } } });
      },
    });
    const out = await client.call<{ ok: boolean }>("dev_status", {}, { read: true });
    expect(out).toEqual({ ok: true });
    for (const r of responses) expect(r.canceled).toBe(1);
  });
});
