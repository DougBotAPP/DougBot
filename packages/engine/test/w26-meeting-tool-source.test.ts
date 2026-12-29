import { afterEach, describe, expect, test } from "bun:test";
import { createFakeMeetingBridge, createMemoryPubSub, type MeetingBridge, type SpeechEngine } from "@dougbot/adapters";
import { schema } from "@dougbot/db";
import { statementsDuring } from "@dougbot/db/testing";
import {
  autoJoinDueMeetings,
  caches,
  clearCaches,
  createMeetingSessionPoller,
  createMeetingToolSource,
  enableCaches,
  insertMessage,
  MEETING_JOIN_TOOL,
  MEETING_POLLER_WAKE_TOPIC,
  type MeetingDeps,
  meetingBotAvailable,
  type SpeechSettings,
  sweepMeetingActions,
  updateMeetingSettings,
  wakeMeetingPoller,
  withRunReadMemo,
} from "../src";
import { setup as setupWorkspace } from "./fixtures";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  enableCaches(false);
  clearCaches();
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

const cloudEngine: SpeechEngine = {
  id: "openai",
  model: "whisper-1",
  nanoUsdPerHour: 360_000_000,
  minBilledSeconds: 1,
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
    view: async () => ({ provider: null, hint: null, state: "ok", envProviders: [] }),
    save: async () => ({ provider: null, hint: null, state: "off", envProviders: [] }),
    remove: async () => ({ provider: null, hint: null, state: "off", envProviders: [] }),
    openaiKey: async () => null,
  };
}

