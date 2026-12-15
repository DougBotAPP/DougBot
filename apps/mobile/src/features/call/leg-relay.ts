import type { HouseLiveSession, LiveSession, LiveSessionInput, LiveSessionStart } from "@dougbot/client";
import type { HostLeg } from "@dougbot/client/lib/live-host";
import type { CallRoute } from "./logic";

/**
 * Pure relay voice leg and transport negotiation for the phone app (docs/adr/doug-0036-house-voice.md,
 * docs/adr/doug-0157-gemini-live-voice.md). Free of React Native / Expo imports so unit tests run directly
 * against `PhoneRelayLeg` and `negotiatePhoneVoiceLeg` with a fake native driver.
 */

export type LiveEvent = { type: string; delta?: string; [key: string]: unknown };

export interface VoiceRelaySubscription {
  remove(): void;
}

export interface VoiceRelayOpenOptions {
  id: string;
  url: string;
  sampleRate: number;
  inputSampleRate: number;
  cookie?: string;
  route: CallRoute;
  micMuted: boolean;
  outputMuted: boolean;
}

export interface VoiceRelayNative {
  open(options: VoiceRelayOpenOptions): Promise<void>;
  send(id: string, text: string): void;
  setMicMuted(id: string, muted: boolean): void;
  setOutputMuted(id: string, muted: boolean): void;
  setRoute(route: CallRoute): void;
  hush(id: string): void;
  close(id: string): Promise<void>;
  addListener(eventName: "onEvent", listener: (e: { id: string; data: string }) => void): VoiceRelaySubscription;
  addListener(eventName: "onLevel", listener: (e: { id: string; level: number }) => void): VoiceRelaySubscription;
  addListener(eventName: "onClosed", listener: (e: { id: string; reason: string }) => void): VoiceRelaySubscription;
}

export interface RelayLegHandlers {
  event?(event: LiveEvent): void;
  /** How loud the voice is now, 0 to 1. */
  level?(level: number): void;
  closed?(reason: string): void;
  /** It delegated ("já vejo"): the host takes it. Without this, it is told that nothing runs now. */
  delegation?(delegationId: string): void;
}

export interface VoiceLegBase extends HostLeg {
  readonly session: LiveSession | HouseLiveSession | null;
  readonly level: number;
  setMic(on: boolean): void;
  setOutputMuted(muted: boolean): void;
  setRoute(route: CallRoute): void;
  hush(): void;
  close(end: (sessionId: string) => Promise<void>): Promise<void>;
}

/** The server keeps a relay session's ticket for a minute. */
export const RELAY_TICKET_KEPT_MS = 45_000;

/** Builds the `ws://` / `wss://` relay address from the server's HTTP base URL, path and one-use ticket. */
export function relaySocketUrl(serverBaseUrl: string, path: string, ticket: string): string {
  const base = serverBaseUrl.replace(/\/+$/, "").replace(/^http/i, "ws");
  const cleanPath = path.startsWith("/") ? path : `/${path}`;
  return `${base}${cleanPath}?ticket=${encodeURIComponent(ticket)}&early=1`;
}

/**
 * One house voice or Gemini Live session on the phone: the native `VoiceRelay` module owns the microphone
 * capture (hardware AEC), PCM16 playback and binary WebSocket, while this class speaks GPT-Live's JSON
 * dialect so `PhoneAgentCall` and `PhoneRoom` treat it identically to `PhoneLeg` (WebRTC).
 */
export class PhoneRelayLeg implements VoiceLegBase {
  readonly pc = null;
  readonly voiceTrack = null;
  readonly session: HouseLiveSession;
  private started = false;
  private micOn = true;
  private hearing = true;
  private queue: string[] = [];
  private closing: Promise<void> | null = null;
  private opening = true;
  private closedEarly: string | null = null;
  private ended = false;
  private subs: VoiceRelaySubscription[] = [];
  private closeWaiters: (() => void)[] = [];
  private currentLevel = 0;

  private constructor(
    session: HouseLiveSession,
    private readonly native: VoiceRelayNative,
    private readonly handlers: RelayLegHandlers,
  ) {
    this.session = session;
    this.subs.push(
      native.addListener("onEvent", (e) => {
        if (e.id === session.id) this.receive(e.data);
      }),
      native.addListener("onLevel", (e) => {
        if (e.id !== session.id) return;
        this.currentLevel = e.level;
        this.handlers.level?.(e.level);
      }),
      native.addListener("onClosed", (e) => {
        if (e.id === session.id) this.finish(e.reason || "connection_lost");
      }),
    );
  }

  get level() {
    return this.currentLevel;
  }

