import { afterEach, describe, expect, test } from "bun:test";
import {
  createFakeMeetingBridge,
  type FakeMeetingBridge,
  isRelayedMeeting,
  type MeetingBridge,
  type SpeechEngine,
  WalletRelayError,
  withRelayedMeetings,
} from "@dougbot/adapters";
import { eq, schema } from "@dougbot/db";
import {
  enableCaches,
  ensureRightHand,
  getMeetingSessionView,
  leaveMeetingSession,
  type MeetingDeps,
  meetingBotAvailable,
  meetingSettingsView,
  pollDueMeetingSessions,
  type SpeechSettings,
  setWalletRelayBlocked,
  startMeetingSession,
  updateMeetingSettings,
} from "@dougbot/engine";
import { type Fixture, setup } from "../../../packages/engine/test/fixtures";
import { WALLET_RELAY_MEETINGS_LIMITS } from "../src/routes/wallet-relay/meetings";
import { createWalletRelayPair, type WalletRelayPair } from "./wallet-relay-harness";

// DougBot's bot in a self-hosted server's Google Meet call (docs/adr/doug-0126-meeting-bot.md, addendum 2026-12-15):
// the installation's own engine asks, DougBot's relay sends its bot, and the words come back to the installation.

let pair: WalletRelayPair | null = null;
let f: Fixture | null = null;
afterEach(async () => {
  await pair?.close();
  await f?.close();
  pair = null;
  f = null;
});

const MEET = "https://meet.google.com/abc-defg-hij";
const heard: SpeechEngine = {
  id: "groq",
  model: "whisper",
  nanoUsdPerHour: 0,
  minBilledSeconds: 0,
  file: async ({ audio }) => ({ text: `ouvi ${audio.length} bytes` }),
} as SpeechEngine;
const speechOf = (engine: SpeechEngine) =>
  ({ ready: async () => {}, chain: () => [engine], availableFor: async () => true }) as unknown as SpeechSettings;

async function world(
  o: { own?: FakeMeetingBridge | null; atOnce?: number; account?: boolean; engine?: SpeechEngine } = {},
) {
  const dougs = createFakeMeetingBridge({ workerUrl: "http://dougs-egress:8090" });
  dougs.setAccount(o.account ?? true);
  pair = await createWalletRelayPair({ services: { meetings: { bridge: dougs, atOnce: o.atOnce ?? 2 } } });
  f = await setup();
  await ensureRightHand(f.db, f.org.id);
  const bridge = withRelayedMeetings(o.own ?? null, pair.installation.client, { audioTryMs: [1, 1] }) as MeetingBridge;
  const deps: MeetingDeps = {
    db: f.db,
    bridge,
    pubsub: f.pubsub,
    keyWrapper: f.keyWrapper,
    keyWrappers: [f.keyWrapper],
    speech: speechOf(o.engine ?? heard),
    artifacts: f.artifactDeps,
    speechRetryMs: 1,
  };
  const who = { userId: f.owner.id, orgId: f.org.id };
  const start = (meetingUrl = MEET) =>
    startMeetingSession(deps, { ...who, meetingUrl, channelId: f!.general.id, source: "ui" });
  const poll = () => pollDueMeetingSessions(deps, "test", { waitSec: 0 });
  return { dougs, bridge, deps, who, start, poll, relay: pair.relay, client: pair.installation.client };
}

/** The raw route, as an installation that isn't ours would call it. */
async function ask(path: string, init: { method?: string; body?: unknown; org?: string } = {}) {
  const res = await pair!.installation.client.request(`meetings/sessions/${path}`, {
    method: init.method ?? "GET",
    org: init.org ?? "0b0b0b0b-0b0b-4b0b-8b0b-0b0b0b0b0b0b",
    ...(init.body ? { body: JSON.stringify(init.body) } : {}),
  });
  return res.ok
    ? { status: res.status, code: "" }
    : { status: res.status, code: (await WalletRelayError.from(res)).code };
}
const put = (body: Record<string, unknown> = {}, org?: string) =>
  ask(crypto.randomUUID(), { method: "PUT", body: { meetingUrl: MEET, sessionCode: "a1b2c3", ...body }, org });

