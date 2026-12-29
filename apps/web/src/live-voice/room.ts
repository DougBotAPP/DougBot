import type { LiveRoomLine } from "@dougbot/client";
import { LiveHost, type Who, whoOf } from "@dougbot/client/lib/live-host";
import { ROOM_ICE, type RoomPeer, roomPeer } from "@dougbot/client/lib/live-peer";
import { initialRoomState, type RoomCallState, type RoomOptions, VoiceRoom } from "@dougbot/client/lib/live-room";
import { openVoiceLeg, type VoiceLeg } from "./leg";
import { foldBands } from "./voice-wave";

/**
 * A voice room in this browser (ADR doug-0006). People reach each other directly (a WebRTC connection between each pair,
 * signalled through the server). The host's browser also runs one GPT-Live session per agent: each hears the people's
 * microphones and the other agents, and its voice is sent on to every person as a track of its own, so every app can
 * light the tile of whoever speaks. Who has the word is code (`live-floor`), applied by the host: the agent with it
 * hears the call, the others get what they missed as notes when it comes to them. One voice at a time, kept by the
 * audio itself: every agent hears through a gain of its own and is heard through another, open only while it has the
 * word, so an agent without it hears nothing and is heard by nobody, whatever GPT-Live does. After an agent speaks the
 * small model may bring in one colleague, within tight limits. Work asked for during the call runs for real: an agent
 * that delegates ("já vejo") gets it done in the conversation (`ask`), and tells the answer at the next pause. The first agent leads
 * the meeting (the team's right hand, put first by the server): it has the word whenever nobody else does, so somebody
 * always hears the people. What the people say comes from the GPT-Live session with the word (its transcript of what it
 * hears), not from the browser's speech recognition, which fails quietly in some browsers and the desktop app: a name
 * said mid-sentence passes the word at once.
 */

export { type Who, whoOf } from "@dougbot/client/lib/live-host";
export type { Caption, RoomCallState } from "@dougbot/client/lib/live-room";

interface Peer extends RoomPeer<RTCPeerConnection, MediaStream, RTCIceCandidateInit> {
  agentSenders: Map<string, RTCRtpSender>;
}

interface AgentVoice {
  leg: VoiceLeg | null;
  input: MediaStreamAudioDestinationNode;
  /** What it hears goes through here: open only while it has the word. */
  inGain: GainNode;
  /** Its voice as everyone hears it: after its gain, so it can be cut off. */
  out: MediaStream | null;
  outSource: AudioNode | null;
  gain: GainNode | null;
  /** Keeps OpenAI's track flowing into Web Audio (Chrome plays a remote track only while an element holds it). */
  sink: HTMLAudioElement | null;
}

export class RoomCall extends VoiceRoom<MediaStream, Peer, RTCSessionDescriptionInit> {
  protected state: RoomCallState = initialRoomState();
  protected readonly maxCaptions = 60;
  protected host: LiveHost | null = null;
  private ctx: AudioContext | null = null;
  protected mic: MediaStream | null = null;
  private micSource: MediaStreamAudioSourceNode | null = null;
  private personSources = new Map<string, MediaStreamAudioSourceNode>();
  private voices = new Map<string, AgentVoice>();
  private analysers = new Map<Who, AnalyserNode>();
  private levels = new Map<Who, number>();
  private audioEls = new Map<string, HTMLAudioElement>();
  private lines: LiveRoomLine[] = [];
  private frame = 0;

  constructor(protected readonly o: RoomOptions) {
    super();
  }

