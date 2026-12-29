import type { ApiClient } from "../api/client";
import type { LiveCallStageWork } from "../api/types";
import type { RealtimeConnection } from "../realtime/connection";
import { createSignal } from "./keyed-listeners";
import type { LiveEvent } from "./live-leg";

export interface AgentCallOptions {
  api: ApiClient;
  orgId: string;
  agentId: string;
  channelId: string;
  language: string;
  connection?: RealtimeConnection | null;
}

export interface AgentSessionState {
  phase: "connecting" | "live" | "ended" | "failed";
  error: unknown;
  micOn: boolean;
  sessionId: string | null;
  screenOn: boolean;
  stageWork: LiveCallStageWork | null;
  caption: { who: "agent" | "me"; text: string } | null;
  startedAt: number;
}

interface Leg {
  session: { id: string } | null;
  close(end: (id: string) => Promise<void>): Promise<void>;
}

type Words = NonNullable<AgentSessionState["caption"]>;

/** One agent over WebRTC or relay. Each app owns its audio, negotiation and caption history. */
export abstract class AgentSession<Extra, L extends Leg, Options extends AgentCallOptions = AgentCallOptions> {
  protected abstract readonly mic: { getAudioTracks(): { enabled: boolean }[] } | null;
  protected abstract open(): Promise<L | null>;
  protected abstract release(): void;
  protected connected?(): void;
  protected abstract history(words: Words, delta: string): Partial<Extra>;
  protected idle?(): Partial<Extra>;
  protected leg: L | null = null;
  protected state: AgentSessionState & Extra;
  protected done = false;
  private started = false;
  private listeners = createSignal();
  private off?: () => void;
  private timer?: ReturnType<typeof setTimeout>;
  private screens: { on: boolean }[] = [];
  private confirmed = false;
  private stageRevision = 0;

  constructor(
    protected readonly o: Options,
    extra: Extra,
  ) {
    this.state = {
      phase: "connecting",
      error: null,
      micOn: true,
      sessionId: null,
      screenOn: false,
      stageWork: null,
      caption: null,
      startedAt: Date.now(),
      ...extra,
    };
  }
  get channelId() {
    return this.o.channelId;
  }
  get agentId() {
    return this.o.agentId;
  }
  getState = () => this.state;
  subscribe = this.listeners.subscribe;
  protected set(patch: Partial<AgentSessionState> | Partial<Extra>) {
    if (this.done) return;
    this.update(patch);
  }
  private update(patch: Partial<AgentSessionState> | Partial<Extra>) {
    this.state = { ...this.state, ...patch };
    this.listeners.notify();
  }
  private onEvent(e: { type: string; sessionId?: unknown; agentId?: unknown; on?: unknown; work?: unknown }) {
    if (this.done || !this.state.sessionId || e.sessionId !== this.state.sessionId) return;
    if (e.type === "live.screen" && e.agentId === this.agentId) {
      this.screens.length = 0;
      this.confirmed = Boolean(e.on);
      this.set({ screenOn: this.confirmed });
    }
    if (e.type === "live.stage") {
      const work = (e.work as LiveCallStageWork | null | undefined) ?? null;
      if (work && work.agentId !== this.agentId) return;
      this.stageRevision++;
      this.set({ stageWork: work });
    }
  }
  async setScreen(on: boolean) {
    const { sessionId } = this.state;
    if (!sessionId || this.done) return;
    // Acknowledging a toggle supersedes earlier requests. A refusal removes just
    // that intent, exposing the most recent remaining intent or confirmed value.
    const request = { on };
    this.screens.push(request);
    this.set({ screenOn: on });
    try {
      const result = await this.o.api.liveVoice.setSessionScreen(this.o.orgId, sessionId, on);
      const index = this.screens.indexOf(request);
      if (index < 0) return;
      this.screens.splice(0, index + 1);
      this.confirmed = result.screenOn;
    } catch {
      const index = this.screens.indexOf(request);
      if (index < 0) return;
      this.screens.splice(index, 1);
    }
    this.set({ screenOn: this.screens.at(-1)?.on ?? this.confirmed });
  }
  async clearStage() {
    const { sessionId, stageWork } = this.state;
    if (!sessionId || !stageWork || this.done) return;
    const revision = ++this.stageRevision;
    this.set({ stageWork: null });
    try {
      await this.o.api.liveVoice.clearSessionStage(this.o.orgId, sessionId);
    } catch {
      if (revision === this.stageRevision) this.set({ stageWork });
    }
  }

  protected voiceEvent(e: LiveEvent) {
    if (this.done) return;
    if (e.type === "session.started") this.set({ phase: "live", startedAt: Date.now() });
    const who =
      e.type === "session.output_transcript.delta"
        ? "agent"
        : e.type === "session.input_transcript.delta"
          ? "me"
          : null;
    if (!who || !e.delta) return;
    const prev = this.state.caption;
    const text = prev?.who === who ? prev.text + e.delta : e.delta.trimStart();
    const caption = {
      who,
      text: text.length > 220 ? `…${text.slice(-220).replace(/^[\uDC00-\uDFFF]/, "")}` : text,
    } satisfies Words;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.set({ caption: null, ...this.idle?.() }), 4200);
    this.set({ caption, ...this.history(caption, e.delta) });
  }
  toggleMic() {
    this.setMic(!this.state.micOn);
  }
  setMic(on: boolean) {
    if (this.done) return;
    for (const track of this.mic?.getAudioTracks() ?? []) track.enabled = on;
    this.set({ micOn: on });
  }

  private end = (id: string) => this.o.api.liveVoice.endSession(this.o.orgId, id);
  protected sessionStarted(id: string) {
    if (this.done) {
      void this.end(id).catch(() => {});
      throw new Error("call ended");
    }
    this.set({ sessionId: id });
  }
  async start() {
    if (this.started || this.done) return;
    this.started = true;
    try {
      this.off = this.o.connection?.onUserEvent((e) => this.onEvent(e));
      const leg = await this.open();
      if (!leg) return;
      if (this.done) return await leg.close(this.end);
      this.leg = leg;
      if (!this.state.sessionId && leg.session) this.sessionStarted(leg.session.id);
      if (!this.done) this.connected?.();
    } catch (error) {
      if (!this.done) this.finish({ phase: "failed", error });
      if (this.leg) await this.leg.close(this.end);
      else if (this.state.sessionId) await this.end(this.state.sessionId).catch(() => {});
    }
  }
  private finish(patch: Partial<AgentSessionState>) {
    this.done = true;
    this.off?.();
    clearTimeout(this.timer);
    this.release();
    this.update(patch);
  }
  async stop() {
    if (this.done) return;
    this.finish({ phase: "ended" });
    await this.leg?.close(this.end);
  }
}
