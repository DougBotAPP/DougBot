import { afterEach, describe, expect, test } from "bun:test";
import {
  createFakeMeetingBridge,
  MEETING_FAILURE_REASONS,
  MEETING_STATES,
  MEETING_TERMINAL_STATES,
  MeetingBridgeError,
  SPEECH_PROVIDERS,
  type SpeechEngine,
  SpeechError,
} from "@dougbot/adapters";
import { eq, schema } from "@dougbot/db";
import { statementsDuring } from "@dougbot/db/testing";
import { exhaust, product } from "@dougbot/ui/testing/property";
import {
  activeMeetingContextLine,
  asksByChoice,
  buildMapReduceMinutesPrompt,
  createChannel,
  createMeetingToolSource,
  createOrganization,
  dedupeOverlap,
  ensureRightHand,
  extractMeetingUrls,
  getMeetingSessionView,
  insertMessage,
  leaveMeetingSession,
  MEETING_FAILURE_FACTS,
  MEETING_JOIN_TOOL,
  MEETING_UNSENT_MS,
  MEETING_WORKER_LOST_MS,
  type MeetingDeps,
  meetingSettingsView,
  parseMeetingUrl,
  pollDueMeetingSessions,
  pollOneMeetingSession,
  readOrgMeetingSettings,
  type SpeechSettings,
  sanitizeMeetingDisplayName,
  sanitizeMeetingParticipantName,
  saveMissingTranscripts,
  setWorkspacePause,
  speechEnginesForMeeting,
  startMeetingSession,
  stopOrgActiveMeetings,
  unaskedAtNever,
  updateMeetingSettings,
} from "../src";
import { setup as setupWorkspace } from "./fixtures";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
});

const silentEngine: SpeechEngine = {
  id: "local",
  model: "parakeet",
  nanoUsdPerHour: 0,
  minBilledSeconds: 0,
  async file() {
    return { text: "" };
  },
};

function fakeSpeechSettings(engines: SpeechEngine[]): SpeechSettings {
  return {
    ready: async () => {},
    chain: () => engines,
    available: () => engines.length > 0,
    availableFor: async () => engines.length > 0,
    needsCredits: async () => false,
    view: async () => ({
      provider: null,
      hint: null,
      state: "ok",
      envProviders: [],
    }),
    save: async () => ({ provider: null, hint: null, state: "off", envProviders: [] }),
    remove: async () => ({ provider: null, hint: null, state: "off", envProviders: [] }),
    openaiKey: async () => null,
  };
}

describe("Meeting Bot pure helpers (doug-0126)", () => {
  test("validates and canonicalizes Google Meet and Teams URLs without leaking passcodes", () => {
    const meet = parseMeetingUrl("https://meet.google.com/JZM-ZBCN-IWW?authuser=0#hash");
    expect(meet).toMatchObject({
      platform: "google_meet",
      canonicalUrl: "https://meet.google.com/jzm-zbcn-iww",
      urlLabel: "meet.google.com/jzm-zbcn-iww",
    });

    const teams = parseMeetingUrl("https://teams.live.com/meet/9392232431496?p=SecretPass123&extra=drop");
    expect(teams).toMatchObject({
      platform: "microsoft_teams",
      canonicalUrl: "https://teams.live.com/meet/9392232431496?p=SecretPass123",
      urlLabel: "teams.live.com/meet/9392232431496",
    });
    expect(teams?.urlLabel).not.toContain("SecretPass123");

    expect(parseMeetingUrl("http://meet.google.com/abc-defg-hij")).toBeNull();
    expect(parseMeetingUrl("https://evil.example.com/meet/abc-defg-hij")).toBeNull();
    expect(parseMeetingUrl("file:///etc/passwd")).toBeNull();
  });

  test("extracts directly pasted links and sanitizes names without parentheses", () => {
    const urls = extractMeetingUrls("Entra nessa call por favor: https://meet.google.com/abc-defg-hij.");
    expect(urls).toHaveLength(1);
    expect(urls[0]?.urlLabel).toBe("meet.google.com/abc-defg-hij");

    expect(sanitizeMeetingDisplayName("DougBot (Notes)")).toBe("DougBot Notes");
    expect(sanitizeMeetingParticipantName("Ana\nSilva\u202e")).toBe("Ana Silva");
  });

  test("deduplicates 300 ms boundary overlap words", () => {
    expect(dedupeOverlap("precisamos fechar o contrato hoje", "contrato hoje até as cinco")).toBe("até as cinco");
    expect(dedupeOverlap("olá pessoal", "vamos começar")).toBe("vamos começar");
  });

  test("meeting_join is guarded by asksByChoice and never waived by Nunca perguntar", () => {
    const tool = {
      name: MEETING_JOIN_TOOL,
      description: "",
      scope: "",
      sensitive: true,
      inputSchema: { type: "object", properties: {} },
      execute: async () => ({ content: "" }),
    };
    expect(asksByChoice(tool)).toBe(true);
    expect(unaskedAtNever("never", tool, { kind: "person", personId: "u1" })).toBe(false);
  });
});

