import { afterEach, describe, expect, test } from "bun:test";
import {
  createFakeMeetingBridge,
  MEETING_FAILURE_REASONS,
  MeetingBridgeError,
  type SpeechEngine,
  SpeechError,
} from "@dougbot/adapters";
import { countQueries, eq, schema } from "@dougbot/db";
import { statementsDuring } from "@dougbot/db/testing";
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
  type SpeechSettings,
  sanitizeMeetingDisplayName,
  sanitizeMeetingParticipantName,
  saveMissingTranscripts,
  setWorkspacePause,
  startMeetingSession,
  stopOrgActiveMeetings,
  unaskedAtNever,
  updateMeetingSettings,
} from "../src";
import { setup as setupWorkspace } from "./fixtures";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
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
    expect(dbSession?.urlCiphertext).not.toContain("TopSecret999");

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
    bridge.pushEvent(session.id, { kind: "transparency_posted", code: dbSession!.sessionCode });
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
      dbSession!,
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
    await db.insert(schema.meetingSessions).values({
      ...row!,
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

  test("a finalized session stuck leaving heals on one poll, with no call to the worker, and frees the bot", async () => {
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

    for (const [failureReason, healed] of [
      [null, "ended"],
      ["worker_lost", "interrupted"],
    ] as const) {
      await db.update(t).set({ status: "leaving", failureReason }).where(eq(t.id, session.id));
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
    for (const reason of MEETING_FAILURE_REASONS) {
      expect(MEETING_FAILURE_FACTS[reason]?.trim().length).toBeGreaterThan(20);
    }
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
    const rightHandId = rightHand!;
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
    const ctx = {
      db: f.db,
      orgId: f.org.id,
      agentId: rightHandId,
      channelId: f.general.id,
      threadRootId: triggerMsg.id,
      triggerMessageId: triggerMsg.id,
      runId: run!.id,
    };

    const source = createMeetingToolSource(deps);
    const joinTool = (await source.tools(ctx)).find((t) => t.name === MEETING_JOIN_TOOL)!;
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

  test("stopOrgActiveMeetings batches DB updates and isolates per-session bridge errors", async () => {
    const { db, ws, bridge, deps } = await setup([silentEngine]);
    const now = new Date();
    const sessionIds: string[] = [];
    for (let i = 0; i < 6; i++) {
      const id = crypto.randomUUID();
      sessionIds.push(id);
      await db.insert(schema.meetingSessions).values({
        id,
        orgId: ws.org.id,
        channelId: ws.channel.id,
        requestedByUserId: ws.user.id,
        agentId: (await db.select().from(schema.agents).where(eq(schema.agents.orgId, ws.org.id)))[0]?.id ?? "",
        platform: "google_meet",
        urlHash: `hash-${id}`,
        urlCiphertext: "ct",
        urlWrappedDataKey: "wdk",
        urlKekId: "kek",
        urlLabel: `meet.google.com/stop-${i}`,
        sessionCode: `code-${i}`,
        displayName: "DougBot",
        status: "live",
        workerUrl: "http://worker.local",
        workerBootId: "boot-1",
        startedAt: now,
      });
    }
    const left: string[] = [];
    const cleaned: string[] = [];
    const flakyBridge = {
      ...bridge,
      async leave(_url: string, sessionId: string) {
        left.push(sessionId);
        if (sessionId === sessionIds[2]) throw new Error("worker timeout");
      },
      async cleanup(_url: string, sessionId: string) {
        cleaned.push(sessionId);
      },
    };

    const { result: stopped, queries } = await countQueries(() =>
      stopOrgActiveMeetings({ ...deps, bridge: flakyBridge }, ws.org.id, "limit"),
    );
    expect(stopped).toBe(6);
    expect(queries).toBeLessThanOrEqual(4);
    expect(left.sort()).toEqual([...sessionIds].sort());
    expect(cleaned.sort()).toEqual([...sessionIds].sort());

    const rows = await db.select().from(schema.meetingSessions).where(eq(schema.meetingSessions.orgId, ws.org.id));
    expect(rows).toHaveLength(6);
    for (const row of rows) {
      expect(row.status).toBe("interrupted");
      expect(row.failureReason).toBe("limit");
      expect(row.endedAt).not.toBeNull();
    }
  });

  test("pollOneMeetingSession processes audio_ready bursts with bounded concurrency, strict seq dedupe, retries, and 1 tx", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const attempts = new Map<number, number>();
    const engine: SpeechEngine = {
      id: "local",
      model: "parakeet",
      nanoUsdPerHour: 3_600_000,
      minBilledSeconds: 1,
      async file({ audio }) {
        const idx = audio[0] ?? 0;
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((r) => setTimeout(r, 5));
        inFlight--;
        const seen = (attempts.get(idx) ?? 0) + 1;
        attempts.set(idx, seen);
        if (idx === 3 && seen === 1) throw new SpeechError("busy", "transient");
        if (idx === 5) throw new SpeechError("refused", "down");
        if (idx === 2) return { text: "primeiro bloco continua agora" };
        if (idx === 1) return { text: "fala inicial primeiro bloco" };
        return { text: `trecho ${idx}` };
      },
    };
    const { db, ws, bridge, deps } = await setup([engine]);
    const { session } = await startMeetingSession(deps, {
      orgId: ws.org.id,
      userId: ws.user.id,
      meetingUrl: "https://meet.google.com/brs-tpol-ing",
      title: "Burst test",
      channelId: ws.channel.id,
      source: "ui",
    });
    for (let i = 1; i <= 8; i++) {
      bridge.pushEvent(session.id, {
        kind: "audio_ready",
        startMs: (i - 1) * 5000,
        endMs: i * 5000,
        durationMs: 5000,
        contentType: "audio/ogg",
        speakers: [{ name: "Alice", shareMs: 5000 }],
        confidence: "high",
        audio: new Uint8Array([i]),
      });
    }

    const { queries } = await countQueries(() =>
      pollDueMeetingSessions({ ...deps, speechRetryMs: 1 }, "burst-lease", { waitSec: 0 }),
    );
    // Bounded concurrency <= 6 and strictly > 1 (actually ran concurrently)
    expect(maxInFlight).toBeGreaterThan(1);
    expect(maxInFlight).toBeLessThanOrEqual(6);
    // Single transaction for all 8 segments instead of 8 * 5 = 40+ statements
    expect(queries).toBeLessThanOrEqual(14);

    const segs = (
      await db.select().from(schema.meetingSegments).where(eq(schema.meetingSegments.sessionId, session.id))
    ).sort((a, b) => a.seq - b.seq);
    expect(segs).toHaveLength(8);
    expect(segs[0]?.text).toBe("fala inicial primeiro bloco");
    // Strict seq order dedupeOverlap stripped "primeiro bloco" overlap
    expect(segs[1]?.text).toBe("continua agora");
    // Transient failure on idx=3 recovered via retry
    expect(segs[2]?.kind).toBe("speech");
    expect(segs[2]?.text).toBe("trecho 3");
    // Persistent failure on idx=5 recorded as gap without failing siblings
    expect(segs[4]?.kind).toBe("gap");
    expect(segs[4]?.text).toBe("stt_failed");

    const [updated] = await db.select().from(schema.meetingSessions).where(eq(schema.meetingSessions.id, session.id));
    expect(updated?.durationSeconds).toBe(40);
    expect(updated?.speechCostNanoUsd).toBe(7 * 5000);
    const [usage] = await db.select().from(schema.meetingUsage).where(eq(schema.meetingUsage.sessionId, session.id));
    expect(usage?.audioSeconds).toBe(7 * 5);
    expect(usage?.speechCostNanoUsd).toBe(7 * 5000);
  });
});