  /** How loud each one is now, 0 to 1 (read each frame by the tiles). */
  level = (who: Who) => this.levels.get(who) ?? 0;
  private bins: Uint8Array<ArrayBuffer> | null = null;
  /** Each voice's spectrum now, for the stage's wave (`VoiceWave`): one's own in `me`, everyone else's in `them`. */
  spectrum = (me: Float32Array, them: Float32Array) => {
    if (!this.ctx) return;
    for (const [who, analyser] of this.analysers) {
      if (this.bins?.length !== analyser.frequencyBinCount) this.bins = new Uint8Array(analyser.frequencyBinCount);
      analyser.getByteFrequencyData(this.bins);
      foldBands(this.bins, this.ctx.sampleRate, who === `person:${this.o.me}` ? me : them);
    }
  };
  protected override heard(line: LiveRoomLine) {
    this.lines.push(line);
    super.heard(line);
  }

  // ── Start, join, leave ──
  async start(agentIds: string[], options: { topic?: string | null; invite?: string[] } = {}) {
    try {
      this.mic = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
      this.ctx = new AudioContext();
      if (this.ctx.state === "suspended") await this.ctx.resume().catch(() => {});
      this.micSource = this.ctx.createMediaStreamSource(this.mic);
      this.watch(`person:${this.o.me}`, this.micSource);
      const { invite, ...join } = options;
      const room = await this.join(agentIds, join);
      this.lines = [...room.lines];
      this.joined(room, invite);
      this.loop();
      await this.applyRoom(room);
    } catch (error) {
      this.set({ phase: "failed", error });
      this.teardown();
    }
  }

  protected pruneAgents(wantedAgents: Set<string>) {
    for (const [streamId, agentId] of [...this.agentStreams]) {
      if (!wantedAgents.has(agentId)) {
        this.agentStreams.delete(streamId);
        this.drop(`agent:${agentId}`);
      }
    }
  }

  // ── People: one connection per pair (perfect negotiation) ──
  protected openPeer(userId: string) {
    const pc = new RTCPeerConnection({ iceServers: ROOM_ICE });
    const peer: Peer = { ...roomPeer(pc, this.o.me, userId), agentSenders: new Map() };
    this.peers.set(userId, peer);
    pc.oniceconnectionstatechange = () => this.iceChanged(userId, peer);
    pc.onnegotiationneeded = async () => {
      try {
        peer.makingOffer = true;
        await pc.setLocalDescription();
        this.signal(userId, { kind: "desc", description: pc.localDescription?.toJSON() });
      } catch {
      } finally {
        peer.makingOffer = false;
      }
    };
    pc.onicecandidate = ({ candidate }) => {
      if (candidate) this.signal(userId, { kind: "ice", candidate: candidate.toJSON() });
    };
    pc.ontrack = (e) => {
      const stream = e.streams[0] ?? new MediaStream([e.track]);
      this.trackArrived(
        userId,
        peer,
        stream,
        () => this.personArrived(userId, stream),
        (id) => this.agentVoiceArrived(id, stream),
      );
    };
    if (this.mic) for (const track of this.mic.getAudioTracks()) pc.addTrack(track, this.mic);
    if (this.isHost)
      for (const [agentId, voice] of this.voices) if (voice.out) this.sendVoice(peer, agentId, voice.out);
    if (this.isHost) this.sendTrackMap(userId);
  }

  protected dropPerson(userId: string) {
    this.personSources.get(userId)?.disconnect();
    this.personSources.delete(userId);
    this.drop(`person:${userId}`);
  }

  protected async answerOffer(from: string, { pc }: Peer) {
    await pc.setLocalDescription();
    const room = this.state.room;
    if (room)
      await this.o.api.liveVoice.signal(this.o.orgId, room.id, from, {
        kind: "desc",
        description: pc.localDescription?.toJSON(),
      });
  }

  private personArrived(userId: string, stream: MediaStream) {
    this.play(`person:${userId}`, stream);
    if (!this.ctx) return;
    const source = this.ctx.createMediaStreamSource(stream);
    this.personSources.get(userId)?.disconnect();
    this.personSources.set(userId, source);
    this.watch(`person:${userId}`, source);
    // The agents hear every person on the call.
    for (const voice of this.voices.values()) source.connect(voice.inGain);
  }

