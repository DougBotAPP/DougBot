import type { LiveSession, LiveSessionInput, LiveSessionStart } from "@dougbot/client";
import { gathered, LiveChannel, type LiveLegHandlers, legMessage } from "@dougbot/client/lib/live-leg";
import { HouseLeg } from "./leg-house";

/**
 * One GPT-Live session over WebRTC (ADR doug-0006): the audio goes between this browser and OpenAI, the events on the
 * `oai-events` data channel. The server opens the session from this offer (`start`): the key never comes here.
 */

export type { LiveEvent } from "@dougbot/client/lib/live-leg";

export interface LegHandlers extends LiveLegHandlers {
  /** The voice's audio, once it arrives. */
  voice?(stream: MediaStream): void;
}

export class LiveLeg extends LiveChannel {
  readonly pc = new RTCPeerConnection();
  readonly channel: RTCDataChannel;
  private sender: RTCRtpSender;
  private constructor(input: MediaStreamTrack, handlers: LegHandlers) {
    super(handlers);
    this.sender = this.pc.addTrack(input, new MediaStream([input]));
    this.channel = this.pc.createDataChannel("oai-events");
    this.channel.addEventListener("message", (e) => this.receive(String(e.data)));
    this.pc.addEventListener("track", (e) => {
      const stream = e.streams[0] ?? new MediaStream([e.track]);
      handlers.voice?.(stream);
    });
    this.pc.addEventListener("connectionstatechange", () => {
      if (this.pc.connectionState === "failed" || this.pc.connectionState === "closed") this.finish("connection_lost");
    });
  }

  /** Opens the session: an offer from this browser, OpenAI's answer through the server. */
  static async open(
    input: MediaStreamTrack,
    start: (sdp: string) => Promise<LiveSession>,
    handlers: LegHandlers,
  ): Promise<LiveLeg> {
    const leg = new LiveLeg(input, handlers);
    try {
      const offer = await leg.pc.createOffer();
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

  /** Something for it to say now, in its own words. */
  say(content: string) {
    this.send(legMessage.commentary(null, content));
  }
  replaceInput(track: MediaStreamTrack) {
    void this.sender.replaceTrack(track);
  }
}

/** A voice session's leg: GPT-Live over WebRTC, or the house voice through this server (docs/adr/doug-0036-house-voice.md). */
export type VoiceLeg = LiveLeg | HouseLeg;

/** What the app adds to a session's start: how it can carry the audio, and its offer once GPT-Live asks for it. */
type StartExtra = Pick<LiveSessionInput, "sdp" | "transports">;

/**
 * Opens a session on the workspace's engine: the server answers a house voice session at once, or asks for this
 * browser's WebRTC offer when the workspace is on GPT-Live.
 */
export async function openVoiceLeg(
  /** The microphone, or the promise of it: the server starts the session while the browser opens it. */
  input: MediaStreamTrack | Promise<MediaStreamTrack>,
  start: (extra: StartExtra) => Promise<LiveSessionStart>,
  handlers: LegHandlers,
): Promise<VoiceLeg> {
  const transports: ("webrtc" | "relay")[] = ["relay", "webrtc"];
  const asked = Date.now();
  const [track, opened] = await Promise.all([input, start({ transports })]);
  let first = opened;
  // The person took long to allow the microphone: the session's ticket is about to expire.
  if (first.transport === "relay" && Date.now() - asked > TICKET_KEPT_MS) first = await start({ transports });
  if (first.transport === "relay") return HouseLeg.open(track, first, handlers);
  return LiveLeg.open(
    track,
    async (sdp) => {
      const session = await start({ sdp, transports: ["webrtc"] });
      if (session.transport === "relay" || session.transport === "offer" || !("sdp" in session))
        throw new Error("the session didn't open on GPT-Live");
      return session;
    },
    handlers,
  );
}

/** The server keeps a session's ticket for a minute. */
const TICKET_KEPT_MS = 45_000;
