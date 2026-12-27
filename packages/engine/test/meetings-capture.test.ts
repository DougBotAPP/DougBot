import { afterEach, describe, expect, test } from "bun:test";
import { createFakeMeetingBridge, type SpeechEngine } from "@dougbot/adapters";
import { eq, schema } from "@dougbot/db";
import {
  CAPTURE_LEASE_MS,
  capturedWavMs,
  ensureRightHand,
  followMeetingActions,
  generateMeetingStructuredSummary,
  getMeetingSessionView,
  keepCapturedMeeting,
  leaveMeetingSession,
  type MeetingDeps,
  pollDueMeetingSessions,
  type SpeechSettings,
  sendMeetingActionItemToProject,
  startCapturedMeeting,
  startMeetingSession,
  sweepMeetingActions,
  updateMeetingHubRules,
} from "../src";
import { addMember, setup as setupWorkspace } from "./fixtures";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

/** A WAV as the app makes it: 16-bit mono at 16 kHz. */
function wav(ms: number, rate = 16_000): Uint8Array {
  const bytes = new Uint8Array(44 + Math.round((ms / 1000) * rate) * 2);
  const view = new DataView(bytes.buffer);
  const tag = (at: number, word: string) => bytes.set(new TextEncoder().encode(word), at);
  tag(0, "RIFF");
  view.setUint32(4, bytes.length - 8, true);
  tag(8, "WAVEfmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  tag(36, "data");
  view.setUint32(40, bytes.length - 44, true);
  return bytes;
}

function engineSaying(texts: string[], cost = 0): SpeechEngine & { heard: string[] } {
  const heard: string[] = [];
  return {
    id: "local",
    model: "fake",
    nanoUsdPerHour: cost,
    minBilledSeconds: 0,
    heard,
    async file(input) {
      heard.push(input.contentType);
      return { text: texts[heard.length - 1] ?? "" };
    },
  };
}

async function setup(engine: SpeechEngine | null, bridge: MeetingDeps["bridge"] = null) {
  const f = await setupWorkspace();
  cleanups.push(() => f.close());
  await ensureRightHand(f.db, f.org.id);
  const clock = { now: new Date() };
  const engines = engine ? [engine] : [];
  const deps: MeetingDeps = {
    db: f.db,
    bridge,
    pubsub: f.pubsub,
    keyWrapper: f.keyWrapper,
    keyWrappers: [f.keyWrapper],
    speech: { chain: () => engines, available: () => engines.length > 0 } as unknown as SpeechSettings,
    artifacts: f.artifactDeps,
    now: () => clock.now,
  };
  const pass = (ms: number) => {
    clock.now = new Date(clock.now.getTime() + ms);
  };
  const start = (userId = f.owner.id) =>
    startCapturedMeeting(deps, {
      orgId: f.org.id,
      userId,
      title: "Semanal",
      // Someone else's goes to their own conversation with the Doug.
      channelId: userId === f.owner.id ? f.general.id : undefined,
    });
  return { f, deps, pass, start };
}

describe("a meeting recorded by the person's browser", () => {
  test("from the first piece to the minutes, on a server with no bot", async () => {
    const engine = engineSaying(["fechamos na sexta", "combinado", ""]);
    const { f, deps, pass, start } = await setup(engine);
    const session = await start();
    expect(session).toMatchObject({ platform: "computer", status: "live", title: "Semanal" });
    expect(session.cardMessageId).toBeTruthy();

    pass(10_000);
    const keep = (input: Parameters<typeof keepCapturedMeeting>[4]) =>
      keepCapturedMeeting(deps, f.owner.id, f.org.id, session.id, input);
    const first = await keep({ elapsedMs: 9_000, piece: { seq: 1, from: "me", startMs: 0, audio: wav(4_000) } });
    expect(first.segment).toMatchObject({ speakerName: f.owner.name, text: "fechamos na sexta", endMs: 4_000 });
    const second = await keep({
      elapsedMs: 9_500,
      piece: { seq: 2, from: "meeting", startMs: 4_000, audio: wav(2_000) },
    });
    expect(second.segment).toMatchObject({ speakerName: "Participantes", text: "combinado" });
    // The same piece again, after an answer that was lost on the way: kept once, not transcribed again.
    const again = await keep({
      elapsedMs: 9_600,
      piece: { seq: 2, from: "meeting", startMs: 4_000, audio: wav(2_000) },
    });
    expect(again.segment?.id).toBe(second.segment?.id as string);
    expect(engine.heard).toEqual(["audio/wav", "audio/wav"]);
    // Nothing said in it: no line.
    expect(
      (await keep({ elapsedMs: 10_000, piece: { seq: 3, from: "me", startMs: 6_000, audio: wav(1_000) } })).segment,
    ).toBeNull();

    // While it sends, the pull loop leaves it alone.
    expect(await pollDueMeetingSessions(deps, "replica", { waitSec: 0 })).toBe(0);

    await leaveMeetingSession(deps, f.owner.id, f.org.id, session.id);
    expect(await pollDueMeetingSessions(deps, "replica", { waitSec: 0 })).toBe(1);
    const done = await getMeetingSessionView(deps, f.owner.id, f.org.id, session.id);
    expect(done).toMatchObject({ status: "ended", durationSeconds: 10 });
    expect(done.transcriptArtifactId).toBeTruthy();
    expect(done.recentSegments?.map((s) => s.text)).toEqual(["fechamos na sexta", "combinado"]);
    await expect(keep({ elapsedMs: 11_000 })).rejects.toMatchObject({ code: "meeting.capture_over" });
  });

  test("opt-in tracks a recorded action once, keeps its words protected and reminds the assignee once", async () => {
    const { f, deps, pass, start } = await setup(engineSaying(["Vou enviar o orçamento confidencial."]));
    await updateMeetingHubRules(deps, f.owner.id, f.org.id, { followUpDays: 1 });
    const session = await start();
    pass(5000);
    await keepCapturedMeeting(deps, f.owner.id, f.org.id, session.id, {
      elapsedMs: 5000,
      piece: { seq: 1, from: "me", startMs: 0, audio: wav(4000) },
    });
    await leaveMeetingSession(deps, f.owner.id, f.org.id, session.id);
    await pollDueMeetingSessions(deps, "replica", { waitSec: 0 });
    const done = await getMeetingSessionView(deps, f.owner.id, f.org.id, session.id);
    const item = done.summaryJson?.actionItems[0];
    if (!item) throw new Error("Missing action item");
    expect(item.issueNumber).toBe(1);
    expect(await followMeetingActions(deps, f.org.id, session.id, true)).toBeNull();
    expect((await sendMeetingActionItemToProject(deps, f.owner.id, f.org.id, session.id, item.id)).created).toBe(false);
    await generateMeetingStructuredSummary(deps, f.owner.id, f.org.id, session.id);
    const tasks = await f.db.select().from(schema.issues);
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({
      id: item.issueId,
      channelId: f.general.id,
      source: { type: "meeting", sessionId: session.id },
    });
    expect(JSON.stringify(tasks)).not.toContain("confidencial");
    expect(await f.db.select().from(schema.issueAssignees)).toMatchObject([
      { assigneeId: f.owner.id, assigneeType: "person" },
    ]);
    const reminders = () =>
      f.db.select().from(schema.notifications).where(eq(schema.notifications.kind, "task_reminder"));
    await sweepMeetingActions(deps);
    expect(await reminders()).toHaveLength(0);
    pass(86_400_000);
    await Promise.all([sweepMeetingActions(deps), sweepMeetingActions(deps)]);
    expect(await reminders()).toMatchObject([{ userId: f.owner.id, source: { issueId: item.issueId } }]);
  });

  test("a tab that is gone ends the recording with what was said", async () => {
    const { f, deps, pass, start } = await setup(engineSaying(["até aqui"]));
    const session = await start();
    pass(5_000);
    await keepCapturedMeeting(deps, f.owner.id, f.org.id, session.id, {
      elapsedMs: 5_000,
      piece: { seq: 1, from: "me", startMs: 0, audio: wav(4_000) },
    });
    pass(CAPTURE_LEASE_MS - 1_000);
    expect(await pollDueMeetingSessions(deps, "replica", { waitSec: 0 })).toBe(0);
    pass(2_000);
    expect(await pollDueMeetingSessions(deps, "replica", { waitSec: 0 })).toBe(1);
    const done = await getMeetingSessionView(deps, f.owner.id, f.org.id, session.id);
    expect(done).toMatchObject({ status: "interrupted", failureReason: null });
    expect(done.transcriptArtifactId).toBeTruthy();
  });

  test("a new recording takes the place of the person's earlier one, never of someone else's", async () => {
    const { f, deps, start } = await setup(engineSaying([]));
    const other = await addMember(f.db, f.org.id, "member");
    const first = await start();
    const theirs = await start(other.id);
    const second = await start();
    const statusOf = async (id: string) =>
      (await f.db.select().from(schema.meetingSessions).where(eq(schema.meetingSessions.id, id)))[0]?.status;
    expect(await statusOf(first.id)).toBe("leaving");
    expect(await statusOf(second.id)).toBe("live");
    expect(await statusOf(theirs.id)).toBe("live");
    await expect(keepCapturedMeeting(deps, f.owner.id, f.org.id, first.id, { elapsedMs: 1_000 })).rejects.toMatchObject(
      { code: "meeting.capture_over" },
    );
  });

  test("neither counts in the bot's one call at a time", async () => {
    const { f, deps, start } = await setup(engineSaying([]), createFakeMeetingBridge());
    await start();
    const { session } = await startMeetingSession(deps, {
      orgId: f.org.id,
      userId: f.owner.id,
      meetingUrl: "https://meet.google.com/abc-defg-hij",
      channelId: f.general.id,
      source: "ui",
    });
    expect(session.status).toBe("joining");
    expect((await start()).status).toBe("live");
  });

  test("stops at the longest a meeting may be", async () => {
    const { f, deps, pass, start } = await setup(engineSaying([]));
    deps.maxDurationMin = 1;
    const session = await start();
    pass(61_000);
    await expect(
      keepCapturedMeeting(deps, f.owner.id, f.org.id, session.id, { elapsedMs: 61_000 }),
    ).rejects.toMatchObject({ code: "meeting.capture_over" });
    await pollDueMeetingSessions(deps, "replica", { waitSec: 0 });
    expect(await getMeetingSessionView(deps, f.owner.id, f.org.id, session.id)).toMatchObject({
      status: "interrupted",
      failureReason: "limit",
    });
  });

  test("needs something that transcribes, and only its person sends to it", async () => {
    const none = await setup(null);
    await expect(none.start()).rejects.toMatchObject({ code: "meeting.no_speech" });
    const { f, deps, start } = await setup(engineSaying([]));
    const session = await start();
    await expect(keepCapturedMeeting(deps, "someone-else", f.org.id, session.id, { elapsedMs: 0 })).rejects.toThrow();
    await expect(
      keepCapturedMeeting(deps, f.owner.id, f.org.id, session.id, {
        elapsedMs: 0,
        piece: { seq: 1, from: "me", startMs: 0, audio: new Uint8Array([1, 2, 3]) },
      }),
    ).rejects.toMatchObject({ code: "meeting.audio_invalid" });
  });

  test("takes only the WAV the app makes", () => {
    expect(capturedWavMs(wav(1_500))).toBe(1_500);
    expect(capturedWavMs(wav(1_500, 48_000))).toBeNull();
    expect(capturedWavMs(wav(31_000))).toBeNull();
    expect(capturedWavMs(new Uint8Array(100))).toBeNull();
  });
});
