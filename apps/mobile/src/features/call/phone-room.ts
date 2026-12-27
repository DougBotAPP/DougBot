import type { LiveRoomLine, LiveVoiceRoom } from "@dougbot/client";
import { LiveHost, type Who, whoOf } from "@dougbot/client/lib/live-host";
import { ROOM_ICE, type RoomPeer, roomPeer } from "@dougbot/client/lib/live-peer";
import {
  initialRoomState,
  type RoomCallState,
  type Caption as RoomCaption,
  type RoomOptions,
  VoiceRoom,
} from "@dougbot/client/lib/live-room";
import { type MediaStream, type MediaStreamTrack, mediaDevices, RTCPeerConnection } from "react-native-webrtc";
import { callActive } from "./active";
import { PhoneLeg } from "./leg";
import { levelsFromStats, TALKING_LEVEL } from "./logic";
import type { CallAppStateLike } from "./phone-agent-call";
import { type CallRoute, setCallRoute, startCallAudio, stopCallAudio } from "./route";

function defaultAppState(): CallAppStateLike | null {
  try {
    const rn = require("react-native") as { AppState?: CallAppStateLike };
    return rn?.AppState ?? null;
  } catch {
    return null;
  }
}

/**
 * A voice room on the phone (docs/adr/doug-0006-live-voice.md, the phone app): the same rooms as the web. People reach
 * each other directly (a WebRTC connection between each pair, signalled through the server, perfect negotiation). The
 * agents' voices come from whoever hosts: someone on the web or the desktop app when one is in (the server prefers
 * them, since a phone can't pass the agents' audio on), as tracks of their own. With nobody else on a computer, this
 * phone runs the agents itself: one GPT-Live session per agent with the microphone, the one with the word hearing and
 * heard (the others muted), turns by the shared rules (`LiveHost`).
 */

export interface Caption extends RoomCaption {
  n: number;
}

export interface PhoneRoomState extends RoomCallState {
  route: CallRoute;
  captions: Caption[];
  /** How loud each one is now, 0 to 1. */
  levels: Partial<Record<Who, number>>;
  startedAt: number;
}

const LEVELS_MS = 300;

type Description = { type: string; sdp: string };
type Peer = RoomPeer<RTCPeerConnection, MediaStream, Record<string, unknown>>;

export class PhoneRoom extends VoiceRoom<MediaStream, Peer, Description, PhoneRoomState> {
  protected state: PhoneRoomState = { ...initialRoomState(), route: "earpiece", levels: {}, startedAt: Date.now() };
  protected readonly maxCaptions = 40;
  protected mic: MediaStream | null = null;
  /** Remote audio tracks by id: whose voice each one is. */
  private tracks = new Map<string, Who>();
  private legs = new Map<string, PhoneLeg>();
  protected host: LiveHost | null = null;
  private readingLevels = false;
  private foreground = true;
  private stopAppWatch: (() => void) | null = null;

  constructor(
    protected readonly o: RoomOptions & {
      personName: (userId: string) => string | undefined;
      appState?: CallAppStateLike | null;
    },
  ) {
    super();
  }

  // ── Start, join, leave ──
  async start(agentIds: string[], options: { topic?: string | null; invite?: string[] } = {}) {
    try {
      const mic = (await mediaDevices.getUserMedia({ audio: true, video: false })) as MediaStream;
      // Torn down while the microphone was opening: release the hardware mic stream and avoid taking call audio.
      if (this.torn) {
        for (const t of mic.getTracks()) t.stop();
        mic.release?.();
        return;
      }
      this.mic = mic;
      callActive.set(true);
      startCallAudio(this.state.route);
      const room = await this.join(agentIds, { topic: options.topic ?? null, phone: true });
      if (this.torn) return;
      this.joined(room, options.invite, { startedAt: Date.parse(room.startedAt) || Date.now() });
      const appState = this.o.appState !== undefined ? this.o.appState : defaultAppState();
      this.foreground = !appState?.currentState || appState.currentState === "active";
      const sub = appState?.addEventListener?.("change", (next) => {
        this.foreground = next === "active";
      });
      this.stopAppWatch = sub ? () => sub.remove() : null;
      this.timers.push(setInterval(() => void this.readLevels(), LEVELS_MS));
      await this.applyRoom(room);
    } catch (error) {
      this.set({ phase: "failed", error });
      this.teardown();
    }
  }

  /** "Modo telefone" (the earpiece) or "viva voz" (the loudspeaker). */
  setRoute(route: CallRoute) {
    setCallRoute(route);
    this.set({ route });
  }

  protected pruneAgents(wantedAgents: Set<string>) {
    for (const [streamId, agentId] of [...this.agentStreams])
      if (!wantedAgents.has(agentId)) this.agentStreams.delete(streamId);
    for (const [trackId, who] of [...this.tracks])
      if (who.startsWith("agent:") && !wantedAgents.has(who.slice(6))) this.tracks.delete(trackId);
  }

