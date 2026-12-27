import { describe, expect, spyOn, test } from "bun:test";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { boundedFetch } from "../../providers/src/custom";
import {
  DEFAULT_GEMINI_VOICE,
  DEFAULT_HOUSE_VOICE,
  DEFAULT_LIVE_VOICE,
  GEMINI_VOICE_CATALOG,
  GEMINI_VOICES,
  geminiVoiceChoices,
  geminiVoiceFor,
  geminiVoiceInfo,
  HOUSE_VOICE_CATALOG,
  HOUSE_VOICES,
  houseVoiceFor,
  houseVoiceInfo,
  isGeminiVoice,
  isHouseVoice,
  isLiveVoice,
  LIVE_VOICE_CATALOG,
  LIVE_VOICES,
  liveVoiceChoices,
  liveVoiceFor,
  liveVoiceInfo,
} from "../../providers/src/live-voice";
import { avatarGifArgs, createFfmpegAvatarGif } from "../src/avatar-gif";
import { putComposioFile } from "../src/composio-upload";
import { findFfmpeg, findFfprobe } from "../src/ffmpeg";
import {
  createGptLiveVoice,
  GPT_LIVE_SAMPLE_RATE,
  GPT_LIVE_VOICES,
  type GptLiveSocketLike,
  isGptLiveVoiceId,
} from "../src/gpt-live-voice";
import { createTurnstileCheck, TURNSTILE_SCRIPT_URL, TURNSTILE_VERIFY_URL } from "../src/human-check";
import { createFfmpegImagePreview } from "../src/image-preview";
import {
  mailAttachmentFilename as imapAttachmentFilename,
  mailAttachmentType as imapAttachmentType,
  trimReferences as imapTrimReferences,
} from "../src/imap-parse";
import { mailAttachmentFilename, mailAttachmentType, trimReferences } from "../src/mail-format";
import { createFakeMeetingBridge, MEETING_PROTOCOL_VERSION } from "../src/meeting";
import { withRelayedMeetings } from "../src/meeting-relay";
import type { PushMessage } from "../src/push";
import { APNS_CONCURRENCY, createApnsPushSender, type Http2Client } from "../src/push-apns";
import { createFcmPushSender, FCM_CONCURRENCY, GOOGLE_TOKEN_URL } from "../src/push-fcm";
import { mapLimit } from "../src/push-util";
import { createProcessSandboxLauncher, sandboxPaths } from "../src/sandbox-launcher";
import { createPointRecognizer } from "../src/speech";
import { createFfmpegLightCopy, createFfmpegVideoCopies } from "../src/video-light";
import { createMetaCloudGateway, serializeMetaCloudToken } from "../src/whatsapp-meta";

describe("ffmpeg & ffprobe default-call memoization", () => {
  test("memoizes default calls, invalidates on env changes, and bypasses cache under spyOn(Bun, 'which')", () => {
    const firstFfmpeg = findFfmpeg();
    const firstFfprobe = findFfprobe();
    expect(findFfmpeg()).toBe(firstFfmpeg);
    expect(findFfprobe()).toBe(firstFfprobe);
    expect(findFfmpeg({})).toBe(firstFfmpeg);
    expect(findFfprobe({})).toBe(firstFfprobe);

    // Warm JIT and verify cached default calls beat uncached option scans.
    for (let i = 0; i < 500; i++) {
      findFfmpeg();
      findFfprobe();
    }
    const tUncached = performance.now();
    for (let i = 0; i < 500; i++) {
      findFfmpeg({ platform: process.platform });
      findFfprobe({ platform: process.platform });
    }
    const uncachedMs = performance.now() - tUncached;

    const tCached = performance.now();
    for (let i = 0; i < 5_000; i++) {
      findFfmpeg();
      findFfprobe();
    }
    const cachedMs = performance.now() - tCached;
    // Per-call cached cost must be much lower than uncached PATH/fs probing.
    expect(cachedMs / 5_000).toBeLessThan(uncachedMs / 500);

    // Spying on Bun.which must bypass the memoized entry on every call (including mockReturnValueOnce).
    const spy = spyOn(Bun, "which")
      .mockReturnValueOnce("/mock/ffmpeg-1")
      .mockReturnValueOnce("/mock/ffmpeg-2")
      .mockReturnValueOnce("/mock/ffprobe-1");
    try {
      expect(findFfmpeg()).toBe("/mock/ffmpeg-1");
      expect(findFfmpeg()).toBe("/mock/ffmpeg-2");
      expect(findFfprobe()).toBe("/mock/ffprobe-1");
    } finally {
      spy.mockRestore();
    }
    expect(findFfmpeg()).toBe(firstFfmpeg);
    expect(findFfprobe()).toBe(firstFfprobe);

    // Changing FFMPEG_PATH invalidates the cache key.
    const prevFfmpegPath = process.env.FFMPEG_PATH;
    try {
      process.env.FFMPEG_PATH = process.execPath;
      expect(findFfmpeg()).toBe(process.execPath);
    } finally {
      if (prevFfmpegPath === undefined) delete process.env.FFMPEG_PATH;
      else process.env.FFMPEG_PATH = prevFfmpegPath;
    }
    expect(findFfmpeg()).toBe(firstFfmpeg);
  });
});

