import { describe, expect, test } from "bun:test";
import {
  createFakeMeetingBridge,
  createHttpMeetingBridge,
  createSpeechEngine,
  encodeSocks5Address,
  MEETING_PROTOCOL_VERSION,
  MeetingBridgeError,
} from "../src";

describe("SOCKS5 literal address encoding (doug-0126)", () => {
  test("encodes IPv4 with ATYP=0x01", () => {
    const buf = encodeSocks5Address("203.0.113.42");
    expect([...buf]).toEqual([1, 203, 0, 113, 42]);
  });

  test("encodes IPv6 with ATYP=0x04", () => {
    const buf = encodeSocks5Address("[2001:db8::1]");
    expect(buf[0]).toBe(4);
    expect(buf.length).toBe(17);
    expect(buf.readUInt16BE(1)).toBe(0x2001);
    expect(buf.readUInt16BE(3)).toBe(0x0db8);
    expect(buf.readUInt16BE(15)).toBe(0x0001);
  });

  test("encodes hostname with ATYP=0x03", () => {
    const buf = encodeSocks5Address("meet.google.com");
    expect(buf[0]).toBe(3);
    expect(buf[1]).toBe("meet.google.com".length);
    expect(buf.subarray(2).toString("latin1")).toBe("meet.google.com");
  });
});

describe("Speech audio/ogg extension fix", () => {
  test("sends audio/ogg as voice.ogg instead of voice.m4a", async () => {
    let sentFileName = "";
    const engine = createSpeechEngine(
      "local",
      { baseUrl: "http://speech.test/v1", model: "parakeet" },
      {
        fetch: (async (_url: string | URL | Request, init?: RequestInit) => {
          const form = init?.body as FormData;
          const file = form.get("file") as File;
          sentFileName = file.name;
          return new Response(JSON.stringify({ text: "olá mundo" }), { status: 200 });
        }) as unknown as typeof fetch,
      },
    );
    expect(engine).not.toBeNull();
    const out = await engine!.file({
      audio: new Uint8Array([1, 2, 3]),
      contentType: "audio/ogg; codecs=opus",
      language: "pt",
      terms: [],
    });
    expect(out.text).toBe("olá mundo");
    expect(sentFileName).toBe("voice.ogg");
  });
});

