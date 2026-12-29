import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHttpMeetingBridge } from "../../packages/adapters/src/meeting";
import { startMeetingEgress } from "../meeting-egress/proxy";
import { type AudioChunkReady, ensurePulseNullSink, PULSE_ENV, PULSE_SOCKET, SpeakerAudioCapturer } from "./audio";
import {
  ensureDougBotLogoY4m,
  ensureSilentWav,
  findDougBotLogoPng,
  logoCompositeArgs,
  renderDougBotCameraPpm,
} from "./avatar";
import { BufferBudget, SessionBuffer } from "./buffer";
import {
  type BrowserHandle,
  buildMeetingChromeFlags,
  CdpClient,
  FORBIDDEN_CHROME_FLAGS,
  isAllowedNavigationUrl,
  isBrowserErrorUrl,
  isTransientGoogleAuthUrl,
  launchMeetingBrowser,
  safeHostOf,
} from "./chrome";
import { createGoogleMeetDriver } from "./drivers/google-meet";
import { teamsPreJoinClicks, teamsPreJoinTogglesScript } from "./drivers/microsoft-teams";
import { meetPage } from "./fixtures/meet-page";
import { connectPeers, renderFrame } from "./fixtures/rtc";
import { isStopCommand, nextLateJoinRepostAt, ParticipantTracker } from "./gate";
import { MEDIA_PRELOAD } from "./media-preload";
import { startMeetingBotServer } from "./server";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

