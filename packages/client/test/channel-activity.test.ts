import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { keys } from "../src/api/keys";
import { applyUnreadEvent, openConversation, UNREAD_REFRESH_MS, UNREAD_SPREAD_MS } from "../src/api/queries";
import type { AgentStatus, Channel, ChannelActivityDelta } from "../src/api/types";
import { withAgentRows } from "../src/lib/agent-status-rows";
import {
  activityDeltaOf,
  CHANNELS_PATCHED_FOR_MS,
  channelsWithActivity,
  MAX_CHANNEL_UNREAD,
} from "../src/lib/channel-activity";
import { LiveQueryClient } from "../src/lib/live-query-client";
import { applyWorkspaceEvent } from "../src/realtime/machines";

// docs/adr/doug-0238-channel-activity-delta.md

const ORG = "org-1";
const T0 = "2026-12-25T10:00:00.000Z";
const at = (s: number) => new Date(Date.parse(T0) + s * 1000).toISOString();
const last = (id: string, s: number, preview = `said ${id}`) => ({
  id,
  authorType: "person" as const,
  authorId: "u-bea",
  authorName: "Bea",
  preview,
  meta: null,
  mediaKind: null,
  createdAt: at(s),
});
const channel = (id: string, extra: Partial<Channel> = {}) =>
  ({
    id,
    name: id,
    isMember: true,
    unreadCount: 0,
    mentionCount: 0,
    muted: false,
    lastReadAt: at(0),
    lastMessage: last("m0", 0),
    ...extra,
  }) as Channel;
const delta = (id: string, s: number, extra: Partial<ChannelActivityDelta> = {}): ChannelActivityDelta => ({
  id,
  at: at(s),
  unread: true,
  mention: false,
  last: last(id, s),
  ...extra,
});

describe("channelsWithActivity: the list a read would answer", () => {
  const list = [channel("c1"), channel("c2", { unreadCount: 3 })];

  test("a new message: its preview, one more unread, and a mention of me one more mention", () => {
    const next = channelsWithActivity(list, "c1", delta("m1", 10)) as Channel[];
    expect(next[0]).toMatchObject({ unreadCount: 1, mentionCount: 0, lastMessage: last("m1", 10) });
    const named = channelsWithActivity(next, "c1", delta("m2", 11, { mention: true })) as Channel[];
    expect(named[0]).toMatchObject({ unreadCount: 2, mentionCount: 1, lastMessage: last("m2", 11) });
    // The other channels, and the order (by place and name), stay as they were.
    expect(named.map((c) => c.id)).toEqual(["c1", "c2"]);
    expect(named[1]).toBe(list[1] as Channel);
  });

  test("the same message twice counts once; said again with other words, only its preview changes", () => {
    const once = channelsWithActivity(list, "c1", delta("m1", 10)) as Channel[];
    expect(channelsWithActivity(once, "c1", delta("m1", 10))).toBe("same");
    const edited = channelsWithActivity(once, "c1", {
      ...delta("m1", 10),
      last: last("m1", 10, "new words"),
    }) as Channel[];
    expect(edited[0]).toMatchObject({ unreadCount: 1, lastMessage: { preview: "new words" } });
  });

  test("read past it already (another device): its preview, no unread", () => {
    const read = [channel("c1", { lastReadAt: at(20) })];
    expect((channelsWithActivity(read, "c1", delta("m1", 10)) as Channel[])[0]).toMatchObject({ unreadCount: 0 });
  });

  test("at most the server's cap", () => {
    const full = [channel("c1", { unreadCount: MAX_CHANNEL_UNREAD, mentionCount: MAX_CHANNEL_UNREAD })];
    const next = channelsWithActivity(full, "c1", delta("m1", 10, { mention: true })) as Channel[];
    expect(next[0]).toMatchObject({ unreadCount: MAX_CHANNEL_UNREAD, mentionCount: MAX_CHANNEL_UNREAD });
  });

  test("a quiet message changes nothing; one that counts with no preview has the list read", () => {
    expect(channelsWithActivity(list, "c1", delta("m1", 10, { unread: false, last: null }))).toBe("same");
    expect(channelsWithActivity(list, "c1", delta("m1", 10, { last: null }))).toBeNull();
  });

  test("what the list can't tell is read: a channel it lacks, one I'm not in, a list with a newer message", () => {
    expect(channelsWithActivity(list, "c9", delta("m1", 10))).toBeNull();
    expect(channelsWithActivity([channel("c1", { isMember: false })], "c1", delta("m1", 10))).toBeNull();
    expect(channelsWithActivity([channel("c1", { lastMessage: last("m5", 30) })], "c1", delta("m1", 10))).toBeNull();
  });

  test("a payload this app can't read is none", () => {
    expect(activityDeltaOf(undefined)).toBeNull();
    expect(activityDeltaOf({ id: "m1" })).toBeNull();
    expect(activityDeltaOf({ id: "m1", at: "yesterday", unread: true, last: null })).toBeNull();
    expect(activityDeltaOf({ id: "m1", at: at(1), unread: true, last: { id: "m1" } })).toBeNull();
    expect(activityDeltaOf({ id: "m1", at: at(1), unread: false, last: null })).toEqual({
      id: "m1",
      at: at(1),
      unread: false,
      mention: false,
      last: null,
    });
  });
});