  // ── People: one connection per pair (perfect negotiation) ──
  protected openPeer(userId: string) {
    const pc = new RTCPeerConnection({ iceServers: ROOM_ICE });
    const peer: Peer = roomPeer(pc, this.o.me, userId);
    this.peers.set(userId, peer);
    pc.addEventListener("iceconnectionstatechange", () => this.iceChanged(userId, peer));
    pc.addEventListener("negotiationneeded", async () => {
      try {
        peer.makingOffer = true;
        const offer = await pc.createOffer({});
        await pc.setLocalDescription(offer);
        const desc = pc.localDescription;
        if (desc) this.signal(userId, { kind: "desc", description: { type: String(desc.type), sdp: desc.sdp } });
      } catch {
      } finally {
        peer.makingOffer = false;
      }
    });
    pc.addEventListener("icecandidate", (e) => {
      const c = e.candidate;
      if (c)
        this.signal(userId, {
          kind: "ice",
          candidate: { candidate: c.candidate, sdpMid: c.sdpMid, sdpMLineIndex: c.sdpMLineIndex },
        });
    });
    pc.addEventListener("track", (e) => {
      const stream = e.streams[0];
      const track = e.track;
      if (track?.kind !== "audio") return;
      if (!stream) {
        this.tracks.set(track.id, `person:${userId}`);
        return;
      }
      this.trackArrived(
        userId,
        peer,
        stream,
        () => this.tracks.set(track.id, `person:${userId}`),
        (id) => this.tracks.set(track.id, `agent:${id}`),
      );
    });
    if (this.mic) for (const track of this.mic.getAudioTracks()) pc.addTrack(track, this.mic);
  }

  protected agentVoiceArrived(agentId: string, stream: MediaStream) {
    for (const t of stream.getAudioTracks()) this.tracks.set(t.id, `agent:${agentId}`);
  }

  protected dropPerson(userId: string) {
    for (const [id, who] of this.tracks) if (who === `person:${userId}`) this.tracks.delete(id);
  }

  protected override remoteDescription(data: Description) {
    return data.sdp ? { type: data.type, sdp: data.sdp } : null;
  }

  protected override rollback({ pc }: Peer) {
    return pc.setLocalDescription({ type: "rollback", sdp: "" }).catch(() => {});
  }

  protected async answerOffer(from: string, { pc }: Peer) {
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    const desc = pc.localDescription;
    if (desc) this.signal(from, { kind: "desc", description: { type: String(desc.type), sdp: desc.sdp } });
  }

  // ── Agents' voices, when this phone hosts ──
  private ensureHost(room: LiveVoiceRoom) {
    if (this.host) return this.host;
    this.host = new LiveHost({
      api: this.o.api.liveVoice,
      orgId: this.o.orgId,
      roomId: room.id,
      agents: () => this.roomAgents,
      people: () => this.state.room?.people.length ?? 1,
      leg: (id) => this.legs.get(id) ?? null,
      live: (id) => this.state.agentVoices[id] === "live",
      gate: (holder) => {
        for (const [id, leg] of this.legs) if (leg.voiceTrack) leg.voiceTrack.enabled = id === holder;
      },
      peopleTalking: () => (this.state.levels[`person:${this.o.me}`] ?? 0) > TALKING_LEVEL,
      // The agents here hear this phone's microphone only.
      loudestPerson: () => this.o.me,
      nameOf: (who) => this.nameOf(who),
      onHolder: (holder) => this.set({ holder }),
      onLine: (line) => this.caption(whoOf(line), line.text, false),
      onLiveCaption: (who, text) => this.caption(who, text || null, true),
    });
    this.host.start(this.lines());
    return this.host;
  }

  protected async startVoices() {
    const room = this.state.room;
    const track = this.mic?.getAudioTracks()[0];
    if (!room || !track) return;
    const ids = room.agentIds;
    if (!ids.length) return;
    this.ensureHost(room);
    this.set({ agentVoices: Object.fromEntries(ids.map((id) => [id, "connecting" as const])) });
    await Promise.all(ids.map((agentId) => this.openVoice(agentId, track)));
  }

  /** Keeps hosted agent voices in sync when agents are invited or removed during an ongoing call. */
  protected async syncVoices() {
    const room = this.state.room;
    const track = this.mic?.getAudioTracks()[0];
    if (!room || !track) return;
    const wanted = new Set(room.agentIds);
    const known = new Set([...this.legs.keys(), ...Object.keys(this.state.agentVoices)]);
    for (const agentId of known) {
      if (!wanted.has(agentId)) await this.closeVoice(agentId);
    }
    if (!room.agentIds.length) {
      this.host?.stop();
      this.host = null;
      return;
    }
    const added = room.agentIds.filter((id) => !this.legs.has(id) && this.state.agentVoices[id] !== "connecting");
    if (!added.length) return;
    const hadHost = Boolean(this.host);
    const host = this.ensureHost(room);
    if (hadHost) for (const id of added) host.addAgent(id);
    this.set({
      agentVoices: {
        ...this.state.agentVoices,
        ...Object.fromEntries(added.map((id) => [id, "connecting" as const])),
      },
    });
    await Promise.all(added.map((agentId) => this.openVoice(agentId, track)));
  }