describe("meeting-bot invariants (doug-0126)", () => {
  test("Chrome flags strictly forbid AutomationControlled and enforce disable_non_proxied_udp", () => {
    const flags = buildMeetingChromeFlags({
      userDataDir: "/tmp/test-profile",
      debugPort: 19222,
      proxyUrl: "http://meeting-egress:8091",
      logoY4mPath: "/tmp/logo.y4m",
    });
    for (const forbidden of FORBIDDEN_CHROME_FLAGS) {
      expect(flags.some((f) => f.includes(forbidden))).toBe(false);
    }
    // Without it a Chromium signs the bot's account out at Google the second time it opens.
    expect(flags).toContain("--allow-browser-signin=false");
    expect(flags).toContain("--force-webrtc-ip-handling-policy=disable_non_proxied_udp");
    expect(flags).toContain("--use-file-for-fake-video-capture=/tmp/logo.y4m");
  });

  test("Chrome and the recorder reach the same PulseAudio, whatever HOME each one has", async () => {
    expect(PULSE_ENV.PULSE_SERVER).toBe(`unix:${PULSE_SOCKET}`);
    expect(PULSE_SOCKET.startsWith(tmpdir())).toBe(true);
    // Without it the session fails before knocking: `null` is never taken for a sink.
    const path = process.env.PATH;
    process.env.PATH = "/nonexistent";
    try {
      expect(await ensurePulseNullSink()).toBeNull();
    } finally {
      process.env.PATH = path;
    }
  });

  test("a page that goes away answers what was waiting on it with an error, never with silence", async () => {
    const server = Bun.serve({
      port: 0,
      fetch: (req, srv) => (srv.upgrade(req) ? undefined : new Response("no", { status: 400 })),
      websocket: {
        message(ws) {
          ws.close();
        },
      },
    });
    cleanups.push(async () => void (await server.stop(true)));
    const client = await CdpClient.connect(`ws://127.0.0.1:${server.port}`);
    expect(
      await client.send("Runtime.evaluate").then(
        () => "answered",
        (e: Error) => e.message,
      ),
    ).toBe("CDP closed");
    expect(
      await client.send("Page.reload").then(
        () => "answered",
        (e: Error) => e.message,
      ),
    ).toBe("CDP closed");
  });

  test("platform navigation allowlist rejects non-platform and dangerous schemes", () => {
    expect(isAllowedNavigationUrl("google_meet", "https://meet.google.com/abc-defg-hij")).toBe(true);
    expect(isAllowedNavigationUrl("microsoft_teams", "https://teams.live.com/meet/123456")).toBe(true);
    expect(isAllowedNavigationUrl("google_meet", "https://evil.example.com/")).toBe(false);
    expect(isAllowedNavigationUrl("google_meet", "file:///etc/passwd")).toBe(false);
    expect(isAllowedNavigationUrl("microsoft_teams", "data:text/html,hi")).toBe(false);
    expect(isAllowedNavigationUrl("google_meet", "chrome://settings")).toBe(false);
    expect(isTransientGoogleAuthUrl("https://consent.google.com/m")).toBe(true);
    expect(isTransientGoogleAuthUrl("https://accounts.youtube.com/accounts/SetSID")).toBe(true);
    expect(isTransientGoogleAuthUrl("https://evil.example.com/")).toBe(false);
    expect(isBrowserErrorUrl("chrome-error://chromewebdata/")).toBe(true);
    expect(isBrowserErrorUrl("https://meet.google.com/abc-defg-hij")).toBe(false);
    // Diagnostic host label never leaks meeting codes or passcodes.
    expect(safeHostOf("https://meet.google.com/abc-defg-hij")).toBe("meet.google.com");
    expect(safeHostOf("https://teams.live.com/meet/9392232431496?p=TopSecret")).toBe("teams.live.com");
    expect(safeHostOf("chrome-error://chromewebdata/")).toBe("chrome-error");
  });

  test("notes stop matches exact line (bare or with session code) ignoring case/spaces/@ and ignores bot own notice", () => {
    const code = "a1b2c3";
    expect(isStopCommand("notes stop", code)).toBe(true);
    expect(isStopCommand("  @Notes   STOP  ", code)).toBe(true);
    expect(isStopCommand(`notes stop [${code}]`, code)).toBe(true);
    expect(isStopCommand(`NOTES STOP ${code}`, code)).toBe(true);
    expect(isStopCommand("notes stop [other9]", code)).toBe(false);
    expect(isStopCommand("please notes stop now", code)).toBe(false);
    expect(isStopCommand(`DougBot Notes: envie notes stop [${code}]`, code)).toBe(false);
  });

  test("single late-joiner repost window guarantees <= 60 s worst case", () => {
    // Arrival 5 s after notice -> waits until lastNotice + 60 s
    expect(nextLateJoinRepostAt(5_000, 0)).toBe(60_000);
    // Arrival 90 s after notice -> batches for 10 s
    expect(nextLateJoinRepostAt(90_000, 0)).toBe(100_000);
  });

  test("ParticipantTracker handles platform IDs, duplicate names, and total-count fallback", () => {
    const t = new ParticipantTracker();
    t.seed([{ id: null, name: "João" }], 1);
    // Same single João -> not new
    expect(t.observe([{ id: null, name: "João" }], 1)).toBe(false);
    // Second João joins -> counts as new person!
    expect(
      t.observe(
        [
          { id: null, name: "João" },
          { id: null, name: "João" },
        ],
        2,
      ),
    ).toBe(true);
    // Unreadable roster -> increase in totalCount counts as new
    expect(t.observe(null, 3)).toBe(true);
  });

  test("SessionBuffer enforces byte cap and frees audio only after ack", () => {
    const buf = new SessionBuffer(10);
    const s1 = buf.push({ kind: "audio_ready" }, { bytes: new Uint8Array(6), contentType: "audio/webm" });
    const s2 = buf.push({ kind: "audio_ready" }, { bytes: new Uint8Array(6), contentType: "audio/webm" });
    // s1 evicted to stay <= 10 bytes
    expect(buf.getAudio(s1)).toBeNull();
    expect(buf.getAudio(s2)?.bytes.byteLength).toBe(6);
    buf.ack(s2);
    expect(buf.getAudio(s2)).toBeNull();
    expect(buf.audioBytesBuffered).toBe(0);
  });

  test("generates static 1 FPS DougBot logo .y4m virtual camera file", async () => {
    const ppm = renderDougBotCameraPpm();
    expect(ppm.byteLength).toBeGreaterThan(640 * 360 * 3);
    const dir = mkdtempSync(join(tmpdir(), "doug-logo-"));
    cleanups.push(async () => rmSync(dir, { recursive: true, force: true }));
    const y4m = await ensureDougBotLogoY4m(join(dir, "logo.y4m"));
    expect(y4m).not.toBeNull();
    expect(existsSync(y4m!)).toBe(true);
    expect(statSync(y4m!).size).toBeGreaterThan(100_000);
  });

  test("the camera uses the official logo PNG, and falls back to the procedural badge without it (doug-0127)", async () => {
    const png = findDougBotLogoPng();
    expect(png).not.toBeNull();
    expect(png!.endsWith(".png")).toBe(true);
    expect(logoCompositeArgs(png!, "/tmp/out.y4m")).toEqual(
      expect.arrayContaining(["-i", png!, "yuv4mpegpipe", "/tmp/out.y4m", "color=c=0x0a0a0a:s=640x360:r=1"]),
    );
    expect(findDougBotLogoPng(["/nope/missing.png"])).toBeNull();

    const dir = mkdtempSync(join(tmpdir(), "doug-logo-png-"));
    cleanups.push(async () => rmSync(dir, { recursive: true, force: true }));
    const fromPng = await ensureDougBotLogoY4m(join(dir, "png.y4m"), { logoPng: png });
    const fallback = await ensureDougBotLogoY4m(join(dir, "fallback.y4m"), { logoPng: join(dir, "missing.png") });
    expect(fromPng).not.toBeNull();
    expect(fallback).not.toBeNull();
    // One 640x360 4:2:0 frame either way, but different pictures: the PNG was used.
    expect(statSync(fromPng!).size).toBeGreaterThan(300_000);
    expect(statSync(fallback!).size).toBeGreaterThan(300_000);
    expect(Buffer.compare(readFileSync(fromPng!), readFileSync(fallback!))).not.toBe(0);
  });

  test("Teams pre-join: mic always off, logo camera turned on when it starts off (doug-0127)", () => {
    const off = (tid: string) => ({ tid, label: "", checked: false });
    const on = (tid: string) => ({ tid, label: "", checked: true });
    expect(teamsPreJoinClicks([on("toggle-mute"), off("toggle-video")], true)).toEqual([0, 1]);
    expect(teamsPreJoinClicks([on("toggle-mute"), on("toggle-video")], true)).toEqual([0]);
    expect(teamsPreJoinClicks([off("toggle-mute"), on("toggle-video")], false)).toEqual([1]);
    expect(teamsPreJoinClicks([off("toggle-mute"), off("toggle-video")], false)).toEqual([]);
    // The same toggle drawn twice (switch and button): one click per kind.
    expect(
      teamsPreJoinClicks(
        [
          { tid: "", label: "Câmera", checked: false },
          { tid: "toggle-video", label: "", checked: false },
          { tid: "", label: "Microfone", checked: true },
        ],
        true,
      ),
    ).toEqual([0, 2]);

    // The page script runs as is against the page's controls.
    const clicked: string[] = [];
    const el = (tid: string, checked: boolean) => ({
      type: "",
      checked: false,
      getAttribute: (name: string) =>
        name === "data-tid" ? tid : name === "aria-checked" ? String(checked) : name === "aria-label" ? "" : null,
      hasAttribute: (name: string) => name === "aria-checked",
      click: () => clicked.push(tid),
    });
    const fakeDocument = {
      querySelectorAll: () => [el("toggle-mute", true), el("toggle-video", false), el("prejoin-join-button", false)],
    };
    const run = new Function("document", `return ${teamsPreJoinTogglesScript(true)}`);
    expect(run(fakeDocument)).toBe(2);
    expect(clicked).toEqual(["toggle-mute", "toggle-video"]);
  });

  test("E2E CI fixture: Chrome + Xvfb + real RTCPeerConnection + DougBot logo camera + meeting-egress", async () => {
    // Runs automatically when google-chrome & Xvfb exist on the host (skips gracefully in minimal containers)
    const hasChrome =
      (await Bun.spawn(["which", "google-chrome"], { stdout: "ignore", stderr: "ignore" }).exited) === 0;
    const hasXvfb = (await Bun.spawn(["which", "Xvfb"], { stdout: "ignore", stderr: "ignore" }).exited) === 0;
    if (!hasChrome || !hasXvfb) return;

    const dir = mkdtempSync(join(tmpdir(), "doug-e2e-"));
    cleanups.push(async () => rmSync(dir, { recursive: true, force: true }));
    const logoPath = await ensureDougBotLogoY4m(join(dir, "logo.y4m"));

    const fixture = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        return new Response(
          `<!doctype html><html><body>
            <video id="cam" autoplay muted playsinline></video>
            <script>
              window.__runRtc = async () => {
                const stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: true });
                const vTrack = stream.getVideoTracks()[0];
                const vSettings = vTrack ? vTrack.getSettings() : null;
                const pc1 = new RTCPeerConnection();
                const pc2 = new RTCPeerConnection();
                let udpCandidates = 0;
                pc1.onicecandidate = (e) => {
                  if (e.candidate) {
                    if (/ udp /i.test(e.candidate.candidate)) udpCandidates++;
                    pc2.addIceCandidate(e.candidate);
                  }
                };
                pc2.onicecandidate = (e) => e.candidate && pc1.addIceCandidate(e.candidate);
                for (const t of stream.getTracks()) pc1.addTrack(t, stream);
                const offer = await pc1.createOffer();
                await pc1.setLocalDescription(offer);
                await pc2.setRemoteDescription(offer);
                const ans = await pc2.createAnswer();
                await pc2.setLocalDescription(ans);
                await pc1.setRemoteDescription(ans);
                await new Promise((r) => setTimeout(r, 1500));
                let audioPkts = 0;
                const stats = await pc2.getStats();
                stats.forEach((s) => { if (s.type === "inbound-rtp" && s.kind === "audio") audioPkts += s.packetsReceived || 0; });
                return { width: vSettings?.width ?? 0, height: vSettings?.height ?? 0, audioPkts, udpCandidates, webdriver: navigator.webdriver };
              };
            </script></body></html>`,
          { headers: { "content-type": "text/html" } },
        );
      },
    });
    cleanups.push(async () => fixture.stop(true));

    const key = "e2e-bridge-secret-1234567890";
    const egress = await startMeetingEgress({
      bridgeKey: key,
      meetingBotUrl: "http://127.0.0.1:1",
      controlHost: "127.0.0.1",
      proxyHost: "127.0.0.1",
      allowedPorts: new Set([80, 443, fixture.port!]),
      allowLoopback: true,
    });
    cleanups.push(() => egress.close());

    await fetch(`http://127.0.0.1:${egress.controlPort}/v1/tunnels/e2e`, {
      method: "PUT",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify({ mode: "direct", proxyUser: "u", proxyPass: "p", ttlSec: 300 }),
    });

    // 1) Production policy: zero UDP leaks + 640x360 DougBot logo camera + webdriver=false
    const prodBrowser = await launchMeetingBrowser({
      proxyUrl: `http://127.0.0.1:${egress.proxyPort}`,
      proxyUser: "u",
      proxyPass: "p",
      displayNum: 171,
      debugPort: 19371,
      logoY4mPath: logoPath,
    });
    cleanups.push(() => prodBrowser.close());
    await prodBrowser.navigate(`http://127.0.0.1:${fixture.port}/`);
    await Bun.sleep(600);
    const prodRes = await prodBrowser.eval<{
      width: number;
      height: number;
      udpCandidates: number;
      webdriver: boolean;
    }>("window.__runRtc()");
    expect(prodRes.width).toBe(640);
    expect(prodRes.height).toBe(360);
    expect(prodRes.udpCandidates).toBe(0);
    expect(prodRes.webdriver).toBe(false);
    expect(await prodBrowser.pssMb()).toBeLessThan(1500);
    await prodBrowser.close();

    // 2) Local loopback RTCPeerConnection audio flow proof (no external TURN in CI)
    const rtcBrowser = await launchMeetingBrowser({
      proxyUrl: `http://127.0.0.1:${egress.proxyPort}`,
      proxyUser: "u",
      proxyPass: "p",
      displayNum: 172,
      debugPort: 19372,
      logoY4mPath: logoPath,
      allowLocalUdpForTest: true,
    });
    cleanups.push(() => rtcBrowser.close());
    await rtcBrowser.navigate(`http://127.0.0.1:${fixture.port}/`);
    await Bun.sleep(600);
    const rtcRes = await rtcBrowser.eval<{ width: number; height: number; audioPkts: number }>("window.__runRtc()");
    expect(rtcRes.width).toBe(640);
    expect(rtcRes.height).toBe(360);
    expect(rtcRes.audioPkts).toBeGreaterThan(20);
  }, 45_000);
});

