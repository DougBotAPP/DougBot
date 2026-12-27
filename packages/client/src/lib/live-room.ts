import type { ApiClient } from "../api/client";
import type { LiveCallStageWork, LiveRoomLine, LiveVoiceRoom } from "../api/types";
import type { RealtimeConnection } from "../realtime/connection";
import type { FloorAgent } from "./live-floor";
import { type LiveHost, type Who, whoOf } from "./live-host";
import {
  ICE_RESTART_MS,
  iceRecovery,
  needsIceRestart,
  offerDecision,
  ROOM_PING_MS,
  type RoomPeer,
  type RoomSignal,
  TRACK_MAP_WAIT_MS,
} from "./live-peer";

export interface RoomOptions {
  api: ApiClient;
  orgId: string;
  channelId: string;
  me: string;
  agents: FloorAgent[];
  connection: RealtimeConnection | null;
  language: string;
}

export interface Caption {
  who: Who;
  text: string;
  at: number;
  live?: boolean;
  n?: number;
}

export interface RoomCallState {
  phase: "joining" | "live" | "ended" | "failed";
  error: unknown;
  room: LiveVoiceRoom | null;
  micOn: boolean;
  holder: string | null;
  agentVoices: Record<string, "connecting" | "live" | "failed">;
  working: Record<string, boolean>;
  captions: Caption[];
}

export function initialRoomState() {
  return {
    phase: "joining",
    error: null,
    room: null,
    micOn: true,
    holder: null,
    agentVoices: {},
    working: {},
    captions: [],
  } satisfies RoomCallState;
}

interface Candidate {
  candidate?: string;
  sdpMid?: string | null;
  sdpMLineIndex?: number | null;
}

interface Connection<Description> {
  readonly signalingState: string;
  setRemoteDescription(description: Description): Promise<void>;
  readonly iceConnectionState: string;
  readonly remoteDescription: unknown;
  restartIce(): void;
  addIceCandidate(candidate: Candidate): Promise<void>;
  close(): void;
}

export type RoomHost = Pick<LiveHost, "give" | "heard" | "answerArrived" | "deliverAnswers"> & {
  readonly hasPendingAnswers?: boolean;
};

/** Room membership, events and signaling (ADR doug-0006). The apps own their media and SDP negotiation. */
export abstract class VoiceRoom<
  Stream extends { id: string },
  Peer extends RoomPeer<Connection<Description>, Stream, Candidate>,
  Description extends { type: string },
  State extends RoomCallState = RoomCallState,