  private async closeVoice(agentId: string) {
    this.host?.removeAgent(agentId);
    const leg = this.legs.get(agentId);
    this.legs.delete(agentId);
    const { [agentId]: _, ...rest } = this.state.agentVoices;
    this.set({ agentVoices: rest });
    for (const [id, who] of [...this.tracks]) if (who === `agent:${agentId}`) this.tracks.delete(id);
    if (leg) await leg.close((id) => this.o.api.liveVoice.endSession(this.o.orgId, id));
  }

  private lines(): LiveRoomLine[] {
    return this.state.room?.lines ?? [];
  }

  private async openVoice(agentId: string, track: MediaStreamTrack) {
    const room = this.state.room;
    if (!room) return;
    try {
      const leg = await PhoneLeg.open(
        track,
        (sdp) =>
          this.o.api.liveVoice.startSession(this.o.orgId, {
            kind: "call",
            sdp,
            roomId: room.id,
            agentId,
            language: this.o.language,
          }),
        {
          event: (e) => this.host?.voiceEvent(agentId, e),
          voice: (t) => {
            t.enabled = this.host?.holder === agentId;
            this.tracks.set(t.id, `agent:${agentId}`);
          },
          closed: () => this.setVoice(agentId, "failed"),
          delegation: (id) => this.host?.delegated(agentId, id),
        },
      );
      if (this.torn || !this.hosting || !this.state.room?.agentIds.includes(agentId)) {
        void leg.close((id) => this.o.api.liveVoice.endSession(this.o.orgId, id));
        return;
      }
      this.legs.set(agentId, leg);
      this.setVoice(agentId, "live");
      this.host?.voiceOpened(agentId);
    } catch {
      this.setVoice(agentId, "failed");
    }
  }

  private setVoice(agentId: string, s: "connecting" | "live" | "failed") {
    if (this.state.agentVoices[agentId] === s) return;
    this.set({ agentVoices: { ...this.state.agentVoices, [agentId]: s } });
    if (s === "failed") this.host?.voiceFailed(agentId);
  }

  protected async closeVoices() {
    this.host?.stop();
    this.host = null;
    const legs = [...this.legs.values()];
    this.legs.clear();
    this.set({ agentVoices: {} });
    await Promise.all(legs.map((leg) => leg.close((id) => this.o.api.liveVoice.endSession(this.o.orgId, id))));
  }

  nameOf(who: Who) {
    const [type, id] = who.split(":") as ["person" | "agent", string];
    if (type === "agent") return this.o.agents.find((a) => a.id === id)?.name ?? "A colleague";
    return this.o.personName(id) ?? "Someone";
  }

  // ── Sound levels ──
  private async readLevels() {
    if (this.torn || this.readingLevels || (!this.foreground && !this.hosting)) return;
    this.readingLevels = true;
    try {
      const reports: Record<string, unknown>[] = [];
      const pcs = [...[...this.peers.values()].map((p) => p.pc), ...[...this.legs.values()].map((l) => l.pc)];
      await Promise.all(
        pcs.map(async (pc) => {
          try {
            const stats = (await pc.getStats()) as Map<string, Record<string, unknown>>;
            for (const r of stats.values()) reports.push(r);
          } catch {}
        }),
      );
      if (this.torn) return;
      const levels = levelsFromStats(reports, (id) => this.tracks.get(id) ?? null, `person:${this.o.me}`);
      if (!this.state.micOn) levels.set(`person:${this.o.me}`, 0);
      const next: Partial<Record<Who, number>> = {};
      let changed = false;
      for (const [who, level] of levels) {
        const was = this.state.levels[who] ?? 0;
        // Up at once, down slowly: the glow doesn't flicker between words.
        const v = level > was ? level : was * 0.6;
        next[who] = v;
        if (Math.abs(v - was) > 0.04) changed = true;
      }
      for (const who of Object.keys(this.state.levels) as Who[])
        if (!(who in next) && (this.state.levels[who] ?? 0) > 0.04) changed = true;
      if (changed) this.set({ levels: next });
    } finally {
      this.readingLevels = false;
    }
  }

  protected teardown() {
    if (this.torn) return;
    this.torn = true;
    this.stopAppWatch?.();
    this.stopAppWatch = null;
    this.disconnect();
    for (const t of this.mic?.getTracks() ?? []) t.stop();
    this.mic?.release?.();
    stopCallAudio();
    callActive.set(false);
  }
}