test("silent native fallback is exactly one second of 48 kHz mono PCM16LE", () => {
  const dir = mkdtempSync(join(tmpdir(), "doug-wav-"));
  cleanups.push(async () => rmSync(dir, { recursive: true, force: true }));
  const path = ensureSilentWav(join(dir, "silence.wav"));
  const wav = readFileSync(path);
  expect(wav.length).toBe(96044);
  expect(wav.toString("ascii", 0, 4)).toBe("RIFF");
  expect(wav.readUInt16LE(22)).toBe(1);
  expect(wav.readUInt32LE(24)).toBe(48000);
  expect(wav.readUInt16LE(34)).toBe(16);
  expect(wav.subarray(44).every((b) => b === 0)).toBe(true);
  expect(
    buildMeetingChromeFlags({
      userDataDir: dir,
      debugPort: 1,
      proxyUrl: "http://localhost",
      interactive: true,
      silenceWavPath: path,
    }),
  ).toContain(`--use-file-for-fake-audio-capture=${path}`);
});

test("global buffer budget includes event bytes, evicts whole entries and releases once", () => {
  const budget = new BufferBudget(250);
  const a = new SessionBuffer(100, budget),
    b = new SessionBuffer(100, budget);
  const chunk = { bytes: new Uint8Array(100), contentType: "audio/webm" };
  const old = a.push({ kind: "audio_ready" }, chunk);
  b.push({ kind: "audio_ready" }, chunk);
  expect(a.getAudio(old)).toBeNull();
  expect(a.eventsAfter(0)).toHaveLength(0);
  expect(budget.bytes).toBeGreaterThan(100);
  b.push({ kind: "audio_ready" }, { ...chunk, bytes: new Uint8Array(101) });
  expect(b.audioBytesBuffered).toBe(100);
  b.clear();
  a.ack(old);
  expect(budget.bytes).toBe(0);
});

