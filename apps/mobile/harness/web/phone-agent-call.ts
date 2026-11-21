/**
 * The screen harness's call with an agent (harness/README.md): already live, 42 seconds in, listening to the person's
 * last words, so the call screen draws as the mockups' `voz` with no microphone, WebRTC or voice engine. Only the
 * harness on the web gets it (metro.config.js); the app's own is `src/features/call/phone-agent-call.ts`.
 */
type CallRoute = "earpiece" | "speaker";

export interface PhoneAgentCallState {
  phase: "connecting" | "live" | "ended" | "failed";
  error: unknown;
  micOn: boolean;
  route: CallRoute;
  caption: { who: "agent" | "me"; text: string } | null;
  level: number;
  startedAt: number;
}

export class PhoneAgentCall {
  private state: PhoneAgentCallState = {
    phase: "live",
    error: null,
    micOn: true,
    route: "earpiece",
    caption: { who: "me", text: "Passa o ajuste do logo pra Rosa e me lembra amanhã de ver o reels." },
    level: 0.9,
    startedAt: Date.now() - 42_000,
  };
  private listeners = new Set<() => void>();

  constructor(private readonly o: { agentId: string; channelId: string }) {}

  get agentId() {
    return this.o.agentId;
  }
  get channelId() {
    return this.o.channelId;
  }

  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  };

  getState = () => this.state;

  private set(patch: Partial<PhoneAgentCallState>) {
    this.state = { ...this.state, ...patch };
    for (const fn of this.listeners) fn();
  }

  async start() {}

  toggleMic() {
    this.set({ micOn: !this.state.micOn });
  }

  setRoute(route: CallRoute) {
    this.set({ route });
  }

  async stop() {
    this.set({ phase: "ended" });
  }
}