> {
  protected abstract readonly o: RoomOptions;
  protected abstract state: State;
  protected abstract readonly mic: { getAudioTracks(): { enabled: boolean }[] } | null;
  protected abstract readonly host: RoomHost | null;
  protected abstract readonly maxCaptions: number;
  protected abstract startVoices(): Promise<void>;
  protected abstract syncVoices(): Promise<void>;
  protected abstract closeVoices(): Promise<void>;
  protected abstract teardown(): void;
  protected abstract openPeer(userId: string): void;
  protected abstract dropPerson(userId: string): void;
  protected abstract pruneAgents(wanted: Set<string>): void;
  protected abstract agentVoiceArrived(agentId: string, stream: Stream): void;
  protected abstract answerOffer(from: string, peer: Peer): Promise<void>;

  /** Browsers accept the wire description and roll back colliding offers automatically. */
  protected remoteDescription(data: Description): Description | null {
    return data;
  }
  protected rollback?(peer: Peer): Promise<void>;

  protected peers = new Map<string, Peer>();
  protected agentStreams = new Map<string, string>();
  protected hosting = false;
  protected torn = false;
  protected timers: ReturnType<typeof setInterval>[] = [];
  private answerTimer: ReturnType<typeof setInterval> | null = null;
  private off?: () => void;
  private offReconnect?: () => void;
  private listeners = new Set<() => void>();
  private said = 0;

  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  };
  getState = () => this.state;
  protected set(patch: Partial<RoomCallState> | Partial<State>) {
    this.state = { ...this.state, ...patch };
    for (const fn of this.listeners) fn();
  }

  get channelId() {
    return this.o.channelId;
  }
  get isHost() {
    return this.state.room?.hostUserId === this.o.me;
  }
  protected get roomAgents(): FloorAgent[] {
    const ids = this.state.room?.agentIds ?? [];
    return ids.flatMap((id) => this.o.agents.filter((a) => a.id === id));
  }
  setAgents(agents: FloorAgent[]) {
    this.o.agents = agents;
  }

  protected join(agentIds: string[], options: { topic?: string | null; phone?: boolean }) {
    const { api, orgId, channelId, connection, language } = this.o;
    this.off = connection?.onUserEvent((e) => this.onEvent(e as { type: string; [key: string]: unknown }));
    this.offReconnect = connection?.onReconnect(() => {
      void this.ping();
      for (const [id, peer] of this.peers) if (needsIceRestart(peer.pc.iceConnectionState)) this.restart(id, peer);
    });
    return api.liveVoice.joinRoom(orgId, channelId, agentIds, { ...options, language });
  }

  protected joined(room: LiveVoiceRoom, invite?: string[], extra?: Partial<State>) {
    const { api, orgId, language } = this.o;
    if (invite?.length) void api.liveVoice.invite(orgId, room.id, invite, language).catch(() => {});
    this.set({
      ...extra,
      phase: "live",
      room,
      captions: room.lines.map((l) => ({ who: whoOf(l), text: l.text, at: Date.parse(l.at), n: ++this.said })),
    });
    this.timers.push(setInterval(() => void this.ping(), ROOM_PING_MS));
    this.syncAnswerTimer();
  }

  private clearAnswerTimer() {
    if (this.answerTimer !== null) {
      clearInterval(this.answerTimer);
      this.answerTimer = null;
    }
  }

  private syncAnswerTimer() {
    const needed = !this.torn && this.isHost && this.host?.hasPendingAnswers === true;
    if (needed && this.answerTimer === null) {
      this.answerTimer = setInterval(() => {
        if (this.torn || !this.isHost || !this.host) {
          this.clearAnswerTimer();
          return;
        }
        this.host.deliverAnswers();
        if (!this.host.hasPendingAnswers) this.clearAnswerTimer();
      }, 700);
    } else if (!needed && this.answerTimer !== null) {
      this.clearAnswerTimer();
    }
  }

  protected disconnect() {
    for (const t of this.timers) clearInterval(t);
    this.clearAnswerTimer();
    this.off?.();
    this.offReconnect?.();
    void this.closeVoices();
    for (const userId of [...this.peers.keys()]) this.closePeer(userId);
  }

  async invite(userIds: string[]) {
    const room = this.state.room;
    if (!room || !userIds.length) return { invited: [], refused: [] };
    return this.o.api.liveVoice.invite(this.o.orgId, room.id, userIds, this.o.language);
  }

  /** Invites agents into the ongoing call: the elected host opens their live voices. */
  async addAgents(agentIds: string[]) {
    const room = this.state.room;
    if (!room || !agentIds.length) return room;
    const next = await this.o.api.liveVoice.addAgents(this.o.orgId, room.id, agentIds);
    await this.applyRoom(next);
    return next;
  }

  /** Removes an agent from the ongoing call: the host closes its voice and everyone drops its tile. */
  async removeAgent(agentId: string) {
    const room = this.state.room;
    if (!room) return null;
    const next = await this.o.api.liveVoice.removeAgent(this.o.orgId, room.id, agentId);
    await this.applyRoom(next);
    return next;
  }

  /** Turns an agent's shared computer screen on or off for everyone in the room. */
  async setAgentScreen(agentId: string, on: boolean) {
    const room = this.state.room;
    if (!room) return null;
    const next = await this.o.api.liveVoice.setRoomScreen(this.o.orgId, room.id, agentId, on);
    await this.applyRoom(next);
    return next;
  }

  /** Clears the live file currently staged on the call. */
  async clearStage() {
    const room = this.state.room;
    if (!room) return null;
    const next = await this.o.api.liveVoice.clearRoomStage(this.o.orgId, room.id);
    await this.applyRoom(next);
    return next;
  }

  /** Leaves; the others go on (the host's place passes to the next person). */
  async leave() {
    const room = this.state.room;
    this.teardown();
    this.set({ phase: "ended" });
    if (room) await this.o.api.liveVoice.leave(this.o.orgId, room.id).catch(() => {});
  }

  /** Ends the call for everyone: its notes go to the conversation, for the report. */
  async endForAll() {
    const room = this.state.room;
    if (!room) return this.leave();
    await this.closeVoices();
    const ended = await this.o.api.liveVoice.end(this.o.orgId, room.id).catch(() => null);
    this.teardown();
    this.set({ phase: "ended", room: ended?.room ?? { ...room, status: "ended" } });
  }

  toggleMic() {
    const on = !this.state.micOn;
    for (const t of this.mic?.getAudioTracks() ?? []) t.enabled = on;
    this.set({ micOn: on });
  }

  give(holder: string | null) {
    const room = this.state.room;
    if (!room) return;
    if (this.isHost && this.host) this.host.give(holder);
    else void this.o.api.liveVoice.floor(this.o.orgId, room.id, holder, "manual").catch(() => {});
  }

  private async ping() {
    const room = this.state.room;
    if (!room || this.torn) return;
    try {
      await this.applyRoom(await this.o.api.liveVoice.ping(this.o.orgId, room.id));
    } catch {
      // The call ended, or this person was dropped for silence: what the server says next decides.
      const now = await this.o.api.liveVoice.channelRoom(this.o.orgId, this.o.channelId).catch(() => null);
      if (now && (!now.room || now.room.id !== room.id)) {
        this.teardown();
        this.set({ phase: "ended", room: { ...room, status: "ended" } });
      }
    }
  }

  protected onEvent(e: { type: string; [key: string]: unknown }) {
    const room = this.state.room;
    if (!room || this.torn) return;
    if (e.type === "live.room") {
      const next = e.room as LiveVoiceRoom;
      if (next.id === room.id) void this.applyRoom(next);
      return;
    }
    if (e.roomId !== room.id) return;
    if (e.type === "live.signal") this.onSignal(String(e.from), e.data as RoomSignal<Description, Candidate>);
    if (e.type === "live.lines") this.heardMany(e.lines as LiveRoomLine[]);
    if (e.type === "live.working") this.set({ working: { ...this.state.working, [String(e.agentId)]: Boolean(e.on) } });
    if (e.type === "live.screen") {
      const agentId = String(e.agentId);
      const on = Boolean(e.on);
      const current = room.screenAgentIds ?? [];
      const next = on
        ? current.includes(agentId) || !room.agentIds.includes(agentId)
          ? current
          : [...current, agentId]
        : current.filter((id) => id !== agentId);
      this.set({ room: { ...room, screenAgentIds: next } });
    }
    if (e.type === "live.stage") {
      const work = (e.work as LiveCallStageWork | null | undefined) ?? null;
      this.set({ room: { ...room, stageWork: work } });
    }
    if (e.type === "live.answer" && this.isHost) {
      this.host?.answerArrived({
        agentId: String(e.agentId),
        delegationId: String(e.delegationId),
        text: typeof e.text === "string" ? e.text : null,
      });
      this.syncAnswerTimer();
    }
    if (e.type === "live.floor") {
      const holder = (e.holder as string | null) ?? null;
      if (this.isHost && e.by !== this.o.me) this.host?.give(holder);
      else if (!this.isHost) this.set({ holder });
    }
  }

  protected async applyRoom(room: LiveVoiceRoom) {
    if (this.torn) return;
    this.set({ room });
    if (room.status === "ended") {
      this.teardown();
      this.set({ phase: "ended" });
      return;
    }
    const others = new Set(room.people.map((p) => p.userId).filter((u) => u !== this.o.me));
    for (const userId of others) if (!this.peers.has(userId)) this.openPeer(userId);
    for (const [userId] of this.peers) if (!others.has(userId)) this.closePeer(userId);
    const wantedAgents = new Set(room.agentIds);
    this.pruneAgents(wantedAgents);
    if (this.state.holder && !wantedAgents.has(this.state.holder) && !this.isHost) this.set({ holder: null });
    // This app runs the agents' voices while its person hosts the room, and stops when the room passes to another.
    if (this.isHost && !this.hosting) {
      this.hosting = true;
      await this.startVoices();
    } else if (this.isHost && this.hosting) {
      await this.syncVoices();
    } else if (!this.isHost && this.hosting) {
      this.hosting = false;
      this.clearAnswerTimer();
      await this.closeVoices();
    }
    this.syncAnswerTimer();
  }

  protected heardMany(lines: readonly LiveRoomLine[]) {
    if (lines.length === 0) return;
    if (lines.length === 1) {
      this.heard(lines[0] as LiveRoomLine);
      return;
    }
    const now = Date.now();
    const clearLive = new Set<Who>();
    const appended: Caption[] = [];
    for (const line of lines) {
      this.host?.heard(line);
      const who = whoOf(line);
      clearLive.add(who);
      appended.push({ who, text: line.text, at: now, n: ++this.said });
    }
    const captions = this.state.captions.filter((c) => !(c.live && clearLive.has(c.who)));
    this.set({ captions: [...captions, ...appended].slice(-this.maxCaptions) });
  }

  protected heard(line: LiveRoomLine) {
    this.host?.heard(line);
    this.caption(whoOf(line), line.text, false);
  }

  /** Only a draft by this speaker is superseded. A null text clears it without adding a line. */
  protected caption(who: Who, text: string | null, live: boolean) {
    const captions = this.state.captions.filter((c) => !(c.live && c.who === who));
    if (text === null) return this.set({ captions });
    const next = { who, text, at: Date.now(), ...(live && { live }), n: ++this.said };
    this.set({ captions: [...captions, next].slice(-this.maxCaptions) });
  }

  protected signal(to: string, data: RoomSignal<Description, Candidate>) {
    const room = this.state.room;
    if (room) void this.o.api.liveVoice.signal(this.o.orgId, room.id, to, data).catch(() => {});
  }

  private restart(userId: string, peer: Peer) {
    if (this.torn || this.peers.get(userId) !== peer) return;
    try {
      peer.pc.restartIce();
    } catch {}
  }

  protected iceChanged(userId: string, peer: Peer) {
    const { pc } = peer;
    const action = iceRecovery(pc.iceConnectionState, Boolean(peer.reconnectTimer));
    if (action === "keep") return;
    if (peer.reconnectTimer) {
      clearTimeout(peer.reconnectTimer);
      peer.reconnectTimer = null;
    }
    if (action === "restart") this.restart(userId, peer);
    if (action === "schedule") {
      peer.reconnectTimer = setTimeout(() => {
        peer.reconnectTimer = null;
        if (needsIceRestart(pc.iceConnectionState)) this.restart(userId, peer);
      }, ICE_RESTART_MS);
    }
  }

  protected trackArrived(
    userId: string,
    peer: Peer,
    stream: Stream,
    asPerson: () => void,
    asAgent: (id: string) => void,
  ) {
    const agentId = this.agentStreams.get(stream.id);
    if (agentId) asAgent(agentId);
    else if (this.state.room?.hostUserId === userId) {
      // The host's microphone and forwarded agent voices may arrive before their map.
      peer.unknown.set(stream.id, stream);
      setTimeout(() => {
        if (peer.unknown.delete(stream.id)) asPerson();
      }, TRACK_MAP_WAIT_MS);
    } else asPerson();
  }

  private closePeer(userId: string) {
    const peer = this.peers.get(userId);
    if (!peer) return;
    if (peer.reconnectTimer) clearTimeout(peer.reconnectTimer);
    peer.pc.close();
    this.peers.delete(userId);
    this.dropPerson(userId);
  }

  /** One queue per connection. A negotiation failure must leave the next step runnable. */
  private onSignal(from: string, data: RoomSignal<Description, Candidate>) {
    if (!this.peers.has(from)) this.openPeer(from);
    const peer = this.peers.get(from);
    if (!peer) return;
    peer.queue = peer.queue
      .then(() => this.handleSignal(from, peer, data))
      .catch(() => {
        // A failed step is retried by the next negotiation.
      });
  }

  private async handleSignal(from: string, peer: Peer, data: RoomSignal<Description, Candidate>) {
    if (this.torn || this.peers.get(from) !== peer) return;
    const { pc } = peer;
    if (data.kind === "desc" && data.description) {
      const description = this.remoteDescription(data.description);
      if (!description) return;
      const decision = offerDecision(peer, description.type, pc.signalingState);
      peer.ignoreOffer = decision === "ignore";
      if (peer.ignoreOffer) return;
      if (decision === "rollback" && this.rollback) await this.rollback(peer);
      await pc.setRemoteDescription(description);
      for (const candidate of peer.pendingIce.splice(0)) await pc.addIceCandidate(candidate).catch(() => {});
      if (description.type === "offer") await this.answerOffer(from, peer);
    } else if (data.kind === "ice" && data.candidate) {
      if (!pc.remoteDescription) {
        peer.pendingIce.push(data.candidate);
        return;
      }
      await pc.addIceCandidate(data.candidate).catch((error) => {
        if (!peer.ignoreOffer) throw error;
      });
    } else if (data.kind === "tracks" && data.map) {
      for (const [streamId, agentId] of Object.entries(data.map)) {
        this.agentStreams.set(streamId, agentId);
        const waiting = peer.unknown.get(streamId);
        if (waiting) {
          peer.unknown.delete(streamId);
          this.agentVoiceArrived(agentId, waiting);
        }
      }
    }
  }
}