function pcmFixture(size: number) {
  const pcm = Buffer.alloc(size);
  for (let i = 0; i < size; i += 2) pcm.writeInt16LE((i % 96 < 48 ? 1 : -1) * 10000, i);
  return pcm;
}

test("short speech flushes on sustained silence across arbitrary reads, encodes drain in order", async () => {
  const chunks: AudioChunkReady[] = [];
  const capture = new SpeakerAudioCapturer(
    "fixture",
    {
      onChunk: (c) => chunks.push(c),
      onDriftGap: () => {
        throw Error("unexpected gap");
      },
    },
    { interactive: true },
  );
  const quiet = (ms: number) => Buffer.alloc(ms * 32);
  capture.acceptPcm(quiet(1000));
  const short = pcmFixture(200 * 32);
  capture.acceptPcm(short.subarray(0, 77));
  capture.acceptPcm(short.subarray(77));
  capture.acceptPcm(quiet(740));
  await Bun.sleep(100);
  expect(chunks.length).toBe(0);
  capture.acceptPcm(quiet(20));
  await until(() => Promise.resolve(chunks.length === 1));
  expect(chunks[0]).toMatchObject({ startMs: 750, durationMs: 1210, endMs: 1960 });
  capture.acceptPcm(pcmFixture(10000 * 32));
  capture.acceptPcm(quiet(9000));
  capture.acceptPcm(pcmFixture(1000 * 32));
  await capture.stop();
  expect(chunks.map((c) => c.endMs)).toEqual([1960, 11960, 21960]);
  expect(chunks.every((c) => c.bytes.length > 0)).toBe(true);
});

