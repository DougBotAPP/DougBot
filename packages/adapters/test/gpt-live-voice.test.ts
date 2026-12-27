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
        // Leading silence frame (skipped), 2 active voiced frames, 2 natural tail frames, then explicit provider completion.
        const frames = [pcmFrame(0), pcmFrame(4000), pcmFrame(3800), pcmFrame(0), pcmFrame(0)];
        for (const delta of frames) {
          if (this.closed) break;
          this.emit("message", { data: JSON.stringify({ type: "session.output_audio.delta", delta }) });
        }
        if (!this.closed) {
          this.emit("message", { data: JSON.stringify({ type: "session.speech.ended" }) });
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

  test("preserves 800 ms inter-sentence pause without truncating speech (Opus M4)", async () => {
    const voice = createGptLiveVoice("sk-test-key", {
      createSocket: () => {
        const sock = new FakeLiveSocket();
        sock.send = (data: string) => {
          const parsed = JSON.parse(data) as Record<string, unknown>;
          sock.sent.push(parsed);
          if (parsed.type === "session.start") {
            queueMicrotask(() => sock.emit("message", { data: JSON.stringify({ type: "session.started" }) }));
          } else if (parsed.type === "session.instructions.append") {
            queueMicrotask(() => {
              // First sentence (2 voiced) -> 800 ms pause (8 silent) -> second sentence (2 voiced) -> speech.ended
              const frames = [
                pcmFrame(4000),
                pcmFrame(3900),
                ...Array.from({ length: 8 }, () => pcmFrame(0)),
                pcmFrame(4200),
                pcmFrame(4100),
                pcmFrame(0),
              ];
              for (const delta of frames) {
                sock.emit("message", { data: JSON.stringify({ type: "session.output_audio.delta", delta }) });
              }
              sock.emit("message", { data: JSON.stringify({ type: "session.speech.ended" }) });
            });
          }
        };
        queueMicrotask(() => {
          sock.readyState = 1;
          sock.emit("open");
        });
        return sock;
      },
    });
    const out = await voice.speakPcm({ sessionKey: "meeting-pause", text: "Frase um. Frase dois." });
    // 2 voiced + 2 tail + 2 voiced + 1 tail = 7 frames (both sentences preserved!)
    expect(out.pcm.byteLength).toBe(7 * 4800);
    voice.closeAll();
  });

  test("early iterator return destroys socket so stale audio never leaks into next turn (Astra H4 / Opus M5)", async () => {
    const sockets: FakeLiveSocket[] = [];
    const voice = createGptLiveVoice("sk-test-key", {
      createSocket: () => {
        const sock = new FakeLiveSocket();
        sock.send = (data: string) => {
          const parsed = JSON.parse(data) as Record<string, unknown>;
          sock.sent.push(parsed);
          if (parsed.type === "session.start") {
            queueMicrotask(() => sock.emit("message", { data: JSON.stringify({ type: "session.started" }) }));
          } else if (parsed.type === "session.instructions.append") {
            queueMicrotask(() => {
              sock.emit("message", {
                data: JSON.stringify({ type: "session.output_audio.delta", delta: pcmFrame(4000) }),
              });
              // Second frame arrives late without session.speech.ended
              setTimeout(() => {
                if (!sock.closed) {
                  sock.emit("message", {
                    data: JSON.stringify({ type: "session.output_audio.delta", delta: pcmFrame(3000) }),
                  });
                }
              }, 30);
            });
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

    const iter = voice.speakStream({ sessionKey: "meeting-early", text: "Primeira fala" })[Symbol.asyncIterator]();
    const first = await iter.next();
    expect(first.done).toBe(false);
    // Caller breaks out early (without aborting signal) -> socket MUST be destroyed, never returned to idle pool!
    await iter.return?.();
    expect(sockets[0]!.closed).toBe(true);
    voice.closeAll();
  });

  test("abort during handshake destroys socket without sending prompt (Opus M3) and warmSession awaits connecting socket (Opus M6)", async () => {
    const sockets: FakeLiveSocket[] = [];
    const voice = createGptLiveVoice("sk-test-key", {
      createSocket: () => {
        const sock = new FakeLiveSocket();
        const origSend = sock.send.bind(sock);
        sock.send = (data: string) => {
          const parsed = JSON.parse(data) as Record<string, unknown>;
          if (parsed.type === "session.start") {
            sock.sent.push(parsed);
            setTimeout(() => {
              if (!sock.closed) sock.emit("message", { data: JSON.stringify({ type: "session.started" }) });
            }, 35);
            return;
          }
          origSend(data);
        };
        sockets.push(sock);
        setTimeout(() => {
          if (!sock.closed) {
            sock.readyState = 1;
            sock.emit("open");
          }
        }, 15);
        return sock;
      },
    });

    // 1. Abort while handshake is still in progress: zero instructions sent and socket destroyed.
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 20);
    const out = await voice.speakPcm({ sessionKey: "meeting-hs-abort", text: "Nunca enviar", signal: ac.signal });
    expect(out.pcm.byteLength).toBe(0);
    expect(sockets[0]!.closed).toBe(true);
    expect(sockets[0]!.sent.some((m) => m.type === "session.instructions.append")).toBe(false);

    // 2. warmSession followed immediately by speakStream awaits the connecting warm socket (only 1 socket opened!).
    voice.warmSession!({ sessionKey: "meeting-warm", voice: "tempo", language: "pt" });
    const countAfterWarm = sockets.length;
    const warmOut = await voice.speakPcm({
      sessionKey: "meeting-warm",
      voice: "tempo",
      language: "pt",
      text: "Oi imediato!",
    });
    expect(sockets.length).toBe(countAfterWarm);
    expect(warmOut.pcm.byteLength).toBeGreaterThan(0);
    voice.closeAll();
    expect(sockets.every((s) => s.closed)).toBe(true);
  });
});