describe("createHttpMeetingBridge", () => {
  test("fails over on 409 busy to the next free worker and cleans up tunnel", async () => {
    const deletedTunnels: string[] = [];
    const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url === "http://w1:8090/health") {
        return new Response(
          JSON.stringify({
            protocolVersion: MEETING_PROTOCOL_VERSION,
            workerId: "w1",
            bootId: "b1",
            busy: false,
            platforms: ["google_meet"],
          }),
        );
      }
      if (url === "http://w2:8090/health") {
        return new Response(
          JSON.stringify({
            protocolVersion: MEETING_PROTOCOL_VERSION,
            workerId: "w2",
            bootId: "b2",
            busy: false,
            platforms: ["google_meet", "microsoft_teams"],
          }),
        );
      }
      if (url.includes("/v1/tunnels/")) {
        if (init?.method === "DELETE") deletedTunnels.push(url);
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url === "http://w1:8090/v1/sessions/s1" && init?.method === "PUT") {
        return new Response(JSON.stringify({ error: "busy" }), { status: 409 });
      }
      if (url === "http://w2:8090/v1/sessions/s1" && init?.method === "PUT") {
        return new Response(JSON.stringify({ workerId: "w2", bootId: "b2", state: "joining" }), { status: 201 });
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    const bridge = createHttpMeetingBridge({
      workerUrls: ["http://w1:8090", "http://w2:8090"],
      apiKey: "test-secret-key-123456",
      fetch: fakeFetch,
    });
    const res = await bridge.startSession(
      { sessionId: "s1", mode: "direct", proxyUser: "u", proxyPass: "p", ttlSec: 600 },
      {
        sessionId: "s1",
        platform: "google_meet",
        meetingUrl: "https://meet.google.com/abc-defg-hij",
        displayName: "DougBot Notes",
        transparencyNotice: "Notice",
        sessionCode: "a1b2c3",
        lobbyTimeoutSec: 600,
        maxDurationSec: 14400,
        emptyRoomTimeoutSec: 120,
        proxyUser: "u",
        proxyPass: "p",
      },
    );
    expect(res.workerId).toBe("w2");
    expect(res.workerUrl).toBe("http://w2:8090");
    expect(deletedTunnels).toEqual(["http://w1:8090/v1/tunnels/s1"]);
  });

  test("a start that needs an account never goes in as a guest: busy while the signed-in worker is", async () => {
    const puts: string[] = [];
    const worker = (account: boolean, busy: boolean) => ({
      protocolVersion: MEETING_PROTOCOL_VERSION,
      workerId: "w",
      bootId: "b",
      busy,
      platforms: ["google_meet"],
      account,
    });
    const bridge = createHttpMeetingBridge({
      workerUrls: ["http://signed-in:8090", "http://guest:8090"],
      apiKey: "test-secret-key-123456",
      fetch: (async (url: string, init?: RequestInit) => {
        if (String(url).endsWith("/health")) return Response.json(worker(String(url).includes("signed-in"), false));
        if (init?.method === "PUT") puts.push(String(url));
        return String(url).includes("/v1/sessions/")
          ? Response.json({ error: "busy" }, { status: 409 })
          : Response.json({ ok: true });
      }) as unknown as typeof fetch,
    });
    const session = {
      sessionId: "s1",
      platform: "google_meet" as const,
      meetingUrl: "https://meet.google.com/abc-defg-hij",
      displayName: "DougBot Notes",
      transparencyNotice: "Notice",
      sessionCode: "a1b2c3",
      lobbyTimeoutSec: 600,
      maxDurationSec: 14400,
      emptyRoomTimeoutSec: 120,
      proxyUser: "u",
      proxyPass: "p",
    };
    await expect(
      bridge.startSession({ sessionId: "s1", mode: "direct", proxyUser: "u", proxyPass: "p", ttlSec: 600 }, session, {
        orgId: "",
        relay: false,
        signedIn: true,
      }),
    ).rejects.toMatchObject({ code: "busy" });
    expect(puts.some((url) => url.includes("guest"))).toBe(false);
  });

  test("rejects protocolVersion mismatch", async () => {
    const fakeFetch = (async () =>
      new Response(
        JSON.stringify({
          protocolVersion: MEETING_PROTOCOL_VERSION + 99,
          workerId: "w1",
          bootId: "b1",
          busy: false,
          platforms: ["google_meet"],
        }),
      )) as unknown as typeof fetch;

    const bridge = createHttpMeetingBridge({
      workerUrls: ["http://w1:8090"],
      apiKey: "test-secret-key-123456",
      fetch: fakeFetch,
    });
    await expect(
      bridge.startSession(
        { sessionId: "s1", mode: "direct", proxyUser: "u", proxyPass: "p", ttlSec: 600 },
        {
          sessionId: "s1",
          platform: "google_meet",
          meetingUrl: "https://meet.google.com/abc-defg-hij",
          displayName: "DougBot Notes",
          transparencyNotice: "Notice",
          sessionCode: "a1b2c3",
          lobbyTimeoutSec: 600,
          maxDurationSec: 14400,
          emptyRoomTimeoutSec: 120,
          proxyUser: "u",
          proxyPass: "p",
        },
      ),
    ).rejects.toMatchObject({ code: "protocol_mismatch" } satisfies Partial<MeetingBridgeError>);
  });
});