test("V1 silence following a voiced overlap never emits a second chunk", async () => {
  const chunks: AudioChunkReady[] = [];
  const capture = new SpeakerAudioCapturer("fixture", { onChunk: (c) => chunks.push(c), onDriftGap: () => {} });
  capture.acceptPcm(pcmFixture(20000 * 32));
  capture.acceptPcm(Buffer.alloc(9000 * 32));
  await capture.stop();
  expect(chunks.map((c) => c.durationMs)).toEqual([20000]);
});

async function until(check: () => Promise<boolean>, timeout = 5000) {
  const deadline = performance.now() + timeout;
  do {
    if (await check()) return;
    await Bun.sleep(50);
  } while (performance.now() < deadline);
  throw Error(`Condition not reached in ${timeout} ms: ${check.toString()}`);
}

test.skipIf(!Bun.which("google-chrome") || !Bun.which("Xvfb"))(
  "HTTP bridge → egress → worker → WebRTC: isolated audio, decoded 720p presentations, stop gate",
  async () => {
    let browser: BrowserHandle;
    const driver = createGoogleMeetDriver({
      settleMs: 60,
      pollMs: 25,
      chatMs: 1500,
      confirmMs: 1500,
      sendErrorMs: 100,
      leaveMs: 1000,
    });
    const worker = startMeetingBotServer(0, {
      driver,
      async launch(opts) {
        browser = await launchMeetingBrowser({
          ...opts,
          accountFile: undefined,
          pulseSink: undefined,
          proxyUrl: "http://127.0.0.1:1",
          allowLocalUdpForTest: true,
          fixturePages: () => meetPage({ presentation: "menu" }),
        });
        return browser;
      },
    });
    cleanups.push(async () => worker.stop(true));
    const key = "integrated-v2-fixture";
    const proxy = await startMeetingEgress({
      bridgeKey: key,
      meetingBotUrl: `http://127.0.0.1:${worker.port}`,
      controlHost: "127.0.0.1",
      proxyHost: "127.0.0.1",
    });
    cleanups.push(proxy.close);
    const url = `http://127.0.0.1:${proxy.controlPort}`;
    const bridge = createHttpMeetingBridge({ workerUrls: [url], apiKey: key });
    const v2 = bridge.media!;
    const sessionId = "rtc-test";
    const ids = [url, sessionId] as const;
    const creds = { sessionId, proxyUser: "u", proxyPass: "p" };
    expect((await bridge.health())[0]).toMatchObject({ protocolVersion: 1, media: { version: 2, screenAudio: true } });
    const run = await bridge.startSession(
      { ...creds, mode: "direct", ttlSec: 300 },
      {
        ...creds,
        platform: "google_meet",
        meetingUrl: "https://meet.google.com/abc-defg-hij",
        displayName: "DougBot",
        sessionCode: "notice",
        transparencyNotice: "DougBot transcribes and presents. Send notes stop [notice]",
        lobbyTimeoutSec: 5,
        maxDurationSec: 90,
        emptyRoomTimeoutSec: 60,
        useLogoCamera: false,
        interactive: { version: 2, microphone: true, screen: true, screenAudio: true },
      },
    );
    cleanups.push(async () => {
      await bridge.leave(...ids);
      await until(async () => !(await bridge.health())[0]?.busy, 8000);
      await bridge.cleanup(...ids);
    });
    expect(run.epoch).toBeTruthy();
    const auth = { bootId: run.bootId, epoch: run.epoch! };
    const status = () => v2.mediaStatus(...ids);
    const feed = () => bridge.pullFeed(...ids, 0, 0);
    await expect(v2.startSpeech(...ids, "early", auth)).rejects.toMatchObject({ code: "stale" });
    await until(async () => (await feed()).state === "live", 10000);
    const page = browser!;
    await expect(v2.startSpeech(...ids, "format", { ...auth, sampleRate: 16000 })).rejects.toMatchObject({
      code: "unsupported",
    });
    await expect(v2.pushSpeechPcm(...ids, "format", 0, new Uint8Array(16385), auth)).rejects.toMatchObject({
      code: "oversized",
    });
    expect(await page.eval("navigator.mediaDevices.getDisplayMedia().catch(e=>e.name)")).toBe("NotAllowedError");
    for (const stale of [
      { ...auth, epoch: "old" },
      { ...auth, bootId: "old" },
    ]) {
      await expect(v2.startSpeech(...ids, "s", stale)).rejects.toMatchObject({ code: "stale" });
    }
    expect(
      (
        await fetch(`${url}/v2/sessions/rtc-test/speech/s`, {
          method: "PUT",
          body: "{}",
          headers: {
            authorization: `Bearer ${key}`,
            "x-meeting-epoch": auth.epoch,
            "x-meeting-boot-id": auth.bootId,
            "content-type": "text/plain",
          },
        })
      ).status,
    ).toBe(415);
    expect(await v2.startScreen(...ids, "deck", { ...auth, audio: true })).toMatchObject({ ok: true, id: "deck" });
    expect(await page.eval("navigator.mediaDevices.getDisplayMedia().catch(e=>e.name)")).toBe("NotAllowedError");
    expect(await page.callOnPage(connectPeers.toString(), [])).toEqual({ hint: "detail", mic: "live" });
    const energy = () => page.eval<[number, number]>("rtcEnergy()");
    await until(async () => {
      const values = await energy();
      return values.length === 2 && values.every((n) => n >= 0);
    });
    const pcm = pcmFixture(9600);
    await v2.startSpeech(...ids, "s", { ...auth, text: "Testing" });
    for (let i = 0; i < 10; i++)
      expect(await v2.pushSpeechPcm(...ids, "s", i, pcm, auth)).toMatchObject({ acceptedSeq: i });
    await expect(v2.pushSpeechPcm(...ids, "s", 10, pcmFixture(16384), auth)).rejects.toMatchObject({
      code: "backpressure",
    });
    await until(async () => (await energy())[0] > 0.005);
    expect((await energy())[1]).toBeLessThan(0.00001);
    expect((await status()).speechQueuedMs).toBeGreaterThan(0);
    await v2.stopSpeech(...ids, "s", auth);
    expect(await status()).toMatchObject({ micEnabled: false, activeSpeechId: null, speechQueuedMs: 0 });
    await expect(v2.pushSpeechPcm(...ids, "s", 10, pcm, auth)).rejects.toMatchObject({ code: "stale" });
    await expect(v2.startSpeech(...ids, "s", auth)).rejects.toMatchObject({ code: "stale" });
    // WebRTC jitter buffering and Opus decay outlast the immediate gain cut at the source.
    await Bun.sleep(950);
    const afterStop = await energy();
    for (let i = 0; i < 4; i++) await v2.pushScreenPcm(...ids, "deck", i, pcm, { ...auth, ptsMs: i * 200 });
    await until(async () => (await energy())[1] > 0.005);
    await Bun.sleep(200);
    expect((await energy())[0] - afterStop[0]).toBeLessThan(0.00001);

    const scenes = [
      ["Dashboard", "#ff0000", "#0000ff"],
      ["Rosa", "#ff00ff", "#00ffff"],
      ["Sony", "#00ff00", "#ff0000"],
      ["Sony", "#0000ff", "#00ff00"],
      ["Sony", "#ffff00", "#ff00ff"],
      ["VM", "#0000ff", "#ffff00"],
      ["VM", "#00ffff", "#ff0000"],
    ] as const;
    for (const [seq, [source, ...colors]] of scenes.entries()) {
      const jpeg = Buffer.from(await page.callOnPage<string>(renderFrame.toString(), [source, colors, seq]), "base64");
      expect(await v2.pushScreenFrame(...ids, "deck", seq, jpeg, { ...auth, ptsMs: seq * 200 })).toMatchObject({
        acceptedSeq: seq,
      });
      await until(async () => {
        const frame = await page.eval<{ width: number; height: number; pixels: number[][] } | null>("decoded()");
        if (frame?.width !== 1280 || frame.height !== 720) return false;
        return frame.pixels.every((rgb, i) =>
          rgb.every((v, k) => Math.abs(v - parseInt(colors[i]!.slice(1 + 2 * k, 3 + 2 * k), 16)) < 35),
        );
      });
    }
    expect((await status()).screenFramesReceived).toBe(scenes.length);
    // Hot-swap blanks the previous frame immediately and rejects stale writes for the old shareId (M9).
    await v2.startScreen(...ids, "deck-2", { ...auth, replace: true });
    await until(async () => {
      const frame = await page.eval<{ width: number; height: number; pixels: number[][] } | null>("decoded()");
      return Boolean(frame && frame.pixels.every((rgb) => rgb.every((v) => v < 40)));
    });
    const staleJpeg = Buffer.from(
      await page.callOnPage<string>(renderFrame.toString(), ["Old", ["#ffffff", "#ffffff"], 99]),
      "base64",
    );
    await expect(v2.pushScreenFrame(...ids, "deck", 99, staleJpeg, { ...auth, ptsMs: 9900 })).rejects.toMatchObject({
      code: "stale",
    });
    await page.eval("closePeers()");
    await v2.stopScreen(...ids, "deck-2", auth);
    expect(await page.eval("tracks()")).toEqual(["ended", "ended"]);
    await v2.startSpeech(...ids, "final", auth);
    await v2.pushSpeechPcm(...ids, "final", 0, pcm, { ...auth, final: true });
    await until(async () => !(await status()).activeSpeechId);
    expect((await status()).lastSpeech).toEqual({ id: "final", state: "ended" });
    await v2.startSpeech(...ids, "organizer", auth);
    await v2.startScreen(...ids, "takeover", auth);
    await page.eval("meet.organizerMute();meet.takeover()");
    await until(async () => {
      const { activeScreenId, activeSpeechId } = await status();
      return !activeScreenId && !activeSpeechId;
    });
    expect((await status()).lastSpeech).toEqual({ id: "organizer", state: "failed", reason: "device_lost" });
    expect((await feed()).events).toContainEqual(
      expect.objectContaining({ kind: "media_state", id: "takeover", state: "failed", reason: "taken_over" }),
    );
    expect((await feed()).events).toContainEqual(
      expect.objectContaining({ kind: "media_state", id: "organizer", state: "failed", reason: "device_lost" }),
    );
    await v2.startScreen(...ids, "starved", auth);
    const started = performance.now();
    await until(async () => !(await status()).activeScreenId, 12000);
    expect(performance.now() - started).toBeGreaterThanOrEqual(9900);
    expect((await feed()).events).toContainEqual(
      expect.objectContaining({ kind: "media_state", id: "starved", state: "failed", reason: "timeout" }),
    );
    await v2.startScreen(...ids, "pause", auth);
    await v2.startSpeech(...ids, "pause", auth);
    await page.eval("document.querySelector('aside textarea').disabled=true");
    await until(async () => (await feed()).state === "paused");
    expect(await status()).toMatchObject({ micEnabled: false, activeSpeechId: null, activeScreenId: null });
    const oldAuth = { ...auth };
    auth.epoch = (await status()).epoch;
    expect(auth.epoch).not.toBe(oldAuth.epoch);
    await page.eval("document.querySelector('aside textarea').disabled=false");
    await until(async () => (await feed()).state === "live");
    await expect(v2.startSpeech(...ids, "last", oldAuth)).rejects.toMatchObject({ code: "stale" });
    await v2.startSpeech(...ids, "last", auth);
    for (let i = 0; i < 6; i++) await v2.pushSpeechPcm(...ids, "last", i, pcm, auth);
    await v2.startScreen(...ids, "last", auth);
    await page.eval('meet.message("notes stop")');
    await until(async () => (await feed()).events.some((e) => e.kind === "stop_requested"), 1500);
    await expect(v2.pushSpeechPcm(...ids, "last", 6, pcm, auth)).rejects.toMatchObject({ code: "stale" });
    const events = (await feed()).events;
    expect(events).toContainEqual(expect.objectContaining({ kind: "media_state", id: "final", state: "ended" }));
    for (const channel of ["speech", "screen"])
      expect(events).toContainEqual(
        expect.objectContaining({
          kind: "media_state",
          channel,
          id: "last",
          state: "cancelled",
          reason: "gate_closed",
          epoch: auth.epoch,
        }),
      );
  },
  45000,
);

