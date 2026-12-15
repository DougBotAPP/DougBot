import type { LiveSession, LiveSessionStart } from "@dougbot/client";
import { MediaStream, type MediaStreamTrack, RTCPeerConnection, type RTCRtpSender } from "react-native-webrtc";
import {
  type LiveEvent,
  negotiatePhoneVoiceLeg,
  type PhoneRelayLeg,
  type PhoneStartExtra,
  type RelayLegHandlers,
  type VoiceLegBase,
  type VoiceRelayNative,
} from "./leg-relay";
import type { CallRoute } from "./logic";
import { ensureRelayMicPermission, voiceRelayNative } from "./relay-native";

type RTCDataChannel = ReturnType<RTCPeerConnection["createDataChannel"]>;

export type { LiveEvent, PhoneStartExtra };

/**
 * One agent's voice session from the phone (ADR doug-0006, doug-0036, doug-0157):
 * - `PhoneLeg`: GPT-Live over WebRTC (`react-native-webrtc`), audio between phone and OpenAI, events on `oai-events`.
 * - `PhoneRelayLeg`: Gemini Live and the house voice over `/api/live-voice/relay`, PCM16 audio through the native
 *   `VoiceRelay` module so all three engines work identically across Cloud, Mac, Windows and self-hosted servers.
 */

export interface LegHandlers extends RelayLegHandlers {
  /** The voice's audio track, once it arrives (WebRTC only; `PhoneRelayLeg` plays audio natively). */
  voice?(track: MediaStreamTrack): void;
}

/** Unified voice session leg on the phone: GPT-Live (`PhoneLeg`) or relay (`PhoneRelayLeg`). */
export interface PhoneVoiceLeg extends VoiceLegBase {
  readonly pc: RTCPeerConnection | null;
  readonly voiceTrack: MediaStreamTrack | null;
}

// OpenAI answers on a public address: it learns this side from its packets, so a slow candidate is not worth a wait.
const ICE_WAIT_MS = 400;
const HUSH_MS = 1200;

function gathered(pc: RTCPeerConnection) {
  if (pc.iceGatheringState === "complete") return Promise.resolve();
  return new Promise<void>((done) => {
    const timer = setTimeout(done, ICE_WAIT_MS);
    pc.addEventListener("icegatheringstatechange", () => {
      if (pc.iceGatheringState === "complete") {
        clearTimeout(timer);
        done();
      }
    });
  });
}

export class PhoneLeg implements PhoneVoiceLeg {
  readonly pc = new RTCPeerConnection();
  readonly channel: RTCDataChannel;
  readonly level = 0;
  private sender: RTCRtpSender;
  private started = false;
  private queue: string[] = [];
  private closing: Promise<void> | null = null;
  private ended = false;
  private hushed: ReturnType<typeof setTimeout> | null = null;
  private outputMuted = false;
  /** The voice's track: enabled only while it has the word. */
  voiceTrack: MediaStreamTrack | null = null;
  session: LiveSession | null = null;

  private constructor(
    input: MediaStreamTrack,
    private readonly handlers: LegHandlers,
  ) {
    this.sender = this.pc.addTrack(input, new MediaStream([input]));
    this.channel = this.pc.createDataChannel("oai-events");
    this.channel.addEventListener("message", (e) => this.receive(String(e.data)));
    this.pc.addEventListener("track", (e) => {
      const track = e.track;
      if (track?.kind !== "audio") return;
      this.voiceTrack = track;
      if (this.outputMuted) track.enabled = false;
      this.handlers.voice?.(track);
    });
    this.pc.addEventListener("connectionstatechange", () => {
      if (this.pc.connectionState === "failed" || this.pc.connectionState === "closed") this.finish("connection_lost");
    });
  }

  static async open(
    input: MediaStreamTrack,
    start: (sdp: string) => Promise<LiveSession>,
    handlers: LegHandlers,
  ): Promise<PhoneLeg> {
    const leg = new PhoneLeg(input, handlers);
    try {
      const offer = await leg.pc.createOffer({});
      await leg.pc.setLocalDescription(offer);
      await gathered(leg.pc);
      leg.session = await start(leg.pc.localDescription?.sdp ?? offer.sdp ?? "");
      await leg.pc.setRemoteDescription({ type: "answer", sdp: leg.session.sdp });
      return leg;
    } catch (error) {
      leg.pc.close();
      throw error;
    }
  }