describe("a self-hosted server's Google Meet call on DougBot's bot", () => {
  test("from the click to the minutes: DougBot's bot hears, the installation transcribes and keeps", async () => {
    const w = await world();
    expect(await meetingBotAvailable(w.deps, w.who.orgId)).toBe(true);
    expect(await meetingSettingsView(w.deps, w.who.userId, w.who.orgId)).toMatchObject({
      available: true,
      workersOnline: 1,
      relay: { on: true, next: true },
    });

    const { session } = await w.start();
    expect(session.status).toBe("joining");
    const [id, sent] = [...w.dougs.started.entries()][0]!;
    // The relay's own id and its own words: the installation's never reach the bot that speaks with DougBot's account.
    expect(id).not.toBe(session.id);
    expect(sent).toMatchObject({ platform: "google_meet", meetingUrl: MEET, displayName: "DougBot Notes" });
    expect(sent.transparencyNotice).toContain(`notes stop [${sent.sessionCode}]`);

    w.dougs.pushEvent(id, { kind: "transparency_posted", code: sent.sessionCode });
    w.dougs.pushEvent(id, { kind: "state_changed", state: "live" });
    const piece = (startMs: number, bytes: number) =>
      w.dougs.pushEvent(id, {
        kind: "audio_ready",
        startMs,
        endMs: startMs + 5000,
        durationMs: 5000,
        contentType: "audio/webm",
        speakers: [{ name: "Ana", shareMs: 5000 }],
        confidence: "high",
        audio: new Uint8Array(bytes),
      });
    piece(0, 3);
    const last = piece(5000, 7);
    await w.poll();
    const live = await getMeetingSessionView(w.deps, w.who.userId, w.who.orgId, session.id);
    expect(live.status).toBe("live");
    expect(live.recentSegments?.map((s) => s.text)).toEqual(["ouvi 3 bytes", "ouvi 7 bytes"]);
    expect(w.dougs.ackedSeq.get(id)).toBe(last);

    await leaveMeetingSession(w.deps, w.who.userId, w.who.orgId, session.id);
    expect(w.dougs.leaveCalls).toEqual([id]);
    await w.poll();
    const done = await getMeetingSessionView(w.deps, w.who.userId, w.who.orgId, session.id);
    expect(done).toMatchObject({ status: "ended", failureReason: null });
    expect(done.transcriptArtifactId).toBeTruthy();
    expect(w.dougs.cleanupCalls).toEqual([id]);

    // What the relay keeps of it: who asked, which worker and for how long. Never the link, a name or a word.
    const rows = await w.relay.db.select().from(schema.meetingRelaySessions);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.endedAt).toBeTruthy();
    expect(JSON.stringify(rows)).not.toMatch(/abc-defg-hij|Ana|ouvi/);
    // And the installation's audit says the call went that way.
    const audit = await w.deps.db
      .select()
      .from(schema.auditLog)
      .where(eq(schema.auditLog.action, "meeting.join_requested"));
    expect(audit[0]?.details).toMatchObject({ relayed: true });
  });

  test("its audio stays home where it was asked to: the switch off, or transcription on this server only", async () => {
    const own = createFakeMeetingBridge();
    const w = await world({ own });
    await updateMeetingSettings(w.deps, w.who.userId, w.who.orgId, { relay: false });
    expect((await meetingSettingsView(w.deps, w.who.userId, w.who.orgId)).relay).toEqual({
      on: false,
      next: false,
      interactiveNext: false,
    });
    await w.start();
    expect([own.started.size, w.dougs.started.size]).toEqual([1, 0]);
    await pair?.close();
    await f?.close();

    const local = createFakeMeetingBridge();
    const l = await world({ own: local, engine: { ...heard, id: "local" } as SpeechEngine });
    expect((await meetingSettingsView(l.deps, l.who.userId, l.who.orgId)).relay).toEqual({
      on: true,
      next: false,
      interactiveNext: false,
    });
    await l.start();
    expect([local.started.size, l.dougs.started.size]).toEqual([1, 0]);
  });

  test("Teams, and a server whose own bot has an account, never go that way", async () => {
    const own = createFakeMeetingBridge();
    const w = await world({ own });
    const teams = await w.start("https://teams.live.com/meet/9392232431496");
    expect([own.started.size, w.dougs.started.size]).toEqual([1, 0]);
    own.pushEvent(teams.session.id, { kind: "ended", durationSeconds: 5 });
    await w.poll();
    own.setAccount(true);
    expect((await meetingSettingsView(w.deps, w.who.userId, w.who.orgId)).relay).toEqual({
      on: true,
      next: false,
      interactiveNext: false,
    });
    await w.start();
    expect([own.started.size, w.dougs.started.size]).toEqual([2, 0]);
  });

  test("DougBot's bots all taken: this server's own still tries; with none, the person hears they are busy", async () => {
    const own = createFakeMeetingBridge();
    const w = await world({ own });
    w.dougs.setBusy(true);
    await w.start();
    expect([own.started.size, w.dougs.started.size]).toEqual([1, 0]);
    await pair?.close();
    await f?.close();

    const alone = await world();
    alone.dougs.setBusy(true);
    await expect(alone.start()).rejects.toMatchObject({ code: "meeting.worker_busy" });
    alone.dougs.setBusy(false);
    await alone.start("https://meet.google.com/xyz-abcd-efg");
    expect(alone.dougs.started.size).toBe(1);
  });

  test("a bot with no account isn't offered: a guest from there is turned down as one from here", async () => {
    const w = await world({ account: false });
    expect((await w.client.services())?.capabilities?.meetings).toBe(false);
    expect(await meetingBotAvailable(w.deps, w.who.orgId)).toBe(false);
    expect(await meetingSettingsView(w.deps, w.who.userId, w.who.orgId)).toMatchObject({
      available: false,
      relay: null,
    });
    await expect(w.start()).rejects.toMatchObject({ code: "meeting.unavailable" });
    expect((await put()).code).toBe("meetings_unavailable");
  });

  test("a piece lost on the way is asked for again, and a speech service that stumbles once is too", async () => {
    let said = 0;
    const w = await world({
      engine: {
        ...heard,
        file: async () => {
          if (++said === 1) throw new Error("stumbled");
          return { text: "as palavras" };
        },
      } as SpeechEngine,
    });
    const { session } = await w.start();
    const [id] = [...w.dougs.started.keys()];
    w.dougs.pushEvent(id!, {
      kind: "audio_ready",
      startMs: 0,
      endMs: 4000,
      durationMs: 4000,
      contentType: "audio/webm",
      speakers: [],
      confidence: "low",
      audio: new Uint8Array(4),
    });
    const fetchAudio = w.dougs.fetchAudio;
    let asked = 0;
    w.dougs.fetchAudio = async (...args) => {
      if (++asked < 3) throw new Error("blip");
      return fetchAudio(...args);
    };
    await w.poll();
    const view = await getMeetingSessionView(w.deps, w.who.userId, w.who.orgId, session.id);
    expect(view.recentSegments?.map((s) => [s.kind, s.text])).toEqual([["speech", "as palavras"]]);
    expect([asked, said]).toEqual([3, 2]);
  });
  test("interactive desktop/self-host calls relay voice and screen media through DougBot's V2 signed-in bot", async () => {
    const w = await world();
    w.deps.voiceOut = {
      id: "elevenlabs",
      defaultVoice: async () => "adam",
      voices: async () => [],
      preview: async () => ({ bytes: new Uint8Array([1, 2, 3]), mimeType: "audio/mpeg" }),
      speak: async () => ({ bytes: new Uint8Array([1, 2, 3]), mimeType: "audio/mpeg" }),
      stream: async () => {
        throw new Error("not used");
      },
    };
    const svcs = await w.client.services();
    expect(svcs?.capabilities).toMatchObject({ meetings: true, meetingsInteractive: true });
    const view = await meetingSettingsView(w.deps, w.who.userId, w.who.orgId);
    expect(view).toMatchObject({
      available: true,
      interactiveAvailable: true,
      relay: { on: true, next: true, interactiveNext: true },
    });

    const { session } = await startMeetingSession(w.deps, {
      ...w.who,
      meetingUrl: MEET,
      channelId: f!.general.id,
      source: "ui",
      interactive: true,
    });
    expect(session.interactive).toBe(true);
    expect(session.mediaCapabilities?.version).toBe(2);
    const [relaySessionId, sent] = [...w.dougs.started.entries()][0]!;
    expect(sent.interactive?.microphone).toBe(true);
    expect(sent.interactive?.screen).toBe(true);
    expect(sent.transparencyNotice).toContain(`notes stop [${sent.sessionCode}]`);

    const [row] = await w.deps.db
      .select()
      .from(schema.meetingSessions)
      .where(eq(schema.meetingSessions.id, session.id));
    expect(row?.workerUrl && isRelayedMeeting(row.workerUrl)).toBe(true);
    const auth = { bootId: row!.workerBootId!, epoch: row!.workerEpoch! };

    // Voice injection over relay
    const speechStart = await w.bridge.media!.startSpeech(row!.workerUrl!, session.id, "turn-1", {
      ...auth,
      text: "Oi pessoal!",
    });
    expect(speechStart.ok).toBe(true);
    const pcmReceipt = await w.bridge.media!.pushSpeechPcm(
      row!.workerUrl!,
      session.id,
      "turn-1",
      1,
      new Uint8Array(9600),
      { ...auth, final: true },
    );
    expect(pcmReceipt.ok).toBe(true);
    await w.bridge.media!.stopSpeech(row!.workerUrl!, session.id, "turn-1", auth);

    // Screen sharing (frames + audio + media status) over relay
    const screenStart = await w.bridge.media!.startScreen(row!.workerUrl!, session.id, "share-1", {
      ...auth,
      width: 1280,
      height: 720,
      fps: 5,
      audio: true,
      label: "Dashboard Q4",
    });
    expect(screenStart.ok).toBe(true);
    const frameReceipt = await w.bridge.media!.pushScreenFrame(
      row!.workerUrl!,
      session.id,
      "share-1",
      1,
      new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
      { ...auth, ptsMs: 0 },
    );
    expect(frameReceipt.ok).toBe(true);
    const screenPcmReceipt = await w.bridge.media!.pushScreenPcm(
      row!.workerUrl!,
      session.id,
      "share-1",
      1,
      new Uint8Array(9600),
      { ...auth, ptsMs: 0 },
    );
    expect(screenPcmReceipt.ok).toBe(true);
    const status = await w.bridge.media!.mediaStatus(row!.workerUrl!, session.id);
    expect(status.epoch).toBe(row!.workerEpoch!);
    expect(status.activeScreenId).toBe("share-1");
    await w.bridge.media!.stopScreen(row!.workerUrl!, session.id, "share-1", auth);

    // Cross-org isolation: another workspace cannot push media to this relayed session
    const foreign = await w.client.request(`meetings/sessions/${session.id}/media`, {
      method: "GET",
      org: "0c0c0c0c-0c0c-4c0c-8c0c-0c0c0c0c0c0c",
    });
    expect(foreign.status).toBe(404);

    // Oversized frame rejected before reaching worker
    const tooBig = await w.client.request(`meetings/sessions/${session.id}/screen/share-1/frame/2`, {
      method: "POST",
      org: w.who.orgId,
      headers: { "x-meeting-boot-id": auth.bootId, "x-meeting-epoch": auth.epoch },
      body: new Uint8Array(300 * 1024),
      contentType: "image/jpeg",
    });
    expect(tooBig.status).toBe(413);

    expect(w.dougs.speechTurns.filter((s) => s.sessionId === relaySessionId)).toHaveLength(1);
    expect(w.dougs.screenShares.filter((s) => s.sessionId === relaySessionId)).toHaveLength(1);
    await leaveMeetingSession(w.deps, w.who.userId, w.who.orgId, session.id);
    await w.poll();
  });
});

