import { expect, test } from "bun:test";
import { array, bool, forAll, int, pick, product, record, string, tuple } from "@dougbot/ui/testing/property";
import type { LiveVoiceRoom } from "../src/api/types";
import { type RoomPeer, roomPeer } from "../src/lib/live-peer";
import { initialRoomState, type RoomCallState, type RoomHost, type RoomOptions, VoiceRoom } from "../src/lib/live-room";

const at = "2026-11-30T12:00:00Z";
const room: LiveVoiceRoom = {
  id: "r",
  channelId: "c",
  status: "live",
  hostUserId: "other",
  agentIds: ["a", "b"],
  topic: null,
  people: [],
  lines: [],
  startedAt: at,
  endedAt: null,
  reportMessageId: null,
};

class Connection {
  signalingState = "stable";
  iceConnectionState = "new";
  remoteDescription: string | null = null;
  log: string[] = [];
  async setRemoteDescription({ type }: { type: string }) {
    await Promise.resolve();
    if (type === "broken") throw new Error("Bad SDP");
    this.remoteDescription = type;
    this.log.push(type);
  }
  async addIceCandidate({ candidate }: { candidate?: string }) {
    this.log.push(`ice:${candidate}`);
    if (candidate === "bad") throw new Error("Bad candidate");
  }
  restartIce() {}
  close() {
    this.log.push("close");
  }
}

type Peer = RoomPeer<Connection, { id: string }, { candidate?: string }>;

class Call extends VoiceRoom<{ id: string }, Peer, { type: string }> {
  o = { me: "me" } as RoomOptions;
  mic = null;
  state: RoomCallState = { ...initialRoomState(), phase: "live", room };
  maxCaptions = 40;
  lines: string[] = [];
  log: string[] = [];
  host: RoomHost = {
    give: (id) => this.log.push(`give:${id}`),
    answerArrived: (a) => this.log.push(`answer:${a.delegationId}`),
    heard: (line) => this.lines.push(line.text),
    deliverAnswers() {},
  };
  emit(type: string, fields: Record<string, unknown>) {
    this.onEvent({ type, roomId: room.id, ...fields });
  }
  openPeer(id: string) {
    this.peers.set(id, roomPeer(new Connection(), this.o.me, id));
  }
  peer(id: string) {
    return this.peers.get(id);
  }
  dropPerson() {}
  pruneAgents() {}
  agentVoiceArrived() {}
  async answerOffer(_from: string, peer: Peer) {
    peer.pc.log.push("answered");
  }
  override async rollback(peer: Peer) {
    peer.pc.log.push("rollback");
  }
  async startVoices() {
    this.log.push("start");
  }
  async syncVoices() {
    this.log.push("sync");
  }
  async closeVoices() {
    this.log.push("stop");
  }
  teardown() {
    this.torn = true;
    this.disconnect();
  }
}

test("22bb2e1a38: early ICE stays with its peer and drains in order before answering, even after a failed step", async () => {
  for (const [early, late, collision] of product([0, 1, 2, 8], [0, 1, 3], [false, true])) {
    const call = new Call();
    for (const from of ["a", "z"]) {
      const send = (data: unknown) => call.emit("live.signal", { from, data });
      const ice = (candidate: string) => send({ kind: "ice", candidate: { candidate } });
      const desc = (type: string) => send({ kind: "desc", description: { type } });
      desc("broken");
      const peer = call.peer(from);
      if (!peer) throw new Error("Missing peer");
      peer.makingOffer = collision;
      for (let i = 0; i < early; i++) ice(from + i);
      ice("bad");
      desc("offer");
      for (let i = 0; i < late; i++) ice(from + (early + i));
      desc("answer");
    }
    for (const from of ["a", "z"]) {
      const peer = call.peer(from);
      await peer?.queue;
      const candidates = Array.from({ length: early + late }, (_, i) => `ice:${from}${i}`);
      candidates.splice(early, 0, "ice:bad");
      const ignored = collision && from === "a";
      expect(peer?.pc.log).toEqual(
        ignored
          ? ["answer", ...candidates]
          : [
              ...(collision ? ["rollback"] : []),
              "offer",
              ...candidates.slice(0, early + 1),
              "answered",
              ...candidates.slice(early + 1),
              "answer",
            ],
      );
      expect(peer?.pendingIce).toEqual([]);
    }
  }
});

test("22bb2e1a38: a departing peer's queued signals cannot follow it into a new connection", async () => {
  for (const count of [1, 2, 15]) {
    const call = new Call();
    const send = () => call.emit("live.signal", { from: "z", data: { kind: "desc", description: { type: "offer" } } });
    for (let i = 0; i < count; i++) send();
    const before = call.peer("z");
    call.emit("live.room", { room });
    send();
    const after = call.peer("z");
    await Promise.all([before?.queue, after?.queue]);
    expect(before?.pc.log).toEqual(["close"]);
    expect(after?.pc.log).toEqual(["offer", "answered"]);
  }
});

test("cf825562a5: a long speech split across live.lines keeps its order through partial room announcements", () => {
  forAll(tuple(array(string(), { min: 1 }), int(1, 8), int(1, 9)), ([words, width, cap]) => {
    const call = new Call();
    call.maxCaptions = cap;
    const lines = words.map((text) => ({ text, at, who: { type: "person", id: "other" } }));
    for (let i = 0; i < lines.length; i += width) {
      const chunk = lines.slice(i, i + width);
      call.emit("live.lines", { lines: chunk });
      call.emit("live.room", { room: { ...room, lines: chunk.slice(-1) } });
    }
    expect(call.lines).toEqual(words);
    expect(call.state.captions.map((c) => [c.text, c.n])).toEqual(words.map((w, i) => [w, i + 1]).slice(-cap));
  });
});

test("22bb2e1a38 + 9b03240262: only the host runs voices, receives answers and honors requests to change speakers", () => {
  forAll(array(record({ mine: bool, echo: bool, foreign: bool }), { min: 1 }), (changes) => {
    const call = new Call();
    const log: string[] = [];
    let hosting = false;
    for (const [i, { mine, echo, foreign }] of changes.entries()) {
      const id = foreign ? "elsewhere" : room.id;
      call.emit("live.room", { room: { ...room, id, hostUserId: mine ? "me" : "other" } });
      call.emit("live.floor", { roomId: id, by: echo ? "me" : "other", holder: "a" });
      call.emit("live.answer", { roomId: id, agentId: "a", delegationId: String(i) });
      if (foreign) continue;
      if (mine) {
        log.push(hosting ? "sync" : "start");
        if (!echo) log.push("give:a");
        log.push(`answer:${i}`);
      } else if (hosting) log.push("stop");
      hosting = mine;
    }
    expect(call.log).toEqual(log);
    expect(call.isHost).toBe(hosting);
  });
});

test("ca2f141bc0: repeated screen events affect only members of this room and leave prior snapshots intact", () => {
  forAll(array(tuple(pick(["a", "b", "unknown"]), bool, bool)), (changes) => {
    const call = new Call();
    const shown = new Set<string>();
    for (const [agentId, on, here] of changes) {
      const before = call.state.room;
      const old = [...shown];
      call.emit("live.screen", { agentId, on, roomId: here ? room.id : "elsewhere" });
      if (here && room.agentIds.includes(agentId)) {
        if (on) shown.add(agentId);
        else shown.delete(agentId);
      }
      expect(before?.screenAgentIds ?? []).toEqual(old);
      expect(call.state.room?.screenAgentIds ?? []).toEqual([...shown]);
    }
  });
});