  private receive(data: string) {
    let event: LiveEvent;
    try {
      event = JSON.parse(data) as LiveEvent;
    } catch {
      return;
    }
    if (event.type === "session.started") {
      this.started = true;
      for (const q of this.queue.splice(0)) this.channel.send(q);
    }
    if (event.type === "session.output_transcript.delta" && event.delta) this.stillTalking();
    if (event.type === "session.delegation.created") {
      const delegation = event.delegation as { id?: string; target?: string } | undefined;
      const id = delegation?.id;
      if (id && delegation?.target !== "responses" && this.handlers.delegation) this.handlers.delegation(id);
      else if (id && !this.handlers.delegation)
        this.send({
          type: "session.thinking.append",
          delegation_id: id,
          content:
            "Nothing can run during the call. Say briefly that it goes in the meeting's notes and the team picks it up after the call.",
        });
    }
    if (event.type === "session.closed") this.finish(String(event.reason ?? "closed"));
    this.handlers.event?.(event);
  }

  private send(event: Record<string, unknown>) {
    const text = JSON.stringify(event);
    if (this.started && this.channel.readyState === "open") this.channel.send(text);
    else this.queue.push(text);
  }

  hear(on: boolean) {
    this.send({ type: on ? "session.input_audio.unmute" : "session.input_audio.mute" });
  }
  setMic(_on: boolean) {
    // WebRTC mic muting is handled on the shared MediaStreamTrack by the caller.
  }
  setOutputMuted(muted: boolean) {
    this.outputMuted = muted;
    if (this.voiceTrack) this.voiceTrack.enabled = !muted;
  }
  setRoute(_route: CallRoute) {
    // WebRTC audio routing is handled by InCallManager (`route.ts`).
  }
  hush() {
    if (!this.voiceTrack) return;
    this.voiceTrack.enabled = false;
    this.instruct("The person pressed stop. Stop talking now, say nothing about it, and listen.");
    this.stillTalking(true);
  }
  private stillTalking(start = false) {
    if (!start && !this.hushed) return;
    if (this.hushed) clearTimeout(this.hushed);
    this.hushed = setTimeout(() => {
      this.hushed = null;
      if (this.voiceTrack && !this.ended && !this.outputMuted) this.voiceTrack.enabled = true;
    }, HUSH_MS);
  }
  instruct(content: string) {
    this.send({ type: "session.instructions.append", delegation_id: null, content: content.slice(0, 1800) });
  }
  note(content: string) {
    this.send({ type: "session.thinking.append", delegation_id: null, content: content.slice(-1800) });
  }
  answer(delegationId: string, content: string) {
    this.send({ type: "session.commentary.append", delegation_id: delegationId, content: content.slice(0, 1800) });
  }
  replaceInput(track: MediaStreamTrack) {
    void this.sender.replaceTrack(track);
  }

  private finish(reason: string) {
    if (this.ended) return;
    this.ended = true;
    if (this.hushed) clearTimeout(this.hushed);
    this.handlers.closed?.(reason);
  }

  /** Asks OpenAI to close it (its final usage comes then), waits a moment, and closes the connection. */
  close(end: (sessionId: string) => Promise<void>) {
    this.closing ??= (async () => {
      if (this.started && this.channel.readyState === "open") {
        this.channel.send(JSON.stringify({ type: "session.close" }));
        await new Promise<void>((done) => {
          const timer = setTimeout(done, 3000);
          this.channel.addEventListener("message", (e) => {
            if (String(e.data).includes('"session.closed"')) {
              clearTimeout(timer);
              done();
            }
          });
        });
      }
      this.pc.close();
      this.finish("ended");
      if (this.session) await end(this.session.id).catch(() => {});
    })();
    return this.closing;
  }
}

export interface OpenPhoneVoiceOptions {
  /** Opens the WebRTC microphone only when the server selects GPT-Live (or relay is absent). */
  openWebRtcMic: () => Promise<MediaStreamTrack>;
  start: (extra: PhoneStartExtra) => Promise<LiveSessionStart>;
  handlers: LegHandlers;
  serverUrl: string;
  cookie?: string;
  route: CallRoute;
  outputMuted?: boolean;
  native?: VoiceRelayNative | null;
  checkPermission?: () => Promise<boolean>;
}

/**
 * Opens a voice session on the workspace's configured engine, matching web `openVoiceLeg`:
 * asks for `["relay", "webrtc"]` when this build has `VoiceRelay`, opening `PhoneRelayLeg` for Gemini Live
 * and the house voice, or `PhoneLeg` (WebRTC) when the server answers `{ transport: "offer" }` for GPT-Live.
 */
export function openPhoneVoiceLeg(options: OpenPhoneVoiceOptions): Promise<PhoneRelayLeg | PhoneLeg> {
  return negotiatePhoneVoiceLeg({
    start: options.start,
    openWebRtc: async (startOffer) => {
      const track = await options.openWebRtcMic();
      return PhoneLeg.open(track, startOffer, options.handlers);
    },
    handlers: options.handlers,
    serverUrl: options.serverUrl,
    cookie: options.cookie,
    route: options.route,
    outputMuted: options.outputMuted,
    native: options.native === undefined ? voiceRelayNative() : options.native,
    checkPermission: options.checkPermission ?? ensureRelayMicPermission,
  });
}
