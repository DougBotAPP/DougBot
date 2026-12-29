import type { LiveSession } from "../api/types";
import type { HostLeg } from "./live-host";

/** GPT-Live's data channel protocol (ADR doug-0006). Each app owns its audio, channel and timers. */
export type LiveEvent = { type: string; delta?: string; [key: string]: unknown };

export interface LiveLegHandlers {
  event?(event: LiveEvent): void;
  closed?(reason: string): void;
  /** The host takes the work. A call with one agent leaves it to the server on its sideband. */
  delegation?(delegationId: string): void;
}

// OpenAI learns this side's address from its packets, so a slow candidate is not worth a wait.
const ICE_WAIT_MS = 400;
const CLOSE_WAIT_MS = 3000;

const CONTENT_LIMIT = 1800;
const firstWords = (s: string) => s.slice(0, CONTENT_LIMIT).replace(/[\uD800-\uDBFF]$/, "");
const lastWords = (s: string) => s.slice(-CONTENT_LIMIT).replace(/^[\uDC00-\uDFFF]/, "");
const NOTES_ONLY =
  "Nothing can run during the call. Say briefly that it goes in the meeting's notes and the team picks it up after the call.";

function append(kind: "instructions" | "thinking" | "commentary", id: string | null, content: string) {
  return JSON.stringify({ type: `session.${kind}.append`, delegation_id: id, content });
}

export const legMessage = {
  hear: (on: boolean) => JSON.stringify({ type: on ? "session.input_audio.unmute" : "session.input_audio.mute" }),
  instruct: (content: string) => append("instructions", null, firstWords(content)),
  // Catch-up notes keep the most recent words.
  note: (content: string) => append("thinking", null, lastWords(content)),
  commentary: (id: string | null, content: string) => append("commentary", id, firstWords(content)),
  close: JSON.stringify({ type: "session.close" }),
};

/** The original event always reaches the app, even when the server handles a delegation. */
export function readLegMessage(
  data: string,
  hasDelegate: boolean,
): { event: LiveEvent; delegate?: string; reply?: string; closed?: string } | null {
  let event: LiveEvent;
  try {
    event = JSON.parse(data) as LiveEvent;
  } catch {
    return null;
  }
  if (!event || typeof event.type !== "string") return null;
  if (event.type === "session.closed") return { event, closed: String(event.reason ?? "closed") };
  if (event.type !== "session.delegation.created") return { event };
  const delegation = event.delegation as { id?: string; target?: string } | undefined;
  const id = delegation?.id;
  if (!id) return { event };
  if (hasDelegate) return delegation.target === "responses" ? { event } : { event, delegate: id };
  return { event, reply: append("thinking", id, NOTES_ONLY) };
}

/** Waits for the offer's candidates, so one HTTP round trip carries them all (no trickling through the server). */
export function gathered(pc: {
  readonly iceGatheringState: string;
  addEventListener(type: "icegatheringstatechange", cb: () => void): void;
  removeEventListener?(type: "icegatheringstatechange", cb: () => void): void;
}) {
  if (pc.iceGatheringState === "complete") return Promise.resolve();
  return new Promise<void>((done) => {
    const finish = () => {
      clearTimeout(timer);
      pc.removeEventListener?.("icegatheringstatechange", onStateChange);
      done();
    };
    const onStateChange = () => {
      if (pc.iceGatheringState === "complete") finish();
    };
    const timer = setTimeout(finish, ICE_WAIT_MS);
    pc.addEventListener("icegatheringstatechange", onStateChange);
  });
}

/** The shared data channel. Each platform still owns the peer connection and its media tracks. */
export abstract class LiveChannel implements HostLeg {
  abstract readonly channel: { readonly readyState: string; send(text: string): void };
  abstract readonly pc: { close(): void };
  private started = false;
  private queue: string[] = [];
  private closing: Promise<void> | null = null;
  private acknowledge?: () => void;
  private ended = false;
  session: LiveSession | null = null;

  protected constructor(private readonly handlers: LiveLegHandlers) {}

  protected receive(data: string) {
    const message = readLegMessage(data, Boolean(this.handlers.delegation));
    if (!message) return;
    if (message.event.type === "session.started") {
      this.started = true;
      for (const q of this.queue.splice(0)) this.channel.send(q);
    }
    if (message.delegate) this.handlers.delegation?.(message.delegate);
    if (message.reply) this.send(message.reply);
    if (message.closed !== undefined) {
      this.acknowledge?.();
      this.finish(message.closed);
    }
    this.handlers.event?.(message.event);
  }

  protected send(text: string) {
    if (this.started && this.channel.readyState === "open") this.channel.send(text);
    else this.queue.push(text);
  }

  /** Whether the voice hears its input (the others' audio and the people's microphones). */
  hear(on: boolean) {
    this.send(legMessage.hear(on));
  }
  /** A trusted instruction that changes how it speaks now. GPT-Live takes 500 tokens a time. */
  instruct(content: string) {
    this.send(legMessage.instruct(content));
  }
  /** Quiet context: what it missed, said by no one. */
  note(content: string) {
    this.send(legMessage.note(content));
  }
  /** The result of work it delegated, for it to tell in its own words. */
  answer(delegationId: string, content: string) {
    this.send(legMessage.commentary(delegationId, content));
  }
  protected finish(reason: string) {
    if (this.ended) return;
    this.ended = true;
    this.handlers.closed?.(reason);
  }

  /** Asks OpenAI to close it (its final usage comes then), waits a moment, and closes the connection. */
  close(end: (sessionId: string) => Promise<void>) {
    this.closing ??= (async () => {
      if (this.started && this.channel.readyState === "open") {
        await new Promise<void>((done) => {
          const timer = setTimeout(done, CLOSE_WAIT_MS);
          this.acknowledge = () => {
            clearTimeout(timer);
            done();
          };
          this.channel.send(legMessage.close);
        });
        this.acknowledge = undefined;
      }
      this.pc.close();
      this.finish("ended");
      if (this.session) await end(this.session.id).catch(() => {});
    })();
    return this.closing;
  }
}