  protected agentVoiceArrived(agentId: string, stream: MediaStream) {
    this.play(`agent:${agentId}`, stream);
    if (this.ctx) this.watch(`agent:${agentId}`, this.ctx.createMediaStreamSource(stream));
  }

  private sendVoice(peer: Peer, agentId: string, stream: MediaStream) {
    if (peer.agentSenders.has(agentId)) return;
    const track = stream.getAudioTracks()[0];
    if (track) peer.agentSenders.set(agentId, peer.pc.addTrack(track, stream));
  }

  private sendTrackMap(userId?: string) {
    const room = this.state.room;
    if (!room) return;
    const map: Record<string, string> = {};
    for (const [agentId, voice] of this.voices) if (voice.out) map[voice.out.id] = agentId;
    const to = userId ? [userId] : [...this.peers.keys()];
    for (const u of to)
      void this.o.api.liveVoice.signal(this.o.orgId, room.id, u, { kind: "tracks", map }).catch(() => {});
  }

  // ── Agents' voices (the host) ──
  private prepareVoice(agentId: string) {
    if (!this.ctx || !this.micSource || this.voices.has(agentId)) return;
    const input = this.ctx.createMediaStreamDestination();
    const inGain = this.ctx.createGain();
    inGain.gain.value = this.host?.holder === agentId ? 1 : 0;
    inGain.connect(input);
    this.micSource.connect(inGain);
    for (const source of this.personSources.values()) source.connect(inGain);
    for (const other of this.voices.values()) other.outSource?.connect(inGain);
    this.voices.set(agentId, {
      leg: null,
      input,
      inGain,
      out: null,
      outSource: null,
      gain: null,
      sink: null,
    });
  }

  protected async startVoices() {
    const room = this.state.room;
    if (!room || !this.ctx || !this.micSource) return;
    const ids = room.agentIds;
    this.host = new LiveHost({
      api: this.o.api.liveVoice,
      orgId: this.o.orgId,
      roomId: room.id,
      agents: () => this.roomAgents,
      agentIds: () => this.state.room?.agentIds ?? [],
      people: () => this.state.room?.people.length ?? 1,
      leg: (id) => this.voices.get(id)?.leg ?? null,
      live: (id) => this.state.agentVoices[id] === "live",
      gate: () => this.gate(),
      peopleTalking: () => this.peopleTalking(),
      loudestPerson: () => this.loudestPerson(),
      nameOf: (who) => this.nameOf(who),
      onHolder: (holder) => this.set({ holder }),
      onLine: (line) => {
        this.lines.push(line);
        this.caption(whoOf(line), line.text, false);
      },
      onLiveCaption: (who, text) => {
        // The loudest microphone may have changed during a single sentence.
        if (who.startsWith("person:") && !this.host?.hearingPerson) {
          this.talk.clear();
          this.set({ captions: this.state.captions.filter((c) => !(c.live && c.who.startsWith("person:"))) });
        } else this.caption(who, text, true);
      },
    });
    this.host.start(this.lines);
    for (const agentId of ids) this.prepareVoice(agentId);
    this.connectingVoices(ids, true);
    await Promise.all(ids.map((agentId) => this.openVoice(agentId)));
  }

  /** Keeps hosted agent voices in sync when agents are invited or removed during an ongoing call. */
  protected async syncVoices(current: () => boolean) {
    const room = this.state.room;
    if (!room || !this.ctx || !this.micSource) return;
    const wanted = new Set(room.agentIds);
    const removed = [...this.voices.keys()].filter((id) => !wanted.has(id));
    for (const agentId of removed) {
      await this.closeVoice(agentId);
      if (!current()) return;
      this.sendTrackMap();
    }
    const added = room.agentIds.filter((id) => !this.voices.has(id));
    if (!added.length) return;
    for (const id of added) {
      this.host?.addAgent(id);
      this.prepareVoice(id);
    }
    this.connectingVoices(added);
    await Promise.all(added.map((agentId) => this.openVoice(agentId)));
  }