describe("createFakeMeetingBridge", () => {
  test("buffers audio until ack frees it", async () => {
    const fake = createFakeMeetingBridge();
    const started = await fake.startSession(
      { sessionId: "s1", mode: "direct", proxyUser: "u", proxyPass: "p", ttlSec: 600 },
      {
        sessionId: "s1",
        platform: "google_meet",
        meetingUrl: "https://meet.google.com/abc-defg-hij",
        displayName: "DougBot Notes",
        transparencyNotice: "Notice",
        sessionCode: "a1b2c3",
        lobbyTimeoutSec: 600,
        maxDurationSec: 14400,
        emptyRoomTimeoutSec: 120,
        proxyUser: "u",
        proxyPass: "p",
      },
    );
    const seq = fake.pushEvent("s1", {
      kind: "audio_ready",
      startMs: 0,
      endMs: 5000,
      durationMs: 5000,
      contentType: "audio/webm",
      speakers: [{ name: "Ana", shareMs: 5000 }],
      confidence: "high",
      audio: new Uint8Array([9, 8, 7]),
    });
    const feed = await fake.pullFeed(started.workerUrl, "s1", 0);
    expect(feed.events).toHaveLength(1);
    const chunk = await fake.fetchAudio(started.workerUrl, "s1", seq);
    expect([...chunk.bytes]).toEqual([9, 8, 7]);
    await fake.ack(started.workerUrl, "s1", seq);
    await expect(fake.fetchAudio(started.workerUrl, "s1", seq)).rejects.toBeInstanceOf(MeetingBridgeError);
  });

  test("records V2 speech turns and screen shares and enforces bootId/epoch", async () => {
    const fake = createFakeMeetingBridge();
    const started = await fake.startSession(
      { sessionId: "s2", mode: "direct", proxyUser: "u", proxyPass: "p", ttlSec: 600 },
      {
        sessionId: "s2",
        platform: "google_meet",
        meetingUrl: "https://meet.google.com/abc-defg-hij",
        displayName: "Doug",
        transparencyNotice: "Notice",
        sessionCode: "a1b2c3",
        lobbyTimeoutSec: 600,
        maxDurationSec: 14400,
        emptyRoomTimeoutSec: 120,
        proxyUser: "u",
        proxyPass: "p",
        interactive: { version: 2, microphone: true, screen: true, screenAudio: true },
      },
    );
    expect(started.media?.version).toBe(2);
    expect(started.epoch).toBeTruthy();

    const auth = { bootId: started.bootId, epoch: started.epoch! };
    await fake.media!.startSpeech(started.workerUrl, "s2", "turn-1", { ...auth, text: "Oi pessoal" });
    await fake.media!.pushSpeechPcm(started.workerUrl, "s2", "turn-1", 1, new Uint8Array(9600), {
      ...auth,
      final: true,
    });
    expect(fake.speechTurns).toHaveLength(1);
    expect(fake.speechTurns[0]?.pcmChunks).toHaveLength(1);

    await fake.media!.startScreen(started.workerUrl, "s2", "share-1", { ...auth, audio: true, label: "Dashboard" });
    await fake.media!.pushScreenFrame(started.workerUrl, "s2", "share-1", 1, new Uint8Array([0xff, 0xd8, 0xff]), auth);
    await fake.media!.pushScreenPcm(started.workerUrl, "s2", "share-1", 1, new Uint8Array(4800), auth);
    await fake.media!.stopScreen(started.workerUrl, "s2", "share-1", auth);
    expect(fake.screenShares).toHaveLength(1);
    expect(fake.screenShares[0]?.frames).toHaveLength(1);
    expect(fake.screenShares[0]?.stopped).toBe(true);

    await expect(
      fake.media!.startSpeech(started.workerUrl, "s2", "turn-2", { bootId: "wrong", epoch: started.epoch! }),
    ).rejects.toMatchObject({ code: "stale" });

    fake.setMediaCapabilities(null);
    await expect(
      fake.startSession(
        { sessionId: "s3", mode: "direct", proxyUser: "u", proxyPass: "p", ttlSec: 600 },
        {
          sessionId: "s3",
          platform: "google_meet",
          meetingUrl: "https://meet.google.com/xyz-uvwx-yzq",
          displayName: "Doug",
          transparencyNotice: "Notice",
          sessionCode: "d4e5f6",
          lobbyTimeoutSec: 600,
          maxDurationSec: 14400,
          emptyRoomTimeoutSec: 120,
          proxyUser: "u",
          proxyPass: "p",
          interactive: { version: 2, microphone: true, screen: true, screenAudio: false },
        },
      ),
    ).rejects.toMatchObject({ code: "busy" });
  });
});