describe("the relay's door", () => {
  test("only Google Meet, only a code, and never an address of the installation's making", async () => {
    await world();
    expect((await put({ meetingUrl: "https://teams.live.com/meet/9392232431496" })).code).toBe("invalid_meeting");
    expect((await put({ meetingUrl: "http://169.254.169.254/latest" })).code).toBe("invalid_meeting");
    expect((await put({ sessionCode: "] compre já" })).code).toBe("invalid_code");
    expect((await ask("not-a-uuid", { method: "PUT", body: { meetingUrl: MEET, sessionCode: "a1b2c3" } })).code).toBe(
      "invalid_session",
    );
  });

  test("one call at a time for an installation, as many as lent for all, and a forgotten one frees its place", async () => {
    const w = await world({ atOnce: 1 });
    const key = crypto.randomUUID();
    const body = { meetingUrl: MEET, sessionCode: "a1b2c3" };
    expect((await ask(key, { method: "PUT", body })).status).toBe(201);
    expect((await put()).code).toBe("meetings_busy");
    // Another workspace's id never opens it.
    expect((await ask(`${key}/feed?wait=0`, { org: "0c0c0c0c-0c0c-4c0c-8c0c-0c0c0c0c0c0c" })).code).toBe(
      "meeting_not_found",
    );
    expect((await ask(`${key}/feed?wait=0`)).status).toBe(200);
    const [id] = [...w.dougs.started.keys()];
    await w.relay.db.update(schema.meetingRelaySessions).set({ pulledAt: new Date(Date.now() - 12 * 60_000) });
    await w.dougs.cleanup("", id!);
    expect((await put()).status).toBe(201);
  });

  test("a call that is over frees its place however it is asked for, and a refusal isn't counted", async () => {
    const w = await world({ atOnce: 1 });
    const key = crypto.randomUUID();
    const body = { meetingUrl: MEET, sessionCode: "a1b2c3" };
    expect((await ask(key, { method: "PUT", body })).status).toBe(201);
    for (let i = 0; i < WALLET_RELAY_MEETINGS_LIMITS.perInstallation.limit + 2; i++)
      expect((await put()).code).toBe("meetings_busy");
    const [id] = [...w.dougs.started.keys()];
    w.dougs.pushEvent(id!, { kind: "ended", durationSeconds: 60 });
    // Asked past its last event: nothing comes back but its state.
    expect((await ask(`${key}/feed?wait=0&after=${Number.MAX_SAFE_INTEGER}`)).status).toBe(200);
    expect((await put()).status).toBe(201);
  });

  test("an installation's knocks and hours are counted", async () => {
    const w = await world();
    const end = () => w.relay.db.update(schema.meetingRelaySessions).set({ endedAt: new Date() });
    const free = async () => {
      for (const id of w.dougs.started.keys()) await w.dougs.cleanup("", id);
    };
    await put();
    const longAgo = new Date(Date.now() - WALLET_RELAY_MEETINGS_LIMITS.daySeconds * 1000);
    await w.relay.db.update(schema.meetingRelaySessions).set({ startedAt: longAgo });
    await end();
    await free();
    expect((await put()).code).toBe("daily_limit");
    await w.relay.db.delete(schema.meetingRelaySessions);
    const seen: string[] = [];
    for (let i = 0; i < WALLET_RELAY_MEETINGS_LIMITS.perInstallation.limit; i++) {
      seen.push((await put()).code);
      await end();
      await free();
    }
    expect(seen.at(-1)).toBe("rate_limited");
  });
});