  static async open(
    session: HouseLiveSession,
    options: {
      native: VoiceRelayNative;
      serverUrl: string;
      cookie?: string;
      route: CallRoute;
      outputMuted?: boolean;
    },
    handlers: RelayLegHandlers,
  ): Promise<PhoneRelayLeg> {
    const leg = new PhoneRelayLeg(session, options.native, handlers);
    try {
      await options.native.open({
        id: session.id,
        url: relaySocketUrl(options.serverUrl, session.path, session.ticket),
        sampleRate: session.sampleRate,
        inputSampleRate: session.inputSampleRate ?? session.sampleRate,
        cookie: options.cookie,
        route: options.route,
        // Keep mic muted until the relay announces `session.started`, matching web `HouseLeg`.
        micMuted: true,
        outputMuted: Boolean(options.outputMuted),
      });
      leg.opening = false;
      if (leg.closedEarly) throw new Error(leg.closedEarly);
      return leg;
    } catch (error) {
      leg.opening = false;
      leg.ended = true;
      leg.detach();
      await options.native.close(session.id).catch(() => {});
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
      this.syncMic();
      for (const q of this.queue.splice(0)) this.native.send(this.session.id, q);
    }
    // The person talks over the voice: flush queued audio at once.
    if (event.type === "session.speech.started") this.native.hush(this.session.id);
    if (event.type === "session.delegation.created") {
      const delegation = event.delegation as { id?: string; target?: string } | undefined;
      const id = delegation?.id;
      if (id && delegation?.target !== "responses" && this.handlers.delegation) this.handlers.delegation(id);
      else if (id && !this.handlers.delegation)
        this.send({
          type: "session.commentary.append",
          delegation_id: id,
          content:
            "Nothing can run during the call. Say briefly that it goes in the meeting's notes and the team picks it up after the call.",
        });
    }
    if (event.type === "session.closed") this.finish(String(event.reason ?? "closed"));
    this.handlers.event?.(event);
  }

  private syncMic() {
    this.native.setMicMuted(this.session.id, !this.started || !this.micOn || !this.hearing);
  }

  private send(event: Record<string, unknown>) {
    const text = JSON.stringify(event);
    if (this.started && !this.ended) this.native.send(this.session.id, text);
    else if (!this.ended) this.queue.push(text);
  }

  hear(on: boolean) {
    this.hearing = on;
    this.syncMic();
    this.send({ type: on ? "session.input_audio.unmute" : "session.input_audio.mute" });
  }

  setMic(on: boolean) {
    this.micOn = on;
    this.syncMic();
  }

  setOutputMuted(muted: boolean) {
    this.native.setOutputMuted(this.session.id, muted);
  }

  setRoute(route: CallRoute) {
    this.native.setRoute(route);
  }

  hush() {
    this.native.hush(this.session.id);
    this.instruct("The person pressed stop. Stop talking now, say nothing about it, and listen.");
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

  private detach() {
    for (const sub of this.subs.splice(0)) sub.remove();
  }

  private finish(reason: string) {
    if (this.ended) return;
    if (this.opening) {
      this.closedEarly = reason || "relay";
      return;
    }
    this.ended = true;
    this.currentLevel = 0;
    this.native.hush(this.session.id);
    for (const done of this.closeWaiters.splice(0)) done();
    this.detach();
    this.handlers.closed?.(reason);
  }

  /** Asks the relay to close (settling credits/usage), waits briefly, then tears down native audio and socket. */
  close(end: (sessionId: string) => Promise<void>) {
    this.closing ??= (async () => {
      if (this.started && !this.ended) {
        this.native.send(this.session.id, JSON.stringify({ type: "session.close" }));
        await new Promise<void>((done) => {
          const timer = setTimeout(done, 3000);
          this.closeWaiters.push(() => {
            clearTimeout(timer);
            done();
          });
        });
      }
      this.finish("ended");
      await this.native.close(this.session.id).catch(() => {});
      await end(this.session.id).catch(() => {});
    })();
    return this.closing;
  }
}

export type PhoneStartExtra = Pick<LiveSessionInput, "sdp" | "transports">;

/**
 * Pure transport negotiation matching web `openVoiceLeg`:
 * asks for `["relay", "webrtc"]` when `native` is available, opening `PhoneRelayLeg` for Gemini Live
 * and the house voice, or delegating to `openWebRtc` when the server answers `{ transport: "offer" }`
 * (GPT-Live) or when `native` is null (older binary).
 */
export async function negotiatePhoneVoiceLeg<W extends VoiceLegBase>(options: {
  start: (extra: PhoneStartExtra) => Promise<LiveSessionStart>;
  openWebRtc: (startOffer: (sdp: string) => Promise<LiveSession>) => Promise<W>;
  handlers: RelayLegHandlers;
  serverUrl: string;
  cookie?: string;
  route: CallRoute;
  outputMuted?: boolean;
  native: VoiceRelayNative | null;
  checkPermission: () => Promise<boolean>;
  now?: () => number;
}): Promise<PhoneRelayLeg | W> {
  const now = options.now ?? Date.now;
  if (options.native) {
    const asked = now();
    let first: LiveSessionStart | null = null;
    try {
      first = await options.start({ transports: ["relay", "webrtc"] });
    } catch (error) {
      // An older self-hosted server from before relay transport requires `sdp` on the first request: fall back to WebRTC.
      const err = error as { status?: number; code?: string } | null;
      if (err?.status === 400 && err?.code === "invalid_request") first = null;
      else throw error;
    }
    if (first?.transport === "relay") {
      const allowed = await options.checkPermission();
      if (!allowed) throw new Error("microphone permission denied");
      // The person took long to allow the microphone: the session's ticket is about to expire.
      if (now() - asked > RELAY_TICKET_KEPT_MS) {
        const refreshed = await options.start({ transports: ["relay", "webrtc"] });
        if (refreshed.transport !== "relay") throw new Error("the session didn't stay on the relay");
        first = refreshed;
      }
      return PhoneRelayLeg.open(
        first,
        {
          native: options.native,
          serverUrl: options.serverUrl,
          cookie: options.cookie,
          route: options.route,
          outputMuted: options.outputMuted,
        },
        options.handlers,
      );
    }
  }
  return options.openWebRtc(async (sdp) => {
    const session = await options.start({ sdp, transports: ["webrtc"] });
    if (session.transport === "relay" || session.transport === "offer" || !("sdp" in session))
      throw new Error("the session didn't open on GPT-Live");
    return session;
  });
}