test("the first pending request reserves the worker before reading its body", async () => {
  const worker = startMeetingBotServer(0);
  cleanups.push(async () => worker.stop(true));
  const root = `http://127.0.0.1:${worker.port}`;
  const client = await Bun.connect({ hostname: "127.0.0.1", port: worker.port!, socket: { data() {} } });
  try {
    client.write(
      "PUT /v1/sessions/first HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: 2\r\n\r\n{",
    );
    const health = async () => (await (await fetch(`${root}/health`)).json()) as { activeSessionId: string | null };
    await until(async () => (await health()).activeSessionId === "first", 2000);
    expect((await fetch(`${root}/v1/sessions/second`, { method: "PUT", body: "{}" })).status).toBe(409);
    client.write("}");
    await until(async () => (await health()).activeSessionId === null, 2000);
  } finally {
    client.end();
  }
});

test("interactive audio capturer tracks participant speech activity and triggers barge-in only on sustained voice", () => {
  const speechEvents: boolean[] = [];
  const bargeIns: string[] = [];
  const cap = new SpeakerAudioCapturer(
    "fixture",
    {
      onChunk() {},
      onDriftGap() {},
      onParticipantSpeech: (speaking) => speechEvents.push(speaking),
      onBargeIn: (speaker) => bargeIns.push(speaker),
    },
    { interactive: true },
  );
  const frameBytes = 20 * 32; // 20 ms @ 16 kHz mono s16le
  const loud = (frames: number) => {
    const buf = Buffer.alloc(frames * frameBytes);
    for (let i = 0; i < buf.length; i += 2) buf.writeInt16LE(Math.round(3500 * Math.sin(i / 4)), i);
    return buf;
  };
  const quiet = (frames: number) => Buffer.alloc(frames * frameBytes);

  cap.observeSpeaker("Lucas");
  cap.setAssistantSpeaking(true);
  // Brief 80 ms click/cough (4 frames) must NOT trigger barge-in
  cap.acceptPcm(loud(4));
  cap.acceptPcm(quiet(18));
  expect(bargeIns).toEqual([]);
  expect(speechEvents).toContain(true);
  expect(speechEvents.at(-1)).toBe(false);

  // Sustained 300 ms participant speech (15 frames >= 260 ms) DOES trigger barge-in once!
  cap.acceptPcm(loud(15));
  expect(bargeIns).toEqual(["Lucas"]);
  expect(cap.getSpeechActivity().speaking).toBe(true);
  expect(cap.getSpeechActivity().silenceMs).toBe(0);
  // Continuing to talk does not fire duplicate barge-ins for the same utterance
  cap.acceptPcm(loud(10));
  expect(bargeIns).toEqual(["Lucas"]);
  cap.setAssistantSpeaking(false);
});

