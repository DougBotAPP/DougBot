import { type AgentCallOptions, AgentSession, type AgentSessionState } from "@dougbot/client/lib/agent-call";
import { type MediaStream, mediaDevices } from "react-native-webrtc";
import { callActive } from "./active";
import { PhoneLeg } from "./leg";
import { type CallLine, withLine } from "./logic";
import { type CallRoute, setCallRoute, startCallAudio, stopCallAudio } from "./route";

interface PhoneState {
  route: CallRoute;
  /** What was said, a line per turn, the last ones (`withLine`). */
  lines: CallLine[];
  /** How loud the agent is now, 0 to 1. */
  level: number;
  /** It handed work to the agent and the answer has not been told yet. */
  working: boolean;
  /** Why it ended on its own ("connection_lost", what OpenAI said); null while on, or ended by the person. */
  closedBy: string | null;
}

/** Words it says right after handing work over ("deixa eu ver") are not the answer yet. */
const FILLER_MS = 5000;
const LEVEL_MS = 250;
const HUSH_MS = 1200;

export type PhoneAgentCallState = AgentSessionState & PhoneState;
type Options = AgentCallOptions & { rules?: string };
export class PhoneAgentCall extends AgentSession<PhoneState, PhoneLeg, Options> {
  constructor(o: Options) {
    super(o, { route: "earpiece", lines: [], level: 0, working: false, closedBy: null });
  }
  private workingSince = 0;
  protected mic: MediaStream | null = null;
  /** This call holds the phone's call audio and its "a call is on": only the call that took them gives them back. */
  private holdsAudio = false;
  private hushed: ReturnType<typeof setTimeout> | null = null;
  private levels: ReturnType<typeof setInterval> | null = null;

  protected async open() {
    const mic = (await mediaDevices.getUserMedia({ audio: true, video: false })) as MediaStream;
    // Stopped while the microphone was being opened: another call may hold the audio by now, and it stays its own.
    if (this.done) {
      for (const t of mic.getTracks()) t.stop();
      mic.release();
      return null;
    }
    this.mic = mic;
    const track = mic.getAudioTracks()[0];
    if (!track) throw new Error("no microphone");
    // Muted before the microphone was there: it opens muted, as the screen says.
    track.enabled = this.state.micOn;
    callActive.set(true);
    this.holdsAudio = true;
    startCallAudio(this.state.route);
    return PhoneLeg.open(
      track,
      async (sdp) => {
        if (this.done) throw new Error("call ended");
        const started = await this.o.api.liveVoice.startSession(this.o.orgId, {
          kind: "agent",
          sdp,
          agentId: this.o.agentId,
          channelId: this.o.channelId,
          language: this.o.language,
        });
        this.sessionStarted(started.id);
        return started;
      },
      {
        event: (e) => {
          if (this.done) return;
          if (e.type === "session.output_transcript.delta" && e.delta) {
            this.stillTalking();
            if (this.state.working && Date.now() - this.workingSince > FILLER_MS) this.set({ working: false });
          }
          if (e.type === "session.delegation.created") {
            this.workingSince = Date.now();
            this.set({ working: true });
          }
          this.voiceEvent(e);
        },
        closed: (reason) => {
          if (!this.done) this.set({ closedBy: reason });
          void this.stop();
        },
        // The server takes what it delegates, on its sideband.
        delegation: () => {},
      },
    );
  }
  protected override connected() {
    if (this.o.rules) this.tell(this.o.rules);
    this.levels = setInterval(() => void this.readLevel(), LEVEL_MS);
  }
  protected history({ who }: NonNullable<PhoneAgentCallState["caption"]>, delta: string) {
    return { lines: withLine(this.state.lines, who, delta) };
  }
  private async readLevel() {
    const pc = this.leg?.pc;
    if (!pc || this.done) return;
    try {
      const stats = (await pc.getStats()) as Map<string, Record<string, unknown>>;
      let level = 0;
      for (const r of stats.values())
        if (r.type === "inbound-rtp" && r.kind === "audio" && typeof r.audioLevel === "number")
          level = Math.max(level, Math.min(1, Math.sqrt(r.audioLevel) * 1.4));
      const v = level > this.state.level ? level : this.state.level * 0.6;
      if (Math.abs(v - this.state.level) > 0.04) this.set({ level: v });
    } catch {}
  }

  /** Something for the voice to know or say, outside what was asked. */
  tell(content: string) {
    if (!this.done) this.leg?.instruct(content);
  }

  /**
   * "Parar": the agent's voice goes silent here at once and it is told to stop. Its sound comes back once what it was
   * saying has ended (no words for `HUSH_MS`), so its next answer is heard.
   */
  hush() {
    const track = this.leg?.voiceTrack;
    if (this.done || !track) return;
    track.enabled = false;
    this.leg?.instruct("The person pressed stop. Stop talking now, say nothing about it, and listen.");
    this.stillTalking(true);
  }

  private stillTalking(start = false) {
    if (!start && !this.hushed) return;
    if (this.hushed) clearTimeout(this.hushed);
    this.hushed = setTimeout(() => {
      this.hushed = null;
      const track = this.leg?.voiceTrack;
      if (track && !this.done) track.enabled = true;
    }, HUSH_MS);
  }

  setRoute(route: CallRoute) {
    if (this.done) return;
    setCallRoute(route);
    this.set({ route });
  }

  protected release() {
    if (this.hushed) clearTimeout(this.hushed);
    if (this.levels) clearInterval(this.levels);
    for (const t of this.mic?.getTracks() ?? []) t.stop();
    this.mic?.release();
    this.mic = null;
    if (!this.holdsAudio) return;
    this.holdsAudio = false;
    stopCallAudio();
    callActive.set(false);
  }
}
