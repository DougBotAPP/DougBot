export type LocalInput = (input: {
  sessionId: string;
  operation: "start" | "audio" | "stop";
  app?: string;
  pcm?: string;
}) => Promise<true | null | { kind: "click" | "hover" | "failed" | "talk"; text: string }>;

/** Exactly one route owns microphone frames. A stalled stream must never skip a correction. */
export class LocalMicrophone {
  private route?: {
    input: LocalInput;
    active: boolean;
    inFlight: number;
    fail: () => void;
    timer?: ReturnType<typeof setTimeout>;
  };
  constructor(
    private id: string,
    private send: (type: string, content: string) => void,
    private caption: (words: string) => void,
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
    this.send("session.pointer.local", "");
    if (failed) route.fail();
  }
  start(app: string, input: LocalInput, fail: () => void) {
    this.stop();
    const route: NonNullable<typeof this.route> = { input, active: false, inFlight: 0, fail };
    this.route = route;
    void input({ sessionId: this.id, operation: "start", app })
      .then((result) => {
        if (this.route !== route) return;
        // An installation without the optional recognizer keeps the approval flow.
        if (result === null) {
          this.route = undefined;
          return;
        }
        if (result !== true) return this.stop(true);
        route.timer = setTimeout(() => {
          if (this.route === route) this.stop(true);
        }, 3000);
        this.send("session.pointer.local", app);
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
  }
  frame(data: ArrayBuffer) {
    const route = this.route;
    if (!route) return false;
    if (!route.active) return true;
    if (data.byteLength !== 960 || route.inFlight >= 8) {
      this.stop(true);
      return true;
    }
    route.inFlight++;
    const pcm = btoa(String.fromCharCode(...new Uint8Array(data)));
    void route
      .input({ sessionId: this.id, operation: "audio", pcm })
      .then((result) => {
        if (this.route !== route) return;
        route.inFlight--;
        if (!result) return this.stop(true);
        if (result === true) return;
        this.caption(result.text);
        if (result.kind === "talk") this.send("session.pointer.talk", result.text);
        else this.send("session.pointer.feedback", result.kind);
      })
      .catch(() => {
        if (this.route === route) this.stop(true);
      });
    return true;
  }
}
