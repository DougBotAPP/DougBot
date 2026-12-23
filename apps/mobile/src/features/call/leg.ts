import type { LiveSession } from "@dougbot/client";
import { gathered, LiveChannel, type LiveLegHandlers } from "@dougbot/client/lib/live-leg";
import { MediaStream, type MediaStreamTrack, RTCPeerConnection, type RTCRtpSender } from "react-native-webrtc";

type RTCDataChannel = ReturnType<RTCPeerConnection["createDataChannel"]>;

/**
 * One agent's GPT-Live session from the phone (ADR doug-0006, the phone app): the web's `LiveLeg` on react-native-webrtc.
 * The audio goes between the phone and OpenAI, the events on the `oai-events` data channel; the server opens the
 * session from this offer, so the key never comes to the phone.
 */

export type { LiveEvent } from "@dougbot/client/lib/live-leg";

export interface LegHandlers extends LiveLegHandlers {
  /** The voice's audio track, once it arrives (react-native-webrtc plays it while it is enabled). */
  voice?(track: MediaStreamTrack): void;
}

export class PhoneLeg extends LiveChannel {
  readonly pc = new RTCPeerConnection();
  readonly channel: RTCDataChannel;
  private sender: RTCRtpSender;
  /** Enabled only while this voice has the word. */
  voiceTrack: MediaStreamTrack | null = null;
  private constructor(input: MediaStreamTrack, handlers: LegHandlers) {
    super(handlers);
    this.sender = this.pc.addTrack(input, new MediaStream([input]));
    this.channel = this.pc.createDataChannel("oai-events");
    this.channel.addEventListener("message", (e) => this.receive(String(e.data)));
    this.pc.addEventListener("track", (e) => {
      const track = e.track;
      if (track?.kind !== "audio") return;
      this.voiceTrack = track;
      handlers.voice?.(track);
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

  replaceInput(track: MediaStreamTrack) {
    void this.sender.replaceTrack(track);
  }
}