describe("APNs & FCM batch concurrency", () => {
  test("APNS_CONCURRENCY=100 multiplexes 100 sends in ~1 RTT instead of 10 sequential waves", async () => {
    expect(APNS_CONCURRENCY).toBe(100);
    const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    const der = Buffer.from(await crypto.subtle.exportKey("pkcs8", pair.privateKey)).toString("base64");
    const pem = `-----BEGIN PRIVATE KEY-----\n${der}\n-----END PRIVATE KEY-----\n`;

    let inFlight = 0;
    let peakInFlight = 0;
    const http2: Http2Client = {
      async request() {
        inFlight++;
        if (inFlight > peakInFlight) peakInFlight = inFlight;
        await Bun.sleep(12);
        inFlight--;
        return { status: 200, body: "" };
      },
      close() {},
    };

    const sender = createApnsPushSender({
      key: { key: pem, keyId: "KEY1", teamId: "TEAM1" },
      appIds: ["app.dougbot.ios", "app.dougbot.preview"],
      http2,
    });
    const messages: PushMessage[] = Array.from({ length: 100 }, (_, i) => ({
      to: String(i).padStart(64, "0"),
      platform: "ios",
      title: "Hi",
      body: "Body",
      data: { orgId: "org1", kind: "mention", notificationId: `n${i}` },
    }));

    // Warm provider token once so timing measures batch multiplexing.
    const firstMsg = messages[0];
    const secondMsg = messages[1];
    if (!firstMsg || !secondMsg) throw new Error("expected messages");
    await sender.send([firstMsg]);
    peakInFlight = 0;

    const tBefore = performance.now();
    await mapLimit(messages, 10, async () => {
      await Bun.sleep(12);
      return true;
    });
    const beforeMs = performance.now() - tBefore;

    const tAfter = performance.now();
    const results = await sender.send(messages);
    const afterMs = performance.now() - tAfter;

    expect(results).toHaveLength(100);
    expect(results.every((r) => r.ok)).toBe(true);
    expect(peakInFlight).toBe(100);
    expect(afterMs).toBeLessThan(beforeMs / 3);

    // Prebuilt Set(appIds) accepts listed apps and rejects unknown apps.
    const mixed = await sender.send([
      { ...firstMsg, apns: { topic: "app.dougbot.preview" } },
      { ...secondMsg, apns: { topic: "com.other.unknown" } },
    ]);
    expect(mixed[0]?.ok).toBe(true);
    expect(mixed[1]?.ok).toBe(false);
    expect(mixed[1]?.error).toContain("com.other.unknown");
  });

  test("FCM_CONCURRENCY=50 finishes 100 sends in ~2 RTTs instead of 10 sequential waves", async () => {
    expect(FCM_CONCURRENCY).toBe(50);
    const pair = await crypto.subtle.generateKey(
      { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
      true,
      ["sign", "verify"],
    );
    const der = Buffer.from(await crypto.subtle.exportKey("pkcs8", pair.privateKey)).toString("base64");
    const pem = `-----BEGIN PRIVATE KEY-----\n${der}\n-----END PRIVATE KEY-----\n`;

    let inFlight = 0;
    let peakInFlight = 0;
    const fakeFetch = (async (url: string) => {
      if (url === GOOGLE_TOKEN_URL) return Response.json({ access_token: "tok-1", expires_in: 3600 });
      inFlight++;
      if (inFlight > peakInFlight) peakInFlight = inFlight;
      await Bun.sleep(12);
      inFlight--;
      return Response.json({});
    }) as unknown as typeof fetch;

    const sender = createFcmPushSender({
      serviceAccount: { projectId: "proj-1", clientEmail: "push@proj.iam", privateKey: pem },
      fetch: fakeFetch,
    });
    const messages: PushMessage[] = Array.from({ length: 100 }, (_, i) => ({
      to: `fcm-token-${String(i).padStart(40, "a")}`,
      platform: "android",
      title: "Hi",
      body: "Body",
      data: { orgId: "org1", kind: "mention", notificationId: `n${i}` },
    }));

    // Warm access token once.
    const firstFcm = messages[0];
    if (!firstFcm) throw new Error("expected messages");
    await sender.send([firstFcm]);
    peakInFlight = 0;

    const tBefore = performance.now();
    await mapLimit(messages, 10, async () => {
      await Bun.sleep(12);
      return true;
    });
    const beforeMs = performance.now() - tBefore;

    const tAfter = performance.now();
    const results = await sender.send(messages);
    const afterMs = performance.now() - tAfter;

    expect(results).toHaveLength(100);
    expect(results.every((r) => r.ok)).toBe(true);
    expect(peakInFlight).toBe(50);
    expect(afterMs).toBeLessThan(beforeMs / 2);
  });
});

describe("agent-mail-relay zero-dep formatting & cold import", () => {
  test("mail-format helpers are byte-for-byte identical to imap-parse across edge cases", () => {
    const filenames = [
      "",
      "   ",
      "report.pdf",
      'bad"name/with\\slashes\r\n\t\x00\x1f\x7f.txt',
      "relatório-final-🚀.xlsx",
      "a".repeat(400),
      '   "\\/"   ',
    ];
    for (const f of filenames) {
      expect(mailAttachmentFilename(f)).toBe(imapAttachmentFilename(f));
    }

    const types = [
      "",
      "text/plain; charset=utf-8",
      "APPLICATION/PDF ; name=x.pdf",
      "image/svg+xml",
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      "not-a-mime-type",
      `text/${"a".repeat(250)}`,
      "text/plain/extra",
    ];
    for (const t of types) {
      expect(mailAttachmentType(t)).toBe(imapAttachmentType(t));
    }

    const longRefs = Array.from({ length: 120 }, (_, i) => `<msg-${i}-${"x".repeat(35)}@mail.example>`).join("   ");
    const refCases: Array<[string, number | undefined]> = [
      ["", undefined],
      ["  <a@b>   <c@d>  ", undefined],
      [longRefs, undefined],
      [longRefs, 200],
      ["<first-super-long@example> <b@example>", 10],
      ["<a@b> <c@d> <e@f>", 11],
    ];
    for (const [val, max] of refCases) {
      expect(trimReferences(val, max)).toBe(imapTrimReferences(val, max));
    }
  });

  test("agent-mail-relay cold import avoids mailparser and loads far faster than imap-parse", () => {
    const measureImport = (specifier: string) => {
      const code = `const t0 = performance.now(); await import(${JSON.stringify(specifier)}); console.log(JSON.stringify({ ms: performance.now() - t0, rss: process.memoryUsage.rss() }));`;
      const run = Bun.spawnSync([process.execPath, "-e", code], {
        cwd: join(import.meta.dir, ".."),
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(run.exitCode).toBe(0);
      return JSON.parse(run.stdout.toString().trim()) as { ms: number; rss: number };
    };

    const relay = measureImport("./src/agent-mail-relay.ts");
    const imap = measureImport("./src/imap-parse.ts");
    expect(relay.ms).toBeLessThan(imap.ms / 5);
    expect(relay.rss).toBeLessThan(imap.rss);
  });
});

describe("zero-copy buffers, stderr pipe draining, and image-preview capability cache", () => {
  test("putComposioFile and createPointRecognizer pass caller buffers zero-copy", async () => {
    const payload = new Uint8Array(64 * 1024);
    payload.fill(7);

    let putBody: unknown = null;
    await putComposioFile(
      (async (_url: string | URL | Request, init?: RequestInit) => {
        putBody = init?.body;
        return new Response(null, { status: 200 });
      }) as typeof fetch,
      async () => ({ key: "k1", url: "https://uploads.example/k1" }),
      { toolkit: "gmail", slug: "GMAIL_SEND_EMAIL", filename: "a.bin", contentType: "application/octet-stream" },
      payload,
    );
    expect(putBody).toBe(payload);

    let pointBody: unknown = null;
    const recognize = createPointRecognizer("http://speech.test/v1", "k", (async (
      _url: string | URL | Request,
      init?: RequestInit,
    ) => {
      pointBody = init?.body;
      return Response.json({ text: "ok" });
    }) as typeof fetch);
    expect(await recognize("org-1", payload, new AbortController().signal)).toBe("ok");
    expect(pointBody).toBe(payload);
  });

  test("whatsapp-meta sendFile uploads Uint8Array and Blob via single File wrap", async () => {
    const token = serializeMetaCloudToken({ phoneNumberId: "123", accessToken: "tok" });
    const seen: { name: string; type: string; bytes: Uint8Array }[] = [];
    const gw = createMetaCloudGateway({
      fetch: (async (url: string | URL | Request, init?: RequestInit) => {
        if (String(url).endsWith("/media")) {
          const body = init?.body;
          if (!(body instanceof FormData)) throw new Error("expected FormData");
          const file = body.get("file");
          if (!(file instanceof File)) throw new Error("expected File");
          seen.push({ name: file.name, type: file.type, bytes: new Uint8Array(await file.arrayBuffer()) });
          return Response.json({ id: "m1" });
        }
        return Response.json({ messages: [{ id: "w1" }] });
      }) as typeof fetch,
    });
    const raw = new Uint8Array([11, 22, 33, 44]);
    await gw.sendFile(token, {
      to: "5511999990000",
      kind: "image",
      bytes: raw,
      mimeType: "image/jpeg; charset=binary",
      fileName: "pic.jpg",
    });
    await gw.sendFile(token, {
      to: "5511999990000",
      kind: "document",
      bytes: new Blob([raw], { type: "application/pdf" }),
      mimeType: "application/pdf",
      fileName: "doc.pdf",
    });
    expect(seen.map((s) => [s.name, s.type, [...s.bytes]])).toEqual([
      ["pic.jpg", "image/jpeg", [11, 22, 33, 44]],
      ["doc.pdf", "application/pdf", [11, 22, 33, 44]],
    ]);
  });

  test("video-light and avatar-gif drain >128 KB stderr concurrently without pipe deadlock", async () => {
    const dir = await mkdtemp(join(tmpdir(), "w18-stderr-"));
    try {
      // Fake ffmpeg that floods >256 KB to stderr (exceeding Linux's 64 KB pipe capacity) before writing output.
      const fakeBin = join(dir, "fake-ffmpeg.sh");
      await Bun.write(
        fakeBin,
        `#!/bin/sh
out=""
for arg in "$@"; do out="$arg"; done
dd if=/dev/zero bs=4096 count=64 2>/dev/null | tr '\\0' 'E' >&2
printf 'GIF89a-ok' > "$out"
exit 0
`,
      );
      Bun.spawnSync(["chmod", "+x", fakeBin]);

      const lightCopy = createFfmpegLightCopy(fakeBin);
      if (!lightCopy) throw new Error("expected lightCopy");
      const lightOut = await lightCopy(new Uint8Array([1, 2, 3]));
      expect(new TextDecoder().decode(lightOut)).toBe("GIF89a-ok");

      const videoCopies = createFfmpegVideoCopies(fakeBin);
      if (!videoCopies) throw new Error("expected videoCopies");
      const inFile = join(dir, "in.mp4");
      const outFile = join(dir, "out.mp4");
      await Bun.write(inFile, new Uint8Array([1, 2, 3]));
      await videoCopies("light", inFile, outFile);
      expect(await Bun.file(outFile).text()).toBe("GIF89a-ok");

      const avatarGif = createFfmpegAvatarGif(fakeBin);
      if (!avatarGif) throw new Error("expected avatarGif");
      const gifOut = await avatarGif(new Uint8Array([1, 2, 3]), { loop: "frames" });
      expect(new TextDecoder().decode(gifOut)).toBe("GIF89a-ok");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("avatarGifArgs places -t before -i and fps before crop/scale while preserving trim", () => {
    const args = avatarGifArgs("in.mp4", "out.gif", { loop: "frames", seconds: 3, side: 160, fps: 12, colors: 96 });
    const tIdx = args.indexOf("-t");
    const iIdx = args.indexOf("-i");
    expect(tIdx).toBeGreaterThan(-1);
    expect(args[tIdx + 1]).toBe("3");
    expect(tIdx).toBeLessThan(iIdx);
    const fc = args[args.indexOf("-filter_complex") + 1] ?? "";
    expect(fc).toContain("trim=0:3");
    expect(fc.indexOf("fps=12")).toBeLessThan(fc.indexOf("crop="));
    expect(fc.indexOf("fps=12")).toBeLessThan(fc.indexOf("scale=160:160"));
  });

  test("image-preview caches missing libwebp capability and skips subsequent WebP spawns", async () => {
    const dir = await mkdtemp(join(tmpdir(), "w18-imgprev-"));
    try {
      const logFile = join(dir, "calls.log");
      const fakeBin = join(dir, "fake-ffmpeg.sh");
      // Fails on libwebp, succeeds on mjpeg (writes valid bytes).
      await Bun.write(
        fakeBin,
        `#!/bin/sh
echo "$*" >> '${logFile}'
out=""
for arg in "$@"; do out="$arg"; done
case "$*" in
  *libwebp*) exit 1 ;;
  *) printf '\\xff\\xd8\\xff\\xd9' > "$out"; exit 0 ;;
esac
`,
      );
      Bun.spawnSync(["chmod", "+x", fakeBin]);

      const preview = createFfmpegImagePreview(fakeBin);
      if (!preview) throw new Error("expected preview");
      const r1 = await preview(new Uint8Array([1, 2, 3]), { width: 320 });
      const r2 = await preview(new Uint8Array([1, 2, 3]), { width: 640 });
      const r3 = await preview(new Uint8Array([1, 2, 3]), { width: 800 });

      expect(r1?.contentType).toBe("image/jpeg");
      expect(r2?.contentType).toBe("image/jpeg");
      expect(r3?.contentType).toBe("image/jpeg");
      // Call 1 tried WebP + JPEG (2 spawns); calls 2 and 3 went straight to JPEG (1 spawn each) = 4 total, not 6.
      const lines = (await Bun.file(logFile).text()).trim().split("\n");
      expect(lines).toHaveLength(4);
      expect(lines.filter((l) => l.includes("libwebp"))).toHaveLength(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("gpt-live-voice hot path", () => {
  test("Set lookup, precomputed silence keepalive, Int16Array RMS, and head-index queue", async () => {
    for (const v of GPT_LIVE_VOICES) expect(isGptLiveVoiceId(v)).toBe(true);
    expect(isGptLiveVoiceId("unknown-voice")).toBe(false);
    expect(isGptLiveVoiceId(123)).toBe(false);

    const samples = GPT_LIVE_SAMPLE_RATE / 10;
    const buf = Buffer.alloc(samples * 2);
    for (let i = 0; i < samples; i++) {
      buf.writeInt16LE(Math.round(4000 * Math.sin((2 * Math.PI * 440 * i) / GPT_LIVE_SAMPLE_RATE)), i * 2);
    }
    const voicedDelta = buf.toString("base64");
    const frameMsg = JSON.stringify({ type: "session.output_audio.delta", delta: voicedDelta });
    const endedMsg = JSON.stringify({ type: "session.speech.ended" });
    const startedMsg = JSON.stringify({ type: "session.started" });

    const voice = createGptLiveVoice("sk-test", {
      createSocket: () => {
        const listeners = new Map<string, Set<(ev: unknown) => void>>();
        const sock: GptLiveSocketLike = {
          readyState: 1,
          addEventListener(type, fn) {
            let s = listeners.get(type);
            if (!s) {
              s = new Set();
              listeners.set(type, s);
            }
            s.add(fn);
          },
          send(data) {
            const p = JSON.parse(data) as { type: string };
            if (p.type === "session.start") {
              queueMicrotask(() => {
                for (const fn of listeners.get("message") ?? []) fn({ data: startedMsg });
              });
            } else if (p.type === "session.instructions.append") {
              queueMicrotask(() => {
                for (let i = 0; i < 600; i++) {
                  for (const fn of listeners.get("message") ?? []) fn({ data: frameMsg });
                }
                for (const fn of listeners.get("message") ?? []) fn({ data: endedMsg });
              });
            }
          },
          close() {},
        };
        queueMicrotask(() => {
          for (const fn of listeners.get("open") ?? []) fn({});
        });
        return sock;
      },
    });

    const out = await voice.speakPcm({ text: "hello" });
    expect(out.pcm.byteLength).toBe(600 * samples * 2);
    expect(out.durationMs).toBe(60_000);
    voice.closeAll();
  });
});

describe("reliability & event-loop hygiene", () => {
  test("sandbox-launcher uses async FS and preserves 0o700/0o600 permissions", async () => {
    const root = await mkdtemp(join(tmpdir(), "w18-sandbox-"));
    try {
      const orgId = "0193aaaa-0000-7000-8000-000000000099";
      const launcher = createProcessSandboxLauncher({
        root,
        serverUrl: "https://dougbot.example",
        command: ["dougbot-runner"],
        spawn: (argv) =>
          argv.includes("pair")
            ? { exited: Promise.resolve(0), kill() {} }
            : { exited: new Promise<number>(() => {}), kill() {} },
      });
      await launcher.launch({ orgId, enrollCode: "secret-code" });
      const p = sandboxPaths(root, orgId);
      expect((await stat(p.dir)).mode & 0o777).toBe(0o700);
      expect((await stat(p.home)).mode & 0o777).toBe(0o700);
      expect((await stat(p.workspace)).mode & 0o777).toBe(0o700);
      expect((await stat(p.enroll)).mode & 0o777).toBe(0o600);
      expect(await Bun.file(p.enroll).text()).toBe("secret-code");
      launcher.stopAll();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("meeting-relay runs own.health() concurrently with client.services()", async () => {
    const own = createFakeMeetingBridge();
    own.setAccount(true);
    let healthStartedAt = 0;
    let servicesStartedAt = 0;
    own.health = async () => {
      healthStartedAt = performance.now();
      await Bun.sleep(40);
      return [
        {
          protocolVersion: MEETING_PROTOCOL_VERSION,
          workerId: "w1",
          workerUrl: "http://w1:8090",
          bootId: "b1",
          busy: false,
          activeSessionId: null,
          platforms: ["google_meet"],
          account: true,
        },
      ];
    };
    const bridge = withRelayedMeetings(own, {
      available: () => true,
      services: async () => {
        servicesStartedAt = performance.now();
        await Bun.sleep(40);
        return { pricing: null, services: [], capabilities: { meetings: true } };
      },
      request: async () => {
        throw new Error("relay should not be called when own signed-in worker is available");
      },
    });
    if (!bridge) throw new Error("expected bridge");

    const t0 = performance.now();
    const res = await bridge.startSession(
      { sessionId: "s1", mode: "direct", proxyUser: "u", proxyPass: "p", ttlSec: 60 },
      {
        sessionId: "s1",
        platform: "google_meet",
        meetingUrl: "https://meet.google.com/abc-defg-hij",
        displayName: "Doug",
        transparencyNotice: "Notice",
        sessionCode: "abc123",
        lobbyTimeoutSec: 60,
        maxDurationSec: 600,
        emptyRoomTimeoutSec: 60,
        proxyUser: "u",
        proxyPass: "p",
      },
      { orgId: "org1", relay: true },
    );
    const elapsed = performance.now() - t0;
    expect(res.workerId).toBe("fake-worker-1");
    // Both started within a few ms of each other (concurrent, not 80ms sequential waterfall).
    expect(Math.abs(healthStartedAt - servicesStartedAt)).toBeLessThan(20);
    expect(elapsed).toBeLessThan(75);
  });

  test("human-check caps blocked map at 50,000 entries and cancels 5xx response bodies on retry", async () => {
    let canceled = 0;
    let attempts = 0;
    const fakeFetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url === TURNSTILE_SCRIPT_URL) return new Response("/* ok */");
      expect(url).toBe(TURNSTILE_VERIFY_URL);
      attempts++;
      if (attempts === 1) {
        const stream = new ReadableStream({
          start(c) {
            c.enqueue(new Uint8Array([1, 2, 3]));
          },
          cancel() {
            canceled++;
          },
        });
        return new Response(stream, { status: 502 });
      }
      return Response.json({ success: false, "error-codes": ["invalid-input-response"] });
    }) as typeof fetch;

    const now = Date.parse("2026-11-01T00:00:00Z");
    const check = createTurnstileCheck({
      siteKey: "sk",
      secretKey: "sec",
      hostnames: ["dougbot.app"],
      fetch: fakeFetch,
      now: () => now,
    });

    // First verify triggers 502 (canceled) then retries and succeeds with invalid-input-response -> human_check.
    expect(await check.verify("tok-1", "sign-in", "203.0.113.1")).toBe("human_check");
    expect(canceled).toBe(1);

    // Flood 50,200 distinct IPv4 addresses via "unavailable": map must stay capped at 50,000.
    await check.probe();
    for (let i = 0; i < 50_200; i++) {
      const a = 10 + ((i >>> 16) & 0xff);
      const b = (i >>> 8) & 0xff;
      const c = i & 0xff;
      const res = await check.verify("unavailable", "sign-in", `${a}.${b}.${c}.1`);
      if (res !== "human_check_blocked") throw new Error(`unexpected ${res}`);
    }
    expect(check.status().blocked).toBe(50_000);
  });
});

describe("providers live-voice & custom boundedFetch", () => {
  test("live-voice O(1) lookups and pre-partitioned arrays match legacy behavior 100%", () => {
    const legacyHash = (agentId: string) => {
      let hash = 0;
      for (const ch of agentId) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
      return hash;
    };
    const autoVoices = [
      "marin",
      "cedar",
      "bossa",
      "quartz",
      "ripple",
      "vesper",
      "willow",
      "stone",
      "gleam",
      "meridian",
      "tempo",
      "beacon",
      "delta",
      "cinder",
    ] as const;

    const legacyLiveVoiceFor = (agentId: string, chosen?: string | null) => {
      if (chosen && (LIVE_VOICES as readonly string[]).includes(chosen)) return chosen;
      return autoVoices[legacyHash(agentId) % autoVoices.length] ?? DEFAULT_LIVE_VOICE;
    };
    const legacyLiveVoiceChoices = (agentId: string) => {
      const own = autoVoices.indexOf(legacyLiveVoiceFor(agentId) as (typeof autoVoices)[number]);
      return [...autoVoices.slice(own), ...autoVoices.slice(0, own)];
    };
    const legacyHouseVoiceFor = (agentId: string, chosen?: string | null, liveVoice?: string | null) => {
      if (chosen && (HOUSE_VOICES as readonly string[]).includes(chosen)) return chosen;
      const lv =
        liveVoice && (LIVE_VOICES as readonly string[]).includes(liveVoice) ? liveVoice : legacyLiveVoiceFor(agentId);
      const presentation = LIVE_VOICE_CATALOG.find((x) => x.id === lv)?.presentation;
      const pool = HOUSE_VOICE_CATALOG.filter((v) => !presentation || v.presentation === presentation);
      return pool[legacyHash(agentId) % pool.length]?.id ?? DEFAULT_HOUSE_VOICE;
    };
    const legacyGeminiChoices = (agentId: string, liveVoice?: string | null) => {
      const lv =
        liveVoice && (LIVE_VOICES as readonly string[]).includes(liveVoice) ? liveVoice : legacyLiveVoiceFor(agentId);
      const presentation = LIVE_VOICE_CATALOG.find((x) => x.id === lv)?.presentation;
      const pool = GEMINI_VOICE_CATALOG.filter((v) => !presentation || v.presentation === presentation).map(
        (v) => v.id,
      );
      const own = pool.length ? legacyHash(agentId) % pool.length : 0;
      return [...pool.slice(own), ...pool.slice(0, own)];
    };
    const legacyGeminiVoiceFor = (agentId: string, chosen?: string | null, liveVoice?: string | null) => {
      if (chosen && (GEMINI_VOICES as readonly string[]).includes(chosen)) return chosen;
      return legacyGeminiChoices(agentId, liveVoice)[0] ?? DEFAULT_GEMINI_VOICE;
    };

    const agentIds = [
      "",
      "a",
      "agent-🚀-emoji-test",
      ...Array.from({ length: 150 }, (_, i) => `0193aaaa-0000-7000-8000-${String(i).padStart(12, "0")}`),
    ];

    for (const id of agentIds) {
      expect(liveVoiceFor(id)).toBe(legacyLiveVoiceFor(id));
      expect(liveVoiceChoices(id)).toEqual(legacyLiveVoiceChoices(id));
      expect(houseVoiceFor(id)).toBe(legacyHouseVoiceFor(id));
      expect(houseVoiceFor(id, null, "marin")).toBe(legacyHouseVoiceFor(id, null, "marin"));
      expect(houseVoiceFor(id, null, "cedar")).toBe(legacyHouseVoiceFor(id, null, "cedar"));
      expect(geminiVoiceFor(id)).toBe(legacyGeminiVoiceFor(id));
      expect(geminiVoiceFor(id, null, "bossa")).toBe(legacyGeminiVoiceFor(id, null, "bossa"));
      expect(geminiVoiceChoices(id)).toEqual(legacyGeminiChoices(id));
      expect(geminiVoiceChoices(id, "tempo")).toEqual(legacyGeminiChoices(id, "tempo"));
    }

    for (const v of LIVE_VOICES) {
      expect(isLiveVoice(v)).toBe(true);
      expect(liveVoiceInfo(v)?.id).toBe(v);
    }
    for (const v of HOUSE_VOICES) {
      expect(isHouseVoice(v)).toBe(true);
      expect(houseVoiceInfo(v)?.id).toBe(v);
    }
    for (const v of GEMINI_VOICES) {
      expect(isGeminiVoice(v)).toBe(true);
      expect(geminiVoiceInfo(v)?.id).toBe(v);
    }
    expect(isLiveVoice("nope")).toBe(false);
    expect(isHouseVoice("nope")).toBe(false);
    expect(isGeminiVoice("nope")).toBe(false);

    // Perf sanity: optimized lookups beat legacy filter/find loop.
    const tLegacy = performance.now();
    for (let i = 0; i < 10_000; i++) {
      const id = agentIds[i % agentIds.length] ?? "";
      legacyHouseVoiceFor(id);
      legacyGeminiVoiceFor(id);
      legacyGeminiChoices(id);
    }
    const legacyMs = performance.now() - tLegacy;

    const tOpt = performance.now();
    for (let i = 0; i < 10_000; i++) {
      const id = agentIds[i % agentIds.length] ?? "";
      houseVoiceFor(id);
      geminiVoiceFor(id);
      geminiVoiceChoices(id);
    }
    const optMs = performance.now() - tOpt;
    expect(optMs).toBeLessThan(legacyMs);
  });

  test("custom boundedFetch direct ReadableStream enforces cap, cancels upstream, and streams fast", async () => {
    let upstreamCanceled = false;
    const endless = (async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            controller.enqueue(new Uint8Array(1024));
          },
          cancel() {
            upstreamCanceled = true;
          },
        }),
      )) as unknown as typeof fetch;

    const oversized = await boundedFetch(endless, { maxBytes: 4096, timeoutMs: 30_000 })("https://gw.example/v1");
    await expect(oversized.bytes()).rejects.toThrow("too large");
    expect(upstreamCanceled).toBe(true);

    // Throughput check: direct pull wrapper streams 16 MB in 4 KB chunks cleanly with exact byte count.
    const chunk = new Uint8Array(4096);
    chunk.fill(0xab);
    const makeStreamFetch = () =>
      (async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(c) {
              for (let i = 0; i < 4096; i++) c.enqueue(chunk);
              c.close();
            },
          }),
        )) as unknown as typeof fetch;

    const bf = boundedFetch(makeStreamFetch(), { maxBytes: 32_000_000, timeoutMs: 30_000 });
    const res = await bf("https://gw.example/v1");
    if (!res.body) throw new Error("expected body");
    let total = 0;
    for await (const c of res.body) total += c.byteLength;
    expect(total).toBe(4096 * 4096);
  });
});