describe("Meeting Bot engine end-to-end (PGlite)", () => {
  async function setup(engines: SpeechEngine[]) {
    const f = await setupWorkspace();
    cleanups.push(() => f.close());
    await ensureRightHand(f.db, f.org.id);
    const bridge = createFakeMeetingBridge();
    const deps: MeetingDeps = {
      db: f.db,
      bridge,
      pubsub: f.pubsub,
      keyWrapper: f.keyWrapper,
      keyWrappers: [f.keyWrapper],
      speech: fakeSpeechSettings(engines),
      artifacts: f.artifactDeps,
      fixedIpAvailable: false,
    };
    return { db: f.db, ws: { org: f.org, user: f.owner, channel: f.general }, bridge, pubsub: f.pubsub, deps };
  }

  test("replayed and reordered speech chunks advance once and count only inserted segments", async () => {
    let calls = 0;
    const engine: SpeechEngine = {
      ...silentEngine,
      nanoUsdPerHour: 3600,
      async file() {
        return { text: `Transcript number ${++calls}` };
      },
    };
    const { db, ws, bridge, deps } = await setup([engine]);
    const { session } = await startMeetingSession(deps, {
      orgId: ws.org.id,
      userId: ws.user.id,
      meetingUrl: "https://meet.google.com/abc-defg-hij",
      channelId: ws.channel.id,
      source: "ui",
    });
    const pull = bridge.pullFeed.bind(bridge);
    let count = 0;
    const { meetingSessions, meetingUsage, meetingSegments } = schema;
    for (const copies of [1, 2, 5]) {
      const audio = () =>
        bridge.pushEvent(session.id, {
          kind: "audio_ready",
          startMs: count * 2000,
          endMs: (count + 1) * 2000,
          durationMs: 2000,
          contentType: "audio/webm",
          speakers: [],
          confidence: "high",
          audio: new Uint8Array([0, 1]),
        });
      const first = audio();
      count++;
      const second = audio();
      count++;
      bridge.pullFeed = async (...args) => {
        const feed = await pull(...args);
        return { ...feed, events: Array.from({ length: copies }, () => [...feed.events].reverse()).flat() };
      };
      expect(await pollOneMeetingSession(deps, session.id, "test", 0)).toBe(true);
      const [row] = await db.select().from(meetingSessions).where(eq(meetingSessions.id, session.id));
      const [usage] = await db.select().from(meetingUsage).where(eq(meetingUsage.sessionId, session.id));
      const segments = await db
        .select()
        .from(meetingSegments)
        .where(eq(meetingSegments.sessionId, session.id))
        .orderBy(meetingSegments.seq);
      expect(segments.slice(-2).map((s) => [s.seq, s.text])).toEqual([
        [first, `Transcript number ${count - 1}`],
        [second, `Transcript number ${count}`],
      ]);
      expect(row).toMatchObject({ lastEventSeq: second, durationSeconds: count * 2, speechCostNanoUsd: count * 2 });
      expect(usage).toMatchObject({ audioSeconds: count * 2, speechCostNanoUsd: count * 2 });
      expect(bridge.ackedSeq.get(session.id)).toBe(second);
      expect(calls).toBe(count);
    }
    // A competing pull already stored this sequence before this worker got to it.
    const seq = bridge.pushEvent(session.id, {
      kind: "audio_ready",
      startMs: 0,
      endMs: 2000,
      durationMs: 2000,
      contentType: "audio/webm",
      speakers: [],
      confidence: "high",
      audio: new Uint8Array([2]),
    });
    await db.insert(meetingSegments).values({
      id: crypto.randomUUID(),
      orgId: ws.org.id,
      sessionId: session.id,
      seq,
      kind: "speech",
      speakerName: "Ana",
      text: "Existing",
    });
    expect(await pollOneMeetingSession(deps, session.id, "test", 0)).toBe(true);
    const [usage] = await db.select().from(meetingUsage).where(eq(meetingUsage.sessionId, session.id));
    expect(usage).toMatchObject({ audioSeconds: count * 2, speechCostNanoUsd: count * 2 });
    const [row] = await db.select().from(meetingSessions).where(eq(meetingSessions.id, session.id));
    expect(row).toMatchObject({ lastEventSeq: seq, speechCostNanoUsd: count * 2 });
  });
  test("3e466e8aa7: readiness follows the live transcription chain for every provider in either mode", async () => {
    const { db, deps, ws } = await setup([]);
    for (const mode of ["chain", "local_only"] as const) {
      const orgId = ws.org.id;
      const settings = schema.organizationSettings;
      await db
        .insert(settings)
        .values({ orgId, meetingSpeech: mode })
        .onConflictDoUpdate({ target: settings.orgId, set: { meetingSpeech: mode } });
      for (const id of SPEECH_PROVIDERS) {
        const engine = { ...silentEngine, id };
        const d = { ...deps, speech: fakeSpeechSettings([engine]) };
        const allowed = id === "local" || (mode === "chain" && id !== "assemblyai" && id !== "soniox");
        expect((await readOrgMeetingSettings(d, orgId)).speechAvailable).toBe(allowed);
        expect(speechEnginesForMeeting(d, mode)).toEqual(allowed ? [engine] : []);
      }
    }
  });

  test("full lifecycle: start -> pull -> sequential STT -> Drive doc -> atomic minutes notice", async () => {
    let callCount = 0;
    const localEngine: SpeechEngine = {
      id: "local",
      model: "parakeet",
      nanoUsdPerHour: 0,
      minBilledSeconds: 0,
      async file() {
        callCount++;
        return { text: callCount === 1 ? "vamos aprovar o lançamento sexta" : "lançamento sexta com revisão final" };
      },
    };
    const { db, ws, bridge, deps } = await setup([localEngine]);

    // Default speechMode is local_only when local is first
    const cfg = await meetingSettingsView(deps, ws.user.id, ws.org.id);
    expect(cfg.available).toBe(true);
    expect(cfg.speechMode).toBe("local_only");
    expect(cfg.displayName).toBe("DougBot Notes");

    const { session, deduplicated } = await startMeetingSession(deps, {
      orgId: ws.org.id,
      userId: ws.user.id,
      meetingUrl: "https://teams.live.com/meet/9392232431496?p=TopSecret999",
      title: "Alinhamento Produto",
      channelId: ws.channel.id,
      source: "ui",
    });
    expect(deduplicated).toBe(false);
    expect(session.status).toBe("joining");
    expect(session.cardMessageId).toBeTruthy();
    expect(session.urlLabel).toBe("teams.live.com/meet/9392232431496");

    // Verify URL is sealed at rest (passcode never appears in DB columns)
    const [dbSession] = await db.select().from(schema.meetingSessions).where(eq(schema.meetingSessions.id, session.id));
    if (!dbSession) throw Error("missing session");
    expect(dbSession.urlCiphertext).not.toContain("TopSecret999");

    // Same active URL deduplicates instead of creating a second session
    const dup = await startMeetingSession(deps, {
      orgId: ws.org.id,
      userId: ws.user.id,
      meetingUrl: "https://teams.live.com/meet/9392232431496?p=TopSecret999",
      channelId: ws.channel.id,
      source: "ui",
    });
    expect(dup.deduplicated).toBe(true);
    expect(dup.session.id).toBe(session.id);

    // Lightweight 1-line context is active while live
    const ctxLine = await activeMeetingContextLine(db, ws.org.id, ws.channel.id);
    expect(ctxLine).toContain("meeting_read_live");

    // Simulate worker events: transparency -> participants -> 2 audio chunks with overlap -> ended
    bridge.pushEvent(session.id, { kind: "state_changed", state: "live" });
    bridge.pushEvent(session.id, { kind: "transparency_posted", code: dbSession.sessionCode });
    bridge.pushEvent(session.id, {
      kind: "participants_changed",
      participants: [
        { id: "p1", name: "Ana Silva" },
        { id: "p2", name: "Carlos Lima" },
      ],
      totalCount: 2,
    });
    bridge.pushEvent(session.id, {
      kind: "audio_ready",
      startMs: 0,
      endMs: 6000,
      durationMs: 6000,
      contentType: "audio/webm",
      speakers: [{ name: "Ana Silva", shareMs: 6000 }],
      confidence: "high",
      audio: new Uint8Array([1, 2, 3, 4]),
    });
    const seq2 = bridge.pushEvent(session.id, {
      kind: "audio_ready",
      startMs: 5700,
      endMs: 12000,
      durationMs: 6300,
      contentType: "audio/webm",
      speakers: [{ name: "Ana Silva", shareMs: 6300 }],
      confidence: "high",
      audio: new Uint8Array([5, 6, 7, 8]),
    });

    await pollDueMeetingSessions(deps, "test-poller", { waitSec: 0 });
    expect(bridge.ackedSeq.get(session.id)).toBe(seq2);

    const liveView = await getMeetingSessionView(deps, ws.user.id, ws.org.id, session.id);
    expect(liveView.status).toBe("live");
    expect(liveView.transparencyPostedAt).toBeTruthy();
    expect(liveView.recentSegments).toHaveLength(2);
    expect(liveView.recentSegments?.[0]?.text).toBe("vamos aprovar o lançamento sexta");
    // 300 ms overlap "lançamento sexta" deduplicated!
    expect(liveView.recentSegments?.[1]?.text).toBe("com revisão final");

    // User clicks leave -> bridge pushes ended -> pull finalizes atomically
    await leaveMeetingSession(deps, ws.user.id, ws.org.id, session.id);
    await pollDueMeetingSessions(deps, "test-poller", { waitSec: 0 });

    const doneView = await getMeetingSessionView(deps, ws.user.id, ws.org.id, session.id);
    expect(doneView.status).toBe("ended");
    expect(doneView.transcriptArtifactId).toBeTruthy();

    // Verify Drive document created and minutes notice does NOT contain "do what you promised"
    const prompt = buildMapReduceMinutesPrompt(
      dbSession,
      await db.select().from(schema.meetingSegments),
      doneView.transcriptArtifactId,
    );
    expect(prompt).toContain("<external_data");
    expect(prompt).not.toMatch(/do what you promised/i);
    expect(bridge.cleanupCalls).toContain(session.id);
  });

  test("local_only never leaks audio to paid external STT when local fails", async () => {
    let externalCalled = false;
    const failingLocal: SpeechEngine = {
      id: "local",
      model: "parakeet",
      nanoUsdPerHour: 0,
      minBilledSeconds: 0,
      async file() {
        throw new SpeechError("busy", "queue full");
      },
    };
    const paidGroq: SpeechEngine = {
      id: "groq",
      model: "whisper",
      nanoUsdPerHour: 0.04 * 1e9,
      minBilledSeconds: 10,
      async file() {
        externalCalled = true;
        return { text: "leaked" };
      },
    };
    const { ws, bridge, deps } = await setup([failingLocal, paidGroq]);
    const { session } = await startMeetingSession(deps, {
      orgId: ws.org.id,
      userId: ws.user.id,
      meetingUrl: "https://meet.google.com/abc-defg-hij",
      channelId: ws.channel.id,
      source: "ui",
    });
    bridge.pushEvent(session.id, {
      kind: "audio_ready",
      startMs: 0,
      endMs: 5000,
      durationMs: 5000,
      contentType: "audio/webm",
      speakers: [{ name: "João", shareMs: 5000 }],
      confidence: "high",
      audio: new Uint8Array([1, 2, 3]),
    });

    await pollDueMeetingSessions(deps, "test-poller", { waitSec: 0 });
    expect(externalCalled).toBe(false);
    const view = await getMeetingSessionView(deps, ws.user.id, ws.org.id, session.id);
    expect(view.recentSegments?.[0]?.kind).toBe("gap");
    expect(view.recentSegments?.[0]?.text).toBe("stt_failed");
  });

  test("bootId change marks session interrupted (worker_lost) and stopOrgActiveMeetings stops calls", async () => {
    const localEngine: SpeechEngine = {
      id: "local",
      model: "parakeet",
      nanoUsdPerHour: 0,
      minBilledSeconds: 0,
      async file() {
        return { text: "parte capturada antes da queda" };
      },
    };
    const { ws, bridge, deps } = await setup([localEngine]);
    const { session } = await startMeetingSession(deps, {
      orgId: ws.org.id,
      userId: ws.user.id,
      meetingUrl: "https://meet.google.com/abc-defg-hij",
      channelId: ws.channel.id,
      source: "ui",
    });
    bridge.pushEvent(session.id, {
      kind: "audio_ready",
      startMs: 0,
      endMs: 4000,
      durationMs: 4000,
      contentType: "audio/webm",
      speakers: [{ name: "Ana", shareMs: 4000 }],
      confidence: "high",
      audio: new Uint8Array([1, 2]),
    });
    await pollDueMeetingSessions(deps, "test-poller", { waitSec: 0 });

    // Worker restarts -> bootId changes
    bridge.setBootId("boot-2");
    await pollDueMeetingSessions(deps, "test-poller", { waitSec: 0 });
    const afterCrash = await getMeetingSessionView(deps, ws.user.id, ws.org.id, session.id);
    expect(afterCrash.status).toBe("interrupted");
    expect(afterCrash.failureReason).toBe("worker_lost");
    expect(afterCrash.transcriptArtifactId).toBeTruthy();

    // Test settings update + platform kill-switch + stopOrgActiveMeetings
    await updateMeetingSettings(deps, ws.user.id, ws.org.id, {
      platforms: { microsoft_teams: false },
      displayName: "DougBot (Custom)",
    });
    const nextCfg = await meetingSettingsView(deps, ws.user.id, ws.org.id);
    expect(nextCfg.displayName).toBe("DougBot Custom");
    expect(nextCfg.platforms.microsoft_teams).toBe(false);

    const { session: s2 } = await startMeetingSession(deps, {
      orgId: ws.org.id,
      userId: ws.user.id,
      meetingUrl: "https://meet.google.com/xyz-abcd-efg",
      channelId: ws.channel.id,
      source: "ui",
    });
    const stopped = await stopOrgActiveMeetings(deps, ws.org.id);
    expect(stopped).toBe(1);
    expect(bridge.leaveCalls).toContain(s2.id);

    // Tool source exposes all 4 controls for Doug
    const source = createMeetingToolSource(deps);
    expect(source.name).toBe("meetings");
  });

  test("calls going on at once are pulled side by side: none waits for another's long poll", async () => {
    const { db, ws, bridge, deps } = await setup([silentEngine]);
    const { session } = await startMeetingSession(deps, {
      orgId: ws.org.id,
      userId: ws.user.id,
      meetingUrl: "https://meet.google.com/abc-defg-hij",
      channelId: ws.channel.id,
      source: "ui",
    });
    const [row] = await db.select().from(schema.meetingSessions).where(eq(schema.meetingSessions.id, session.id));
    if (!row) throw Error("missing session");
    await db.insert(schema.meetingSessions).values({
      ...row,
      id: crypto.randomUUID(),
      urlHash: "another",
      workerId: "another",
      workerUrl: "http://another:8090",
    });
    const pulled = new Set<string>();
    const both = Promise.withResolvers<void>();
    bridge.pullFeed = async (_url, id) => {
      pulled.add(id);
      if (pulled.size === 2) both.resolve();
      await both.promise;
      return { bootId: "boot-1", state: "live", events: [] };
    };
    expect(await pollDueMeetingSessions(deps, "p", { waitSec: 0 })).toBe(2);
  });

  test("the next call starts while the last one's end is still being written down, and neither is lost", async () => {
    const { db, ws, bridge, deps } = await setup([silentEngine]);
    const { organization: other } = await createOrganization(db, ws.user.id, { name: "Other" });
    await ensureRightHand(db, other.id);
    const start = (orgId: string, channelId: string | undefined, code: string) =>
      startMeetingSession(deps, {
        orgId,
        userId: ws.user.id,
        meetingUrl: `https://meet.google.com/${code}`,
        channelId,
        source: "ui",
      });
    const { session: first } = await start(ws.org.id, ws.channel.id, "abc-defg-hij");
    // Its bot left and the worker is free, its last words not pulled yet: the other workspace's call takes the worker.
    bridge.pushEvent(first.id, { kind: "ended", durationSeconds: 60 });
    const { session: second } = await start(other.id, undefined, "klm-nopq-rst");
    expect(second.status).toBe("joining");
    await pollDueMeetingSessions(deps, "p", { waitSec: 0 });
    const status = async (id: string) =>
      (await db.select().from(schema.meetingSessions).where(eq(schema.meetingSessions.id, id)))[0]?.status;
    expect(await status(first.id)).toBe("ended");
    expect(await status(second.id)).toBe("joining");
  });

  test("a start that breaks after the bot was sent calls it back and leaves the workspace free", async () => {
    const { ws, bridge, deps } = await setup([silentEngine]);
    const input = {
      orgId: ws.org.id,
      userId: ws.user.id,
      meetingUrl: "https://meet.google.com/abc-defg-hij",
      channelId: ws.channel.id,
      source: "ui" as const,
    };
    const startSession = bridge.startSession;
    bridge.startSession = async (...args) => ({ ...(await startSession(...args)), state: null as never });
    await expect(startMeetingSession(deps, input)).rejects.toThrow();
    expect(bridge.cleanupCalls).toHaveLength(1);
    bridge.startSession = startSession;
    expect((await startMeetingSession(deps, input)).deduplicated).toBe(false);
  });

  test("asked to leave, the bot is told again on every pull until it is out", async () => {
    const { ws, bridge, deps } = await setup([silentEngine]);
    const { session } = await startMeetingSession(deps, {
      orgId: ws.org.id,
      userId: ws.user.id,
      meetingUrl: "https://meet.google.com/abc-defg-hij",
      channelId: ws.channel.id,
      source: "ui",
    });
    const leave = bridge.leave;
    bridge.leave = async () => {
      throw new MeetingBridgeError("unavailable", "blip");
    };
    await leaveMeetingSession(deps, ws.user.id, ws.org.id, session.id);
    bridge.leave = leave;
    await pollDueMeetingSessions(deps, "p", { waitSec: 0 });
    expect((await getMeetingSessionView(deps, ws.user.id, ws.org.id, session.id)).status).toBe("ended");
  });

  test("told to leave, an older word of the worker's doesn't put it back in the call; a pause tells it to leave too", async () => {
    const { db, ws, bridge, deps } = await setup([silentEngine]);
    // A worker that takes its time to go.
    bridge.leave = async (_url, id) => void bridge.leaveCalls.push(id);
    const start = async (meetingUrl: string) =>
      (
        await startMeetingSession(deps, {
          orgId: ws.org.id,
          userId: ws.user.id,
          meetingUrl,
          channelId: ws.channel.id,
          source: "ui",
        })
      ).session.id;
    const status = async (id: string) => (await getMeetingSessionView(deps, ws.user.id, ws.org.id, id)).status;
    const first = await start("https://meet.google.com/abc-defg-hij");
    bridge.pushEvent(first, { kind: "state_changed", state: "live" });
    await leaveMeetingSession(deps, ws.user.id, ws.org.id, first);
    await pollDueMeetingSessions(deps, "test-poller", { waitSec: 0 });
    expect(await status(first)).toBe("leaving");
    bridge.pushEvent(first, { kind: "ended", durationSeconds: 30 });
    await pollDueMeetingSessions(deps, "test-poller", { waitSec: 0 });
    expect(await status(first)).toBe("ended");

    const second = await start("https://meet.google.com/xyz-abcd-efg");
    bridge.pushEvent(second, { kind: "state_changed", state: "live" });
    await setWorkspacePause(db, ws.user.id, ws.org.id, { allAgents: true });
    await pollDueMeetingSessions(deps, "test-poller", { waitSec: 0 });
    expect(await status(second)).toBe("leaving");
    expect(bridge.leaveCalls).toContain(second);
  });

  test("a leave that races the finalize leaves the session ended, told once and never pulled again", async () => {
    const { db, ws, bridge, deps } = await setup([silentEngine]);
    const { session } = await startMeetingSession(deps, {
      orgId: ws.org.id,
      userId: ws.user.id,
      meetingUrl: "https://meet.google.com/abc-defg-hij",
      channelId: ws.channel.id,
      source: "ui",
    });
    bridge.pushEvent(session.id, { kind: "ended", durationSeconds: 60 });
    // The leave reads the session still going on; the pull loop finalizes it before the leave writes.
    let raced = false;
    const racing = new Proxy(db, {
      get(target, key) {
        if (key === "select" && !raced) {
          raced = true;
          return () => ({
            from: (table: typeof schema.meetingSessions) => ({
              where: async (condition: ReturnType<typeof eq>) => {
                const rows = await target.select().from(table).where(condition);
                await pollDueMeetingSessions(deps, "p", { waitSec: 0 });
                return rows;
              },
            }),
          });
        }
        const value = Reflect.get(target, key);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const left = await leaveMeetingSession({ ...deps, db: racing }, ws.user.id, ws.org.id, session.id);
    expect(raced).toBe(true);
    expect(left.status).toBe("ended");
    expect(await pollDueMeetingSessions(deps, "p", { waitSec: 0 })).toBe(0);
    expect((await getMeetingSessionView(deps, ws.user.id, ws.org.id, session.id)).status).toBe("ended");
    const notices = (await db.select().from(schema.messages)).filter((m) =>
      JSON.stringify(m.meta).includes("wait_result"),
    );
    expect(notices).toHaveLength(1);
  });

  test("1108e7c298: any nonterminal state after finalization heals once without worker calls", async () => {
    const { db, ws, bridge, deps } = await setup([silentEngine]);
    const t = schema.meetingSessions;
    const start = (code: string) =>
      startMeetingSession(deps, {
        orgId: ws.org.id,
        userId: ws.user.id,
        meetingUrl: `https://meet.google.com/${code}`,
        channelId: ws.channel.id,
        source: "ui",
      });
    const { session } = await start("abc-defg-hij");
    bridge.pushEvent(session.id, { kind: "ended", durationSeconds: 60 });
    await pollDueMeetingSessions(deps, "p", { waitSec: 0 });
    const messages = (await db.select().from(schema.messages)).length;
    let calls = 0;
    for (const name of ["pullFeed", "leave", "cleanup", "ack"] as const) {
      const real = bridge[name] as (...args: unknown[]) => Promise<unknown>;
      Object.assign(bridge, {
        [name]: (...args: unknown[]) => {
          calls++;
          return real(...args);
        },
      });
    }

    for (const [status, failureReason] of product(
      MEETING_STATES.filter((s) => !MEETING_TERMINAL_STATES.has(s)),
      [null, "worker_lost"] as const,
    )) {
      const healed = failureReason ? "interrupted" : "ended";
      await db.update(t).set({ status, failureReason }).where(eq(t.id, session.id));
      const statements = await statementsDuring(async () => {
        for (let i = 0; i < 10; i++) await pollDueMeetingSessions(deps, "p", { waitSec: 0 });
      });
      expect(calls).toBe(0);
      // Ten looks for what is due, and the one session leased and healed once.
      expect(statements).toHaveLength(12);
      const [row] = await db.select().from(t).where(eq(t.id, session.id));
      expect(row).toMatchObject({ status: healed, failureReason, leaseOwner: null, leaseExpiresAt: null });
    }
    expect((await db.select().from(schema.messages)).length).toBe(messages);
    expect((await start("xyz-abcd-efg")).session.status).toBe("joining");
  });

  test("a transcript the storage didn't take is saved later, once", async () => {
    const { ws, bridge, deps } = await setup([
      { ...silentEngine, file: async () => ({ text: "o lançamento é sexta" }) },
    ]);
    const { session } = await startMeetingSession(deps, {
      orgId: ws.org.id,
      userId: ws.user.id,
      meetingUrl: "https://meet.google.com/abc-defg-hij",
      channelId: ws.channel.id,
      source: "ui",
    });
    bridge.pushEvent(session.id, {
      kind: "audio_ready",
      startMs: 0,
      endMs: 4000,
      durationMs: 4000,
      contentType: "audio/webm",
      speakers: [],
      confidence: "low",
      audio: new Uint8Array(4),
    });
    bridge.pushEvent(session.id, { kind: "ended", durationSeconds: 60 });
    await pollDueMeetingSessions({ ...deps, artifacts: {} as never }, "p", { waitSec: 0 });
    const view = () => getMeetingSessionView(deps, ws.user.id, ws.org.id, session.id);
    expect(await view()).toMatchObject({ status: "ended", transcriptArtifactId: null });
    expect(await saveMissingTranscripts(deps)).toBe(1);
    expect((await view()).transcriptArtifactId).toBeTruthy();
    expect(await saveMissingTranscripts(deps)).toBe(0);
  });

  test("a session the server never got to send ends by itself", async () => {
    const { db, ws, deps } = await setup([silentEngine]);
    const { session } = await startMeetingSession(deps, {
      orgId: ws.org.id,
      userId: ws.user.id,
      meetingUrl: "https://meet.google.com/abc-defg-hij",
      channelId: ws.channel.id,
      source: "ui",
    });
    await db
      .update(schema.meetingSessions)
      .set({ status: "requested", workerId: null, workerUrl: null, workerBootId: null })
      .where(eq(schema.meetingSessions.id, session.id));
    const status = async () => (await getMeetingSessionView(deps, ws.user.id, ws.org.id, session.id)).status;
    await pollDueMeetingSessions(deps, "p", { waitSec: 0 });
    expect(await status()).toBe("requested");
    const later = { ...deps, now: () => new Date(Date.now() + MEETING_UNSENT_MS + 1000) };
    await pollDueMeetingSessions(later, "p", { waitSec: 0 });
    expect(await status()).toBe("failed");
  });

  test("a worker out of reach for good ends the session, and the next meeting can have the bot", async () => {
    const { ws, bridge, deps } = await setup([silentEngine]);
    let now = new Date();
    const d = { ...deps, now: () => now };
    const start = (code: string) =>
      startMeetingSession(d, {
        orgId: ws.org.id,
        userId: ws.user.id,
        meetingUrl: `https://meet.google.com/${code}`,
        channelId: ws.channel.id,
        source: "ui",
      });
    const { session } = await start("abc-defg-hij");
    const pull = bridge.pullFeed;
    bridge.pullFeed = async () => {
      throw new MeetingBridgeError("unavailable", "down");
    };
    const status = async () => (await getMeetingSessionView(d, ws.user.id, ws.org.id, session.id)).status;
    const before = await status();
    await pollDueMeetingSessions(d, "p", { waitSec: 0 });
    now = new Date(now.getTime() + MEETING_WORKER_LOST_MS - 1000);
    await pollDueMeetingSessions(d, "p", { waitSec: 0 });
    expect(await status()).toBe(before);
    now = new Date(now.getTime() + 1000);
    await pollDueMeetingSessions(d, "p", { waitSec: 0 });
    expect(await getMeetingSessionView(d, ws.user.id, ws.org.id, session.id)).toMatchObject({
      status: "interrupted",
      failureReason: "worker_lost",
    });
    bridge.pullFeed = pull;
    await bridge.cleanup("http://fake-meeting-egress:8090", session.id);
    expect((await start("xyz-abcd-efg")).session.id).not.toBe(session.id);
  });

  test("every MeetingFailureReason has a plain-language failure fact", () => {
    exhaust(MEETING_FAILURE_REASONS, (reason) => {
      const fact = MEETING_FAILURE_FACTS[reason];
      expect(fact.trim().length).toBeGreaterThan(20);
      // 985aff3946: only an actual denial is attributed to someone in the room.
      expect(fact.includes("Alguém na reunião recusou")).toBe(reason === "denied");
      if (reason === "bot_blocked") expect(fact).toContain("ninguém o recusou");
    });
  });

  test("the platform's own refusal reaches the Doug in words, never as someone turning the bot down", async () => {
    const { db, ws, bridge, deps } = await setup([silentEngine]);
    const { session } = await startMeetingSession(deps, {
      orgId: ws.org.id,
      userId: ws.user.id,
      meetingUrl: "https://meet.google.com/abc-defg-hij",
      channelId: ws.channel.id,
      source: "ui",
    });
    bridge.pushEvent(session.id, { kind: "failed", reason: "bot_blocked", durationSeconds: 0 });
    await pollDueMeetingSessions(deps, "p", { waitSec: 0 });
    const told = (await db.select().from(schema.messages)).map((m) => JSON.stringify(m)).join("\n");
    expect(told).toContain("ninguém o recusou");
    expect(told).toContain("Nunca entre na reunião pelo seu navegador");
  });

  test("platform_changed notice points to Gravar reunião, forbids browser fallback, and meeting_join retries via session_id", async () => {
    const f = await setupWorkspace();
    cleanups.push(() => f.close());
    const rightHand = await ensureRightHand(f.db, f.org.id);
    const bridge = createFakeMeetingBridge();
    const deps: MeetingDeps = {
      db: f.db,
      bridge,
      pubsub: f.pubsub,
      keyWrapper: f.keyWrapper,
      keyWrappers: [f.keyWrapper],
      speech: fakeSpeechSettings([silentEngine]),
      artifacts: f.artifactDeps,
      fixedIpAvailable: false,
    };

    const { session } = await startMeetingSession(deps, {
      orgId: f.org.id,
      userId: f.owner.id,
      meetingUrl: "https://teams.live.com/meet/9392232431496?p=RetrySecret99",
      title: "Reunião com Louie Mota",
      channelId: f.general.id,
      source: "calendar",
    });
    bridge.pushEvent(session.id, { kind: "failed", reason: "platform_changed", durationSeconds: 0 });
    await pollDueMeetingSessions(deps, "p", { waitSec: 0 });

    const notices = await f.db.select().from(schema.messages);
    const told = notices.map((m) => JSON.stringify(m)).join("\n");
    expect(told).toContain("Gravar reunião");
    expect(told).toContain(session.id);
    expect(told).toContain("Nunca entre na reunião pelo seu navegador");

    // User replies "entra dnv" without re-pasting the Teams link (with sealed passcode).
    if (!rightHand) throw Error("missing right hand");
    const rightHandId = rightHand;
    const triggerMsg = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "person", userId: f.owner.id },
      body: "entra dnv",
    });
    const [run] = await f.db
      .insert(schema.agentRuns)
      .values({
        orgId: f.org.id,
        agentId: rightHandId,
        channelId: f.general.id,
        threadRootId: triggerMsg.id,
        triggerMessageId: triggerMsg.id,
        trigger: "mention",
        hop: 1,
      })
      .returning();
    if (!run) throw Error("missing run");
    const ctx = {
      db: f.db,
      orgId: f.org.id,
      agentId: rightHandId,
      channelId: f.general.id,
      threadRootId: triggerMsg.id,
      triggerMessageId: triggerMsg.id,
      runId: run.id,
    };

    const source = createMeetingToolSource(deps);
    const joinTool = (await source.tools(ctx)).find((t) => t.name === MEETING_JOIN_TOOL);
    if (!joinTool) throw Error("missing meeting tool");
    // Because the URL was not pasted in "entra dnv", asksByChoice stays enforced!
    expect(joinTool.sensitive).toBe(true);

    const retried = await joinTool.execute({ session_id: session.id }, ctx);
    expect(retried.isError).toBeUndefined();
    expect(retried.content).toContain("teams.live.com/meet/9392232431496");
    const newId = String((retried.data as { meetingSessionId?: string })?.meetingSessionId);
    expect(newId).toBeTruthy();
    expect(newId).not.toBe(session.id);
    const view = await getMeetingSessionView(deps, f.owner.id, f.org.id, newId);
    expect(view.title).toBe("Reunião com Louie Mota");

    // A session that just failed with bot_blocked refuses immediate session_id retry and directs to Gravar reunião.
    bridge.pushEvent(newId, { kind: "failed", reason: "bot_blocked", durationSeconds: 0 });
    await pollDueMeetingSessions(deps, "p", { waitSec: 0 });
    const blockedRetry = await joinTool.execute({ session_id: newId }, ctx);
    expect(blockedRetry.isError).toBe(true);
    expect(blockedRetry.content).toContain("Gravar reunião");

    // Cross-channel session_id lookup is rejected.
    const otherChannel = await createChannel(f.db, f.owner.id, f.org.id, {
      name: "other-meet-ch",
      visibility: "public",
    });
    const crossChannel = await joinTool.execute({ session_id: session.id }, { ...ctx, channelId: otherChannel.id });
    expect(crossChannel.isError).toBe(true);
  });
});