  private async closeVoice(agentId: string) {
    const v = this.voices.get(agentId);
    if (!v) return;
    this.host?.removeAgent(agentId, true);
    v.leg?.hear(false);
    this.voices.delete(agentId);
    const { [agentId]: _, ...rest } = this.state.agentVoices;
    this.set({ agentVoices: rest });
    for (const peer of this.peers.values()) {
      const sender = peer.agentSenders.get(agentId);
      if (sender) {
        try {
          peer.pc.removeTrack(sender);
        } catch {}
        peer.agentSenders.delete(agentId);
      }
    }

    v.inGain.disconnect();
    v.outSource?.disconnect();
    v.sink?.pause();
    this.drop(`agent:${agentId}`);
    await v.leg?.close((id) => this.o.api.liveVoice.endSession(this.o.orgId, id));
  }

  private async openVoice(agentId: string) {
    const room = this.state.room;
    const voice = this.voices.get(agentId);
    const track = voice?.input.stream.getAudioTracks()[0];
    if (!room || !voice || !track) return;
    const current = () => !this.torn && this.voices.get(agentId) === voice;
    try {
      const leg = await openVoiceLeg(
        track,
        (extra) =>
          this.o.api.liveVoice.startVoice(this.o.orgId, {
            ...extra,
            kind: "call",
            roomId: room.id,
            agentId,
            language: this.o.language,
          }),
        {
          event: (e) => {
            if (current()) this.host?.voiceEvent(agentId, e);
          },
          voice: (stream) => {
            if (current()) this.voiceOut(agentId, stream);
          },
          closed: () => {
            if (current()) this.setVoice(agentId, "failed");
          },
          delegation: (id) => {
            if (current()) this.host?.delegated(agentId, id);
          },
        },
      );
      if (!current()) {
        void leg.close((id) => this.o.api.liveVoice.endSession(this.o.orgId, id));
        return;
      }
      voice.leg = leg;
      this.host?.voiceOpened(agentId);
      this.setVoice(agentId, "live");
    } catch {
      if (current()) this.setVoice(agentId, "failed");
    }
  }

  private setVoice(agentId: string, s: "connecting" | "live" | "failed") {
    if (this.state.agentVoices[agentId] === s) return;
    this.set({ agentVoices: { ...this.state.agentVoices, [agentId]: s } });
    if (s === "failed") this.host?.voiceFailed(agentId);
  }

  private voiceOut(agentId: string, stream: MediaStream) {
    const voice = this.voices.get(agentId);
    if (!voice || !this.ctx) return;
    voice.sink = new Audio();
    voice.sink.muted = true;
    voice.sink.srcObject = stream;
    void voice.sink.play().catch(() => {});
    // Through a gain of its own, open only while it has the word: one voice at a time, for everyone.
    const gain = this.ctx.createGain();
    gain.gain.value = this.host?.holder === agentId ? 1 : 0;
    const out = this.ctx.createMediaStreamDestination();
    this.ctx.createMediaStreamSource(stream).connect(gain);
    gain.connect(out);
    voice.gain = gain;
    voice.out = out.stream;
    voice.outSource = gain;
    this.play(`agent:${agentId}`, out.stream);
    this.watch(`agent:${agentId}`, gain);
    // The other agents hear it; every person gets it as a track of its own.
    for (const [id, other] of this.voices) if (id !== agentId) gain.connect(other.inGain);
    for (const peer of this.peers.values()) this.sendVoice(peer, agentId, out.stream);
    this.sendTrackMap();
  }

  /** Opens the agent with the word (hears, is heard) and closes every other one, fading so nothing clicks. */
  private gate() {
    if (!this.ctx) return;
    const at = this.ctx.currentTime;
    for (const [id, voice] of this.voices) {
      const on = id === this.host?.holder ? 1 : 0;
      voice.inGain.gain.setTargetAtTime(on, at, 0.02);
      voice.gain?.gain.setTargetAtTime(on, at, on ? 0.03 : 0.06);
    }
  }