describe("Wave 26 meeting poller backoff and tool-source hot path", () => {
  test("createMeetingSessionPoller backs off exponentially while idle and wakes immediately on pubsub", async () => {
    const f = await setupWorkspace();
    cleanups.push(() => f.close());
    const pubsub = createMemoryPubSub();
    const deps: MeetingDeps = {
      db: f.db,
      bridge: createFakeMeetingBridge(),
      pubsub,
      keyWrapper: f.keyWrapper,
      keyWrappers: [f.keyWrapper],
      speech: fakeSpeechSettings([silentEngine]),
    };

    const poller = createMeetingSessionPoller(deps, "replica-w26", {
      idleDelayMs: 30,
      maxIdleDelayMs: 240,
      activeDelayMs: 20,
    });

    const idleStmts = await statementsDuring(async () => {
      poller.start(10);
      // Over 380 ms, flat 30 ms polling would run ~12 scans; exponential backoff (10 + 30 + 60 + 120 + 240) runs <= 5.
      await Bun.sleep(380);
    });
    const idleScans = idleStmts.filter((s) => s.includes("meeting_sessions")).length;
    expect(idleScans).toBeGreaterThanOrEqual(2);
    expect(idleScans).toBeLessThanOrEqual(5);

    // While backed off at 240 ms, publishing MEETING_POLLER_WAKE_TOPIC triggers an immediate scan well under 80 ms.
    const wakeStmts = await statementsDuring(async () => {
      wakeMeetingPoller(pubsub);
      await Bun.sleep(55);
    });
    expect(wakeStmts.filter((s) => s.includes("meeting_sessions")).length).toBeGreaterThanOrEqual(1);
    expect(MEETING_POLLER_WAKE_TOPIC).toBe("system:meetings-wake");

    await poller.stopAndDrain(1_000);
  });

  test("meetingBotAvailable caches relay availability per org and invalidates on updateMeetingSettings", async () => {
    const f = await setupWorkspace();
    cleanups.push(() => f.close());
    enableCaches(true);

    let offeredCalls = 0;
    const baseBridge = createFakeMeetingBridge();
    const relayBridge: MeetingBridge = {
      ...baseBridge,
      relay: {
        alone: true,
        offered: async () => {
          offeredCalls++;
          return true;
        },
      },
    };
    const deps: MeetingDeps = {
      db: f.db,
      bridge: relayBridge,
      keyWrapper: f.keyWrapper,
      keyWrappers: [f.keyWrapper],
      speech: fakeSpeechSettings([cloudEngine]),
    };

    const stmts = await statementsDuring(async () => {
      for (let i = 0; i < 10; i++) {
        expect(await meetingBotAvailable(deps, f.org.id)).toBe(true);
      }
    });
    expect(offeredCalls).toBe(1);
    expect(stmts.filter((s) => s.includes("organization_settings")).length).toBe(1);

    // Updating relay=false invalidates the cached availability immediately.
    await updateMeetingSettings(deps, f.owner.id, f.org.id, { relay: false });
    const offeredAfterUpdate = offeredCalls;
    expect(await meetingBotAvailable(deps, f.org.id)).toBe(false);
    expect(offeredCalls).toBe(offeredAfterUpdate);
  });

  test("createMeetingToolSource skips meeting_sessions and messages SQL on cached empty-org turns and prunes uncached UUIDv7", async () => {
    const f = await setupWorkspace();
    cleanups.push(() => f.close());
    enableCaches(true);

    const msg = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "person", userId: f.owner.id },
      body: "Please join https://meet.google.com/abc-defg-hij",
    });
    const [run] = await f.db
      .insert(schema.agentRuns)
      .values({
        orgId: f.org.id,
        channelId: f.general.id,
        threadRootId: msg.id,
        agentId: f.agent.id,
        triggerMessageId: msg.id,
        trigger: "mention",
        hop: 1,
        status: "running",
      })
      .returning();

    const baseBridge = createFakeMeetingBridge();
    const mediaBridge: MeetingBridge = {
      ...baseBridge,
      media: baseBridge.media ?? ({} as NonNullable<MeetingBridge["media"]>),
    };
    const deps: MeetingDeps = {
      db: f.db,
      bridge: mediaBridge,
      keyWrapper: f.keyWrapper,
      keyWrappers: [f.keyWrapper],
      speech: fakeSpeechSettings([cloudEngine]),
    };
    const source = createMeetingToolSource(deps);
    const toolCtx = {
      db: f.db,
      orgId: f.org.id,
      agentId: f.agent.id,
      channelId: f.general.id,
      threadId: null,
      threadRootId: msg.id,
      runId: run?.id ?? "",
      triggerMessageId: msg.id,
      hop: 0,
      background: false,
      now: () => new Date(),
    };

    // Prime org resource negative cache ("meetings" -> false).
    const firstTools = await withRunReadMemo(() => source.tools(toolCtx));
    expect(firstTools.map((t) => t.name)).toContain(MEETING_JOIN_TOOL);

    // Second turn with warm caches: 0 queries to meeting_sessions and 0 queries to messages (served from recentMessages).
    const warmStmts = await statementsDuring(async () => {
      const tools = await withRunReadMemo(() => source.tools(toolCtx));
      expect(tools.map((t) => t.name)).toContain(MEETING_JOIN_TOOL);
    });
    expect(warmStmts.filter((s) => s.includes("meeting_sessions")).length).toBe(0);
    expect(warmStmts.filter((s) => s.includes('from "messages"')).length).toBe(0);

    // Uncached UUIDv7 trigger message lookup uses partition-pruned created_at bounds and still extracts the Meet URL.
    caches.recentMessages.delete(`${f.org.id}:${msg.id}`);
    const uncachedStmts = await statementsDuring(async () => {
      const tools = await withRunReadMemo(() => source.tools(toolCtx));
      expect(tools.map((t) => t.name)).toContain(MEETING_JOIN_TOOL);
    });
    const msgQueries = uncachedStmts.filter((s) => s.includes('from "messages"'));
    expect(msgQueries.length).toBe(1);
    expect(msgQueries[0]).toContain("created_at");
  });

  test("sweepMeetingActions returns count and autoJoinDueMeetings notifies onUpcoming when scheduled call is in window", async () => {
    const f = await setupWorkspace();
    cleanups.push(() => f.close());
    const deps: MeetingDeps = {
      db: f.db,
      bridge: createFakeMeetingBridge(),
      keyWrapper: f.keyWrapper,
      keyWrappers: [f.keyWrapper],
      speech: fakeSpeechSettings([silentEngine]),
    };

    expect(await sweepMeetingActions(deps)).toBe(0);

    const now = new Date();
    await f.db.insert(schema.meetingScheduledEvents).values({
      id: Bun.randomUUIDv7(),
      orgId: f.org.id,
      ownerUserId: f.owner.id,
      provider: "internal",
      externalEventId: "ev-upcoming",
      title: "Upcoming call",
      startAt: new Date(now.getTime() + 15 * 60_000),
      endAt: new Date(now.getTime() + 45 * 60_000),
      urlHash: "hash-upcoming",
      meetingUrlLabel: "meet.google.com/abc-defg-hij",
      autoJoinOverride: "inherit",
      createdAt: now,
      updatedAt: now,
    });

    let upcomingNotified = false;
    const joined = await autoJoinDueMeetings(
      {
        db: f.db,
        keyWrapper: f.keyWrapper,
        keyWrappers: [f.keyWrapper],
        meetings: deps,
        now: () => now,
      },
      {
        onUpcoming: () => {
          upcomingNotified = true;
        },
      },
    );
    expect(joined).toBe(0);
    expect(upcomingNotified).toBe(true);
  });
});
