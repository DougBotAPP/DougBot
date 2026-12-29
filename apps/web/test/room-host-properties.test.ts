import { expect, spyOn, test } from "bun:test";
import type { ApiClient, LiveVoiceRoom } from "@dougbot/client";
import * as legs from "../src/live-voice/leg";
import { RoomCall } from "../src/live-voice/room";

const agents = ["ada", "bia", "cai"].map((id) => ({ id, name: id, handle: id }));
const out = (delta: string) => ({ type: "session.output_transcript.delta", delta });
const input = (delta: string) => ({ type: "session.input_transcript.delta", delta });
class Room extends RoomCall {
  membersInOrder() {
    return this.roomAgents;
  }
  async members(ids: string[], host = "me") {
    await this.applyRoom({
      id: "r",
      hostUserId: host,
      channelId: "c",
      agentIds: ids,
      status: "live",
      people: [],
      lines: [],
      topic: null,
      startedAt: "",
      endedAt: null,
      reportMessageId: null,
    } satisfies LiveVoiceRoom);
  }
  finish() {
    return this.closeVoices();
  }
  heardElsewhere(text: string) {
    this.onEvent({
      type: "live.lines",
      roomId: "r",
      lines: [{ at: new Date().toISOString(), who: { type: "person", id: "someone" }, text }],
    });
  }
}

async function setup(ids: string[], directory = agents) {
  const handlers: legs.LegHandlers[] = [];
  const spoken: string[] = [],
    asked: string[] = [],
    notes: string[] = [];
  const listening = new Set<number>();
  const spy = spyOn(legs, "openVoiceLeg").mockImplementation(async (_track, _start, h) => {
    const i = handlers.push(h) - 1;
    return {
      hear: (on: boolean) => (on ? listening.add(i) : listening.delete(i)),
      note: (s: string) => notes.push(s),
      answer: () => {},
      instruct: () => {},
      close: async () => {
        listening.delete(i);
      },
    } as unknown as legs.VoiceLeg;
  });
  const api = {
    liveVoice: {
      floor: async () => {},
      lines: async (_o: string, _r: string, lines: { text: string }[]) => {
        spoken.push(...lines.map((l) => l.text));
      },
      ask: async (_o: string, _r: string, x: { ask: string }) => {
        asked.push(x.ask);
      },
      next: async () => ({ agentId: null }),
    },
  } as unknown as ApiClient;
  const room = new Room({
    api,
    orgId: "o",
    channelId: "c",
    me: "me",
    agents: directory,
    connection: null,
    language: "en",
  });
  Object.assign(room, {
    ctx: {
      currentTime: 0,
      createGain: () => ({ gain: { value: 0, setTargetAtTime() {} }, connect() {}, disconnect() {} }),
      createMediaStreamDestination: () => ({ stream: { getAudioTracks: () => [{}] } }),
    },
    micSource: { connect() {} },
  });
  const close = async () => {
    spy.mockRestore();
    await room.finish();
  };
  try {
    await room.members(ids);
  } catch (e) {
    await close();
    throw e;
  }
  return { room, handlers, spoken, notes, asked, listening, close };
}

test("only the holder is audible, and changing the holder finishes exactly one interrupted line", async () => {
  for (const size of [2, 3])
    for (const missing of [true, false]) {
      const ids = agents.slice(0, size).map((a) => a.id);
      const { room, handlers, spoken, listening, close } = await setup(ids, missing ? [] : agents);
      try {
        expect(handlers).toHaveLength(size);
        for (const i of [0, 1, size - 1, 0]) {
          room.give(ids[i] ?? null);
          expect([...listening]).toEqual([i]);
          for (const [j, h] of handlers.entries()) h.event?.(out(`${j}`));
        }
        room.give(null);
        expect([...listening]).toEqual([]);
        expect(spoken).toEqual(size === 2 ? ["0…", "11…", "0…"] : ["0…", "1…", "2…", "0…"]);
        expect(room.getState().captions.map((x) => x.text)).toEqual(spoken);
      } finally {
        await close();
      }
    }
});

test("a removed voice cannot fail, speak or delegate for its replacement", async () => {
  const { room, handlers, spoken, asked, close } = await setup(["ada", "bia"]);
  try {
    handlers[0]?.event?.(out("first"));
    await room.members(["bia"]);
    expect(spoken).toEqual(["first…"]);
    expect(room.getState().holder).toBe("bia");
    await room.members(["ada", "bia"]);
    room.give("ada");
    handlers[0]?.closed?.("old");
    handlers[0]?.event?.(out("late"));
    handlers[0]?.delegation?.("stale");
    await Bun.sleep(400);
    expect(asked).toEqual([]);
    expect(room.getState().holder).toBe("ada");
    expect(room.getState().agentVoices.ada).toBe("live");
    expect(room.getState().captions.some((c) => c.text === "late")).toBe(false);
  } finally {
    await close();
  }
});

test("a handover keeps remote lines once, cancels stale work and clears the previous host's live captions", async () => {
  const { room, handlers, asked, close } = await setup(["ada"]);
  try {
    handlers[0]?.event?.(input("unfinished"));
    handlers[0]?.delegation?.("old");
    await room.members(["ada"], "elsewhere");
    room.heardElsewhere("remote");
    await room.members(["ada"]);
    handlers[1]?.event?.(input("current"));
    handlers[1]?.delegation?.("new");
    await Bun.sleep(420);
    expect(asked).toHaveLength(1);
    expect(asked[0]?.split("remote")).toHaveLength(2);
    expect(asked[0]).toContain("current");
    expect(asked[0]).not.toContain("unfinished");
    expect(room.getState().captions.map((c) => c.text)).toEqual(["remote", "current"]);
  } finally {
    await close();
  }
});

test("each directory snapshot is read once and follows room order even with unknown and duplicate ids", async () => {
  let reads = 0;
  const directory = Array.from({ length: 500 }, (_, i) => ({
    get id() {
      reads++;
      return String(i % 250);
    },
    handle: String(i),
    name: String(i),
  }));
  const { room, close } = await setup(["2", "9", "x", "2"], directory);
  try {
    reads = 0;
    for (let i = 0; i < 100; i++)
      expect(room.membersInOrder().map((a) => a.name)).toEqual(["2", "252", "9", "259", "2", "252"]);
    expect(reads).toBeLessThanOrEqual(directory.length);
    const changed = directory.toReversed();
    room.setAgents(changed);
    expect(room.membersInOrder().map((a) => a.name)).toEqual(["252", "2", "259", "9", "252", "2"]);
    await room.members(["9", "2"]);
    expect(room.membersInOrder().map((a) => a.name)).toEqual(["259", "9", "252", "2"]);
    changed.pop();
    room.setAgents(changed);
    await room.members(["0"]);
    expect(room.membersInOrder().map((a) => a.name)).toEqual(["250"]);
  } finally {
    await close();
  }
});

test("a host transfer during agent removal never starts the pending invite on the former host", async () => {
  const { room, handlers, close } = await setup(["ada", "bia"]);
  try {
    const changing = room.members(["bia", "cai"]);
    const transfer = room.members(["bia", "cai"], "other");
    await Promise.all([changing, transfer]);
    expect(room.isHost).toBe(false);
    expect(handlers.length).toBe(2);
    expect(room.getState().agentVoices).toEqual({});
  } finally {
    await close();
  }
});