  /** A person is talking now (their microphone, as the tiles' glow reads it). */
  private peopleTalking() {
    for (const [who, level] of this.levels) if (who.startsWith("person:") && level > 0.12) return true;
    return false;
  }

  private talk = new Map<string, number>();

  private loudestPerson() {
    let best = this.o.me;
    let most = -1;
    for (const [userId, t] of this.talk)
      if (t > most) {
        best = userId;
        most = t;
      }
    return best;
  }

  protected async closeVoices() {
    this.host?.stop();
    this.host = null;
    this.talk.clear();
    const voices = [...this.voices.entries()];
    this.voices.clear();
    for (const peer of this.peers.values()) {
      for (const sender of peer.agentSenders.values()) {
        try {
          peer.pc.removeTrack(sender);
        } catch {}
      }
      peer.agentSenders.clear();
    }
    await Promise.all(
      voices.map(async ([agentId, v]) => {
        v.outSource?.disconnect();
        v.sink?.pause();
        this.drop(`agent:${agentId}`);
        await v.leg?.close((id) => this.o.api.liveVoice.endSession(this.o.orgId, id));
      }),
    );
    if (!this.host) this.set({ agentVoices: {}, captions: this.state.captions.filter((c) => !c.live) });
  }

  private nameOf(who: Who) {
    const [type, id] = who.split(":") as ["person" | "agent", string];
    if (type === "agent") return this.o.agents.find((a) => a.id === id)?.name ?? "A colleague";
    return this.personName?.(id) ?? "Someone";
  }
  /** Set by the view: people's names from the directory. */
  personName: ((userId: string) => string | undefined) | null = null;

  // ── Sound ──
  private play(who: Who, stream: MediaStream) {
    let el = this.audioEls.get(who);
    if (!el) {
      el = new Audio();
      el.autoplay = true;
      this.audioEls.set(who, el);
    }
    el.srcObject = stream;
    void el.play().catch(() => {});
  }

  private watch(who: Who, source: AudioNode) {
    if (!this.ctx) return;
    const analyser = this.ctx.createAnalyser();
    analyser.fftSize = 1024;
    analyser.smoothingTimeConstant = 0.6;
    source.connect(analyser);
    this.analysers.set(who, analyser);
  }

  private drop(who: Who) {
    this.analysers.get(who)?.disconnect();
    this.analysers.delete(who);
    this.levels.delete(who);
    const el = this.audioEls.get(who);
    if (el) {
      el.pause();
      el.srcObject = null;
      this.audioEls.delete(who);
    }
  }

  private loop() {
    const buf = new Float32Array(512);
    const tick = () => {
      if (this.torn) return;
      for (const [who, analyser] of this.analysers) {
        analyser.getFloatTimeDomainData(buf);
        let sum = 0;
        for (const v of buf) sum += v * v;
        const rms = Math.sqrt(sum / buf.length);
        const level = Math.min(1, rms * 9);
        const was = this.levels.get(who) ?? 0;
        if (this.host?.hearingPerson && level > 0.12 && who.startsWith("person:")) {
          const userId = who.slice("person:".length);
          this.talk.set(userId, (this.talk.get(userId) ?? 0) + level);
        }
        // Up at once, down slowly: the glow doesn't flicker between words.
        this.levels.set(who, level > was ? level : was * 0.88);
      }
      this.frame = requestAnimationFrame(tick);
    };
    this.frame = requestAnimationFrame(tick);
  }

  protected teardown() {
    if (this.torn) return;
    this.torn = true;
    cancelAnimationFrame(this.frame);
    this.disconnect();
    for (const who of [...this.audioEls.keys()]) this.drop(who as Who);
    for (const t of this.mic?.getTracks() ?? []) t.stop();
    void this.ctx?.close().catch(() => {});
  }
}
