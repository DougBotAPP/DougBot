export type LocalInput = (input: {
  sessionId: string;
  operation: "start" | "audio" | "stop";
  app?: string;
  pcm?: string;
}) => Promise<
  true | null | { kind: "click" | "hover" | "failed" | "talk" | "partial" | "utterance" | "handled"; text: string }
>;

/** Exactly one route owns microphone frames. A stalled stream must never skip a correction. */
export class LocalMicrophone {
  private route?: {
    input: LocalInput;
    active: boolean;
    queue?: ArrayBuffer[];
    backlog?: number;
    inFlight: number;
    fail: () => void;
    timer?: ReturnType<typeof setTimeout>;
  };
  constructor(
    private id: string,
    private send: (type: string, content: string) => void,
    private caption: (words: string, local?: boolean) => void,
    private replay?: (frame: ArrayBuffer) => void,
    private deviceOnly = false,
  ) {}
  get routing() {
    return !!this.route;
  }
  stop(failed = false) {
    const route = this.route;
    if (!route) return;
    this.route = undefined;
    clearTimeout(route.timer);
    void route.input({ sessionId: this.id, operation: "stop" }).catch(() => {});
    if (!this.deviceOnly) this.send("session.pointer.local", "");
    if (failed) route.fail();
  }
  start(app: string, input: LocalInput, fail: () => void, preserveOnset = false) {
    this.stop();
    const route: NonNullable<typeof this.route> = {
      input,
      active: false,
      inFlight: 0,
      fail,
      ...(preserveOnset ? { queue: [] } : {}),
    };
    this.route = route;
    void input({ sessionId: this.id, operation: "start", app })
      .then((result) => {
        if (this.route !== route) return;
        // An installation without the optional recognizer keeps the approval flow.
        if (result === null) {
          if (this.deviceOnly) return this.stop(true);
          this.route = undefined;
          for (const frame of route.queue ?? []) this.replay?.(frame);
          return;
        }
        if (result !== true) return this.stop(true);
        route.timer = setTimeout(() => {
          if (this.route === route) this.stop(true);
        }, 3000);
        if (this.deviceOnly) this.acknowledge(true);
        else this.send("session.pointer.local", app);
      })
      .catch(() => {
        if (this.route === route) this.stop(true);
      });
  }
  acknowledge(active: boolean) {
    if (!this.route?.timer) return;
    if (!active) return this.stop(true);
    clearTimeout(this.route.timer);
    this.route.timer = undefined;
    this.route.active = true;
    this.route.backlog = (this.route.queue?.length ?? 0) + 8;
    this.drain();
  }
  frame(data: ArrayBuffer) {
    const route = this.route;
    if (!route) return false;
    if (route.queue) {
      // On-device speech preparation and the relay handshake run in parallel with
      // the first sentence. Preserve its onset, and never replay a partial turn.
      if (data.byteLength !== 960 || route.queue.length >= (route.active ? Math.max(8, route.backlog ?? 0) : 320))
        this.stop(true);
      else {
        route.queue.push(data);
        this.drain();
      }
      return true;
    }
    if (!route.active) return true;
    if (data.byteLength !== 960 || route.inFlight >= 8) {
      this.stop(true);
      return true;
    }
    this.deliver(data);
    return true;
  }
  private drain() {
    const route = this.route;
    if (!route?.active || !route.queue?.length || route.inFlight) return;
    const frame = route.queue.shift();
    route.backlog = Math.min(route.backlog ?? 8, route.queue.length + 8);
    if (frame) this.deliver(frame);
  }
  private deliver(data: ArrayBuffer) {
    const route = this.route;
    if (!route) return;
    route.inFlight++;
    const pcm = btoa(String.fromCharCode(...new Uint8Array(data)));
    void route
      .input({ sessionId: this.id, operation: "audio", pcm })
      .then((result) => {
        if (this.route !== route) return;
        route.inFlight--;
        if (!result) return this.stop(true);
        this.drain();
        if (result === true) return;
        if (result.kind === "partial" || result.kind === "handled" || result.kind === "utterance") {
          this.caption(result.text, true);
          if (result.kind === "utterance") this.send("session.pointer.utterance", result.text);
          else if (result.kind === "handled") this.send("session.pointer.activity", "");
          return;
        }
        this.caption(result.text);
        if (result.kind === "talk") this.send("session.pointer.talk", result.text);
        else this.send("session.pointer.feedback", result.kind);
      })
      .catch(() => {
        if (this.route === route) this.stop(true);
      });
  }
}
