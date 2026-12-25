import { describe, expect, test } from "bun:test";
import {
  createGptLiveVoice,
  GPT_LIVE_DEFAULT_MODEL,
  GPT_LIVE_SAMPLE_RATE,
  type GptLiveSocketLike,
} from "../src/gpt-live-voice";

function pcmFrame(amplitude: number, ms = 100): string {
  const samples = Math.floor((GPT_LIVE_SAMPLE_RATE * ms) / 1000);
  const buf = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) {
    const v = Math.round(amplitude * Math.sin((2 * Math.PI * 440 * i) / GPT_LIVE_SAMPLE_RATE));
    buf.writeInt16LE(v, i * 2);
  }
  return buf.toString("base64");
}

class FakeLiveSocket implements GptLiveSocketLike {
  readyState = 0;
  readonly sent: Array<Record<string, unknown>> = [];
  closed = false;
  private listeners = new Map<string, Set<(ev: unknown) => void>>();

  addEventListener(type: "open" | "message" | "error" | "close", listener: (ev: unknown) => void) {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  emit(type: "open" | "message" | "error" | "close", ev: unknown = {}) {
    for (const fn of this.listeners.get(type) ?? []) fn(ev);
  }

  send(data: string) {
    const parsed = JSON.parse(data) as Record<string, unknown>;
    this.sent.push(parsed);
    if (parsed.type === "session.start") {
      queueMicrotask(() => {
        this.emit("message", {
          data: JSON.stringify({
            type: "session.started",
            session: { id: "live_test_1", model: GPT_LIVE_DEFAULT_MODEL },
          }),
        });
      });
    } else if (parsed.type === "session.instructions.append") {
      queueMicrotask(() => {
        // Leading silence frame (skipped), 2 active voiced frames, then 7 trailing silence frames to end turn.
        const frames = [pcmFrame(0), pcmFrame(4000), pcmFrame(3800), ...Array.from({ length: 8 }, () => pcmFrame(0))];
        for (const delta of frames) {
          if (this.closed) break;
          this.emit("message", { data: JSON.stringify({ type: "session.output_audio.delta", delta }) });
        }
      });
    }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.readyState = 3;
    this.emit("close", {});
  }
}

describe("createGptLiveVoice (gpt-live-1.2)", () => {
  test("starts a gpt-live-1.2 session with low speech_eagerness, streams PCM, and reuses warm socket across turns", async () => {
    const sockets: FakeLiveSocket[] = [];
    const seenAuth: string[] = [];
    const voice = createGptLiveVoice("sk-test-key", {
      createSocket: (_url, headers) => {
        seenAuth.push(headers.Authorization ?? "");
        const sock = new FakeLiveSocket();
        sockets.push(sock);
        queueMicrotask(() => {
          sock.readyState = 1;
          sock.emit("open");
        });
        return sock;
      },
    });

    const first = await voice.speakPcm({
      sessionKey: "meeting-1",
      voice: "tempo",
      language: "pt",
      text: "Oi pessoal, tudo bem?",
    });
    expect(seenAuth).toEqual(["Bearer sk-test-key"]);
    expect(sockets).toHaveLength(1);
    expect(first.model).toBe("gpt-live-1.2");
    expect(first.voice).toBe("tempo");
    // 2 voiced 100 ms frames + 2 natural tail frames = 400 ms = 19,200 bytes
    expect(first.pcm.byteLength).toBe(4 * 4800);
    expect(first.durationMs).toBe(400);

    const startMsg = sockets[0]!.sent.find((m) => m.type === "session.start") as {
      session: { model: string; speech_eagerness: string; audio: { output: { voice: string } } };
    };
    expect(startMsg.session.model).toBe("gpt-live-1.2");
    expect(startMsg.session.speech_eagerness).toBe("low");
    expect(startMsg.session.audio.output.voice).toBe("tempo");

    // Second turn reuses the warm pooled socket without another session.start handshake!
    const chunks: Uint8Array[] = [];
    for await (const c of voice.speakStream({
      sessionKey: "meeting-1",
      voice: "tempo",
      language: "pt",
      text: "Já trouxe os dados do faturamento.",
    })) {
      chunks.push(c);
    }
    expect(sockets).toHaveLength(1);
    expect(chunks.length).toBe(4);
    expect(sockets[0]!.sent.filter((m) => m.type === "session.instructions.append")).toHaveLength(2);

    voice.closeSession("meeting-1");
    expect(sockets[0]!.closed).toBe(true);
  });

  test("aborting mid-utterance destroys the socket so leftover audio never leaks into the next turn", async () => {
    const sockets: FakeLiveSocket[] = [];
    const voice = createGptLiveVoice("sk-test-key", {
      createSocket: () => {
        const sock = new FakeLiveSocket();
        // Hold audio indefinitely until aborted.
        sock.send = (data: string) => {
          const parsed = JSON.parse(data) as Record<string, unknown>;
          sock.sent.push(parsed);
          if (parsed.type === "session.start") {
            queueMicrotask(() =>
              sock.emit("message", { data: JSON.stringify({ type: "session.started", session: { id: "live_2" } }) }),
            );
          }
        };
        sockets.push(sock);
        queueMicrotask(() => {
          sock.readyState = 1;
          sock.emit("open");
        });
        return sock;
      },
    });

    const ac = new AbortController();
    setTimeout(() => ac.abort(), 30);
    const out = await voice.speakPcm({
      sessionKey: "meeting-abort",
      text: "Falando algo longo...",
      signal: ac.signal,
    });
    expect(out.pcm.byteLength).toBe(0);
    expect(sockets[0]!.closed).toBe(true);
  });
});