test("a server that reaches no relay keeps its own bot as it was", () => {
  const own = createFakeMeetingBridge();
  expect(withRelayedMeetings(own, null)).toBe(own);
  expect(withRelayedMeetings(null, null)).toBeNull();
  expect([isRelayedMeeting("relay:x"), isRelayedMeeting("http://meeting-egress:8090"), isRelayedMeeting(null)]).toEqual(
    [true, false, false],
  );
});

test("cached wallet-relay auth & meeting session run steady-state media requests with 0 SQL and invalidate on block/delete", async () => {
  enableCaches(true);
  try {
    const w = await world();
    const key = crypto.randomUUID();
    const org = "0b0b0b0b-0b0b-4b0b-8b0b-0b0b0b0b0b0b";
    expect((await ask(key, { method: "PUT", body: { meetingUrl: MEET, sessionCode: "a1b2c3" }, org })).status).toBe(
      201,
    );
    // Warm installation auth + meeting session cache once.
    expect((await ask(`${key}/media`, { org })).status).toBe(200);

    // Count SQL calls on the relay DB during 5 steady-state media status/frame lookups.
    const rawClient = (w.relay.db as unknown as { $client: { query: (...a: unknown[]) => Promise<unknown> } }).$client;
    const origQuery = rawClient.query.bind(rawClient);
    let sqlCalls = 0;
    rawClient.query = async (...args: unknown[]) => {
      sqlCalls++;
      return origQuery(...args);
    };
    try {
      for (let i = 0; i < 5; i++) {
        expect((await ask(`${key}/media`, { org })).status).toBe(200);
      }
      expect(sqlCalls).toBe(0);
    } finally {
      rawClient.query = origQuery;
    }

    // Deleting the session ends it and evicts the meeting session cache (next read hits DB, never re-cached).
    expect((await ask(key, { method: "DELETE", org })).status).toBe(200);
    sqlCalls = 0;
    rawClient.query = async (...args: unknown[]) => {
      sqlCalls++;
      return origQuery(...args);
    };
    try {
      await ask(`${key}/media`, { org });
      expect(sqlCalls).toBe(1);
    } finally {
      rawClient.query = origQuery;
    }

    // Blocking the installation invalidates the auth cache immediately.
    const [inst] = await w.relay.db.select().from(schema.walletRelayInstallations);
    await setWalletRelayBlocked(w.relay.db, inst!.id, true);
    expect((await ask(key, { method: "PUT", body: { meetingUrl: MEET, sessionCode: "d4e5f6" }, org })).status).toBe(
      403,
    );
  } finally {
    enableCaches(false);
  }
});