describe("applyUnreadEvent with the change in the event", () => {
  let qc: QueryClient;
  let reads = 0;
  let answer: Channel[] = [];
  let off: (() => void) | undefined;
  const ev = (channelId: string, message?: unknown) =>
    ({ type: "channel.activity", channelId, threadId: null, dm: false, message }) as never;
  const held = () => qc.getQueryData<Channel[]>(keys.channels(ORG)) ?? [];
  const pastBurst = () => jest.advanceTimersByTime(UNREAD_REFRESH_MS + UNREAD_SPREAD_MS);
  const flush = async () => {
    for (let i = 0; i < 5; i++) await Promise.resolve();
  };

  beforeEach(() => {
    jest.useFakeTimers();
    reads = 0;
    answer = [channel("c1")];
    qc = new LiveQueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.setQueryData(keys.channels(ORG), [channel("c1")]);
    // The sidebar shows the list: an invalidation reads it.
    off = new QueryObserver(qc, {
      queryKey: keys.channels(ORG),
      queryFn: async () => {
        reads++;
        return answer;
      },
      staleTime: Number.POSITIVE_INFINITY,
    }).subscribe(() => {});
  });
  afterEach(() => {
    off?.();
    jest.runAllTimers();
    jest.useRealTimers();
    qc.clear();
  });

  test("a message's change is written in: no read, however many come (a burst of 100)", async () => {
    for (let i = 1; i <= 100; i++) {
      applyUnreadEvent(qc, ORG, ev("c1", delta(`m${String(i).padStart(3, "0")}`, i)));
      jest.advanceTimersByTime(100);
    }
    pastBurst();
    await flush();
    expect(reads).toBe(0);
    expect(held()[0]).toMatchObject({ unreadCount: MAX_CHANNEL_UNREAD, lastMessage: { id: "m100" } });
  });

  test("an older server's event (no change in it) reads the list, once per burst, as before", async () => {
    for (let i = 0; i < 5; i++) applyUnreadEvent(qc, ORG, ev("c1"));
    pastBurst();
    await flush();
    expect(reads).toBe(1);
  });

  test("a channel the list lacks (joined a moment ago) or a partial change reads the list", async () => {
    applyUnreadEvent(qc, ORG, ev("c-new", delta("m1", 10)));
    applyUnreadEvent(qc, ORG, ev("c1", { id: "m2", unread: true }));
    pastBurst();
    await flush();
    expect(reads).toBe(1);
  });

  test("a read on its way (a slow network) may predate the message: it is read again, nothing is lost", async () => {
    answer = [channel("c1", { unreadCount: 1, lastMessage: last("m1", 10) })];
    void qc.refetchQueries({ queryKey: keys.channels(ORG) });
    expect(qc.getQueryState(keys.channels(ORG))?.fetchStatus).toBe("fetching");
    applyUnreadEvent(qc, ORG, ev("c1", delta("m1", 10)));
    await flush();
    pastBurst();
    await flush();
    expect(reads).toBe(2);
    expect(held()[0]).toMatchObject({ unreadCount: 1 });
  });

  test("the channel open on a screen here reads as before: its own reads decide what is unread", async () => {
    const close = openConversation(qc, ORG, "c1");
    applyUnreadEvent(qc, ORG, ev("c1", delta("m1", 10)));
    pastBurst();
    await flush();
    close();
    expect(reads).toBe(1);
  });

  test("a list written into for long reads again: what no event said (a missed one) is right by then", async () => {
    applyUnreadEvent(qc, ORG, ev("c1", delta("m1", 10)));
    pastBurst();
    await flush();
    expect(reads).toBe(0);
    // A message this app never heard of (an event lost with its socket up): the server has 2 unread.
    answer = [channel("c1", { unreadCount: 2, lastMessage: last("m3", 30) })];
    jest.advanceTimersByTime(CHANNELS_PATCHED_FOR_MS);
    applyUnreadEvent(qc, ORG, ev("c1", delta("m3", 30)));
    pastBurst();
    await flush();
    expect(reads).toBe(1);
    expect(held()[0]).toMatchObject({ unreadCount: 2 });
  });

  test("a reconnect reads the list whole: what was said while the socket was down shows", async () => {
    answer = [channel("c1", { unreadCount: 4, lastMessage: last("m4", 40) })];
    (qc as LiveQueryClient).refreshAll();
    await flush();
    expect(reads).toBe(1);
    expect(held()[0]).toMatchObject({ unreadCount: 4 });
    // And the next message's change is written on top of it.
    applyUnreadEvent(qc, ORG, ev("c1", delta("m5", 50)));
    expect(held()[0]).toMatchObject({ unreadCount: 5, lastMessage: { id: "m5" } });
  });
});