test("MEDIA_PRELOAD pushScreenFrame decodes base64 identically with and without Uint8Array.fromBase64", async () => {
  const sample = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]);
  const b64 = sample.toString("base64");

  const runDecode = async (withNativeFromBase64: boolean): Promise<Uint8Array> => {
    let captured: Blob | null = null;
    const fakeTrack = {
      kind: "video",
      readyState: "live",
      contentHint: "",
      stop() {},
      addEventListener() {},
      dispatchEvent() {},
      getSettings: () => ({}),
      applyConstraints: async () => {},
    };
    const fakeStream = {
      getTracks: () => [fakeTrack],
      getAudioTracks: () => [fakeTrack],
      getVideoTracks: () => [fakeTrack],
      addTrack() {},
    };
    const fakeDraw = {
      fillStyle: "",
      font: "",
      textAlign: "",
      textBaseline: "",
      fillRect() {},
      fillText() {},
      drawImage() {},
    };
    const fakeCanvas = {
      width: 1280,
      height: 720,
      getContext: () => fakeDraw,
      captureStream: () => fakeStream,
    };
    const fakeWindow: Record<string, unknown> = {
      addEventListener() {},
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
    };
    class FakeMediaDevices {
      async getUserMedia() {
        return fakeStream;
      }
      async getDisplayMedia() {
        return fakeStream;
      }
    }
    const fakeNavigator = { mediaDevices: new FakeMediaDevices() };
    const fakeAudioCtx = class {
      state = "running";
      currentTime = 0;
      resume = async () => {};
      createGain = () => ({
        gain: { value: 0, setValueAtTime() {}, cancelScheduledValues() {}, linearRampToValueAtTime() {} },
        connect() {},
        disconnect() {},
      });
      createAnalyser = () => ({
        fftSize: 256,
        connect() {},
        disconnect() {},
        getByteTimeDomainData() {},
      });
    };
    const fakeNode = class {
      stream = fakeStream;
      connect() {}
      disconnect() {}
      start() {}
      stop() {}
    };
    const origFromBase64 = (Uint8Array as unknown as { fromBase64?: unknown }).fromBase64;
    if (!withNativeFromBase64) {
      Object.defineProperty(Uint8Array, "fromBase64", { value: undefined, configurable: true, writable: true });
    }
    try {
      const fn = new Function(
        "window",
        "location",
        "navigator",
        "document",
        "MediaDevices",
        "AudioContext",
        "MediaStreamAudioDestinationNode",
        "ConstantSourceNode",
        "createImageBitmap",
        MEDIA_PRELOAD,
      );
      fn(
        fakeWindow,
        { hostname: "127.0.0.1", protocol: "http:" },
        fakeNavigator,
        { createElement: () => fakeCanvas },
        FakeMediaDevices,
        fakeAudioCtx,
        fakeNode,
        fakeNode,
        async (blob: Blob) => {
          captured = blob;
          return { width: 1280, height: 720, close() {} };
        },
      );
      const api = fakeWindow.__dougMedia as {
        armScreen(id: string, w: number, h: number, fps: number, audio: boolean): boolean;
        pushScreenFrame(id: string, base64: string): Promise<boolean>;
        stopScreen(id: string): boolean;
      };
      expect(api.armScreen("deck", 1280, 720, 10, false)).toBe(true);
      await fakeNavigator.mediaDevices.getDisplayMedia();
      try {
        expect(await api.pushScreenFrame("deck", b64)).toBe(true);
      } finally {
        api.stopScreen("deck");
      }
    } finally {
      Object.defineProperty(Uint8Array, "fromBase64", { value: origFromBase64, configurable: true, writable: true });
    }
    if (!captured) throw new Error("expected createImageBitmap to receive Blob");
    return new Uint8Array(await (captured as Blob).arrayBuffer());
  };

  expect(Buffer.from(await runDecode(true)).equals(sample)).toBe(true);
  expect(Buffer.from(await runDecode(false)).equals(sample)).toBe(true);
});