describe("agent.status reads only the agents it names", () => {
  const row = (agentId: string, presence: AgentStatus["presence"]) =>
    ({ agentId, presence, status: null, activeAt: null, working: false }) as AgentStatus;

  test("withAgentRows: rows written in, a gone agent dropped, a new one added, a whole answer replaces", () => {
    const list = [row("a1", "online"), row("a2", "away"), row("a3", "online")];
    expect(withAgentRows(list, new Set(["a2"]), [row("a2", "busy")])).toEqual([
      row("a1", "online"),
      row("a2", "busy"),
      row("a3", "online"),
    ]);
    expect(withAgentRows(list, new Set(["a3", "a4"]), [row("a4", "online")])).toEqual([
      row("a1", "online"),
      row("a2", "away"),
      row("a4", "online"),
    ]);
    const whole = [row("a1", "busy"), row("a2", "busy")];
    expect(withAgentRows(list, new Set(["a1"]), whole)).toEqual(whole);
  });

  test("one burst of events is one read of the agents in it, written into the list on screen", async () => {
    jest.useFakeTimers();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let wholeReads = 0;
    const asked: string[][] = [];
    const api = {
      agents: {
        statuses: async (_org: string, ids?: readonly string[]) => {
          if (!ids) wholeReads++;
          else asked.push([...ids]);
          return (ids ?? ["a1", "a2"]).map((id) => row(id, "busy"));
        },
      },
    } as never;
    qc.setQueryData(keys.agentStatus(ORG), [row("a1", "online"), row("a2", "online")]);
    const off = new QueryObserver(qc, {
      queryKey: keys.agentStatus(ORG),
      queryFn: async () => {
        wholeReads++;
        return [];
      },
      staleTime: Number.POSITIVE_INFINITY,
    }).subscribe(() => {});
    try {
      applyWorkspaceEvent(qc, ORG, { type: "agent.status", agentId: "a1" } as never, api);
      applyWorkspaceEvent(qc, ORG, { type: "agent.status", agentId: "a2" } as never, api);
      applyWorkspaceEvent(qc, ORG, { type: "agent.status", agentId: "a2" } as never, api);
      jest.advanceTimersByTime(1000);
      for (let i = 0; i < 5; i++) await Promise.resolve();
      expect(wholeReads).toBe(0);
      expect(asked).toEqual([["a1"], ["a2"]]);
      expect(qc.getQueryData<AgentStatus[]>(keys.agentStatus(ORG))?.map((s) => s.presence)).toEqual(["busy", "busy"]);
      // Without the client (an app that passes none) the whole list reads, as before.
      applyWorkspaceEvent(qc, ORG, { type: "agent.status", agentId: "a1" } as never);
      jest.advanceTimersByTime(1000);
      for (let i = 0; i < 5; i++) await Promise.resolve();
      expect(wholeReads).toBe(1);
    } finally {
      off();
      jest.runAllTimers();
      jest.useRealTimers();
      qc.clear();
    }
  });
});
