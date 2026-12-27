/**
 * Full-duplex GPT-Live 1.2 voice adapter over OpenAI's primary Live Sessions WebSocket
 * (`wss://api.openai.com/v1/live/sessions`, `session.start` -> `session.started`, raw 24 kHz mono PCM16).
 *
 * Keeps a warm session per meeting `(sessionKey, voice)` so follow-up utterances skip the connection
 * handshake and stream PCM straight into the meeting worker without ffmpeg transcoding. Closes idle
 * sockets promptly so billing stops when the call goes quiet, and aborts cleanly on barge-in.
 */

export const GPT_LIVE_DEFAULT_MODEL = "gpt-live-1.2";
export const GPT_LIVE_WS_URL = "wss://api.openai.com/v1/live/sessions";
export const GPT_LIVE_SAMPLE_RATE = 24_000;
/** 100 ms of 24 kHz mono 16-bit PCM = 4,800 bytes. */
const FRAME_BYTES = (GPT_LIVE_SAMPLE_RATE / 10) * 2;
const SILENCE_FRAME_B64 = Buffer.alloc(FRAME_BYTES).toString("base64");
const SILENCE_FRAME_MSG = JSON.stringify({ type: "session.input_audio.append", audio: SILENCE_FRAME_B64 });
const SESSION_CLOSE_MSG = JSON.stringify({ type: "session.close" });
const IS_LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;
/** RMS threshold separating active speech from GPT-Live's continuous full-duplex silence floor. */
const SPEECH_RMS_THRESHOLD = 120;
/** Consecutive silent 100 ms output frames after speech before the silence fallback completes an utterance (1.6 s). */
const END_SILENCE_FRAMES = 16;
/** Close idle pooled WebSockets so OpenAI standby billing never lingers after a quiet spell. */
const IDLE_CLOSE_MS = 45_000;
/** Maximum time to wait for session.started or first speech frame before failing over. */
const CONNECT_TIMEOUT_MS = 10_000;
const FIRST_AUDIO_TIMEOUT_MS = 12_000;
const MAX_UTTERANCE_MS = 45_000;

export const GPT_LIVE_VOICES = [
  "marin",
  "cedar",
  "bossa",
  "tempo",
  "gleam",
  "meridian",
  "delta",
  "cinder",
  "vesper",
  "willow",
  "stone",
  "quartz",
  "ripple",
  "beacon",
  "nuri",
  "juni",
  "flitz",
  "brise",
  "sillage",
  "nira",
  "harema",
  "shida",
  "noeul",
] as const;

const GPT_LIVE_VOICE_SET: ReadonlySet<string> = new Set(GPT_LIVE_VOICES);

export const isGptLiveVoiceId = (v: unknown): v is string => typeof v === "string" && GPT_LIVE_VOICE_SET.has(v);

export interface GptLiveSpeakInput {
  /** Reuse a warm WebSocket across turns in the same meeting session. */
  sessionKey?: string;
  /** GPT-Live voice name (e.g. "tempo", "bossa", "marin", "cedar"). Defaults to "tempo" for PT / "cedar" for EN. */
  voice?: string;
  text: string;
  language?: "pt" | "en";
  signal?: AbortSignal;
}

export interface GptLiveVoice {
  readonly id: "gpt-live";
  readonly model: string;
  /** Streams raw 24 kHz mono PCM16LE chunks in real time as GPT-Live 1.2 generates them. */
  speakStream(input: GptLiveSpeakInput): AsyncIterable<Uint8Array>;
  /** Generates a complete 24 kHz mono PCM16LE buffer (ideal for cached phrases). */
  speakPcm(input: GptLiveSpeakInput): Promise<{ pcm: Uint8Array; model: string; voice: string; durationMs: number }>;
  /** Pre-warms a pooled WebSocket for `sessionKey` while the LLM thinks so first audio starts ~350 ms after text arrives. */
  warmSession?(input: { sessionKey: string; voice?: string; language?: "pt" | "en" }): void;
  /** Closes any pooled WebSocket for `sessionKey` (called on meeting leave/silence/barge-in). */
  closeSession(sessionKey: string): void;
  /** True while at least one utterance is actively streaming on this voice pool (for idle-first LRU eviction). */
  hasActive?(): boolean;
  closeAll(): void;
}

export interface GptLiveSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "open" | "message" | "error" | "close", listener: (ev: unknown) => void): void;
  removeEventListener?(type: "open" | "message" | "error" | "close", listener: (ev: unknown) => void): void;
}

export type GptLiveSocketFactory = (url: string, headers: Record<string, string>) => GptLiveSocketLike;

const defaultSocketFactory: GptLiveSocketFactory = (url, headers) =>
  new WebSocket(url, { headers } as unknown as string[]) as unknown as GptLiveSocketLike;

function pcmRms(buf: Uint8Array): number {
  const samples = buf.byteLength >> 1;
  if (samples === 0) return 0;
  let sum = 0;
  if (IS_LITTLE_ENDIAN && (buf.byteOffset & 1) === 0) {
    const pcm = new Int16Array(buf.buffer, buf.byteOffset, samples);
    for (let i = 0; i < samples; i++) {
      const s = pcm[i] ?? 0;
      sum += s * s;
    }
  } else {
    const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    for (let i = 0; i < samples; i++) {
      const s = view.getInt16(i * 2, true);
      sum += s * s;
    }
  }
  return Math.sqrt(sum / samples);
}

function defaultVoiceForLanguage(language?: "pt" | "en"): string {
  return language === "en" ? "cedar" : "tempo";
}

function systemPromptFor(language?: "pt" | "en"): string {
  if (language === "en") {
    return [
      "You are Doug, a natural, warm human-sounding teammate speaking in a live video meeting.",
      "Stay completely silent until you receive a `session.instructions.append` message.",
      "Whenever you receive text inside [SPEAK]...[/SPEAK], speak that exact message aloud immediately with natural human cadence, warmth, and pacing, without adding extra commentary, then return to silence.",
    ].join(" ");
  }
  return [
    "Você é o Doug, um assistente brasileiro super natural, humano, simpático e confiante participando de uma reunião de vídeo.",
    "Fique em silêncio absoluto até receber uma instrução `session.instructions.append`.",
    "Sempre que receber um texto entre [FALAR]...[/FALAR], fale exatamente aquele conteúdo em voz alta imediatamente em português do Brasil natural, com ritmo de conversa humana e entonação expressiva, sem inventar frases extras, e depois volte ao silêncio.",
  ].join(" ");
}

function turnPromptFor(text: string, language?: "pt" | "en"): string {
  if (language === "en") return `Speak aloud naturally now:\n[SPEAK]${text}[/SPEAK]`;
  return `Fale em voz alta agora de forma natural e humana:\n[FALAR]${text}[/FALAR]`;
}

interface PooledConnection {
  key: string;
  sessionKey?: string;
  voice: string;
  language: "pt" | "en";
  ws: GptLiveSocketLike;
  ready: Promise<void>;
  openedAt: number;
  busy: boolean;
  closed: boolean;
  idleTimer: ReturnType<typeof setTimeout> | null;
  onMessage: ((parsed: Record<string, unknown>) => void) | null;
  onClose: ((reason: string) => void) | null;
}

export function createGptLiveVoice(
  apiKey: string,
  options: {
    model?: string;
    url?: string;
    createSocket?: GptLiveSocketFactory;
    idleCloseMs?: number;
    onClosed?: (info: { sessionKey?: string; openMs: number }) => void;
  } = {},
): GptLiveVoice {
  const model = options.model ?? GPT_LIVE_DEFAULT_MODEL;
  const url = options.url ?? GPT_LIVE_WS_URL;
  const makeSocket = options.createSocket ?? defaultSocketFactory;
  const idleCloseMs = options.idleCloseMs ?? IDLE_CLOSE_MS;
  const pool = new Map<string, PooledConnection>();
  /** Tracks every open connection (even replaced/orphaned ones) so closeSession/closeAll never leak a paid socket. */
  const allConns = new Set<PooledConnection>();

  function markClosed(conn: PooledConnection) {
    if (conn.closed) return;
    conn.closed = true;
    allConns.delete(conn);
    if (conn.idleTimer) {
      clearTimeout(conn.idleTimer);
      conn.idleTimer = null;
    }
    if (pool.get(conn.key) === conn) pool.delete(conn.key);
    options.onClosed?.({ sessionKey: conn.sessionKey, openMs: Math.max(0, Date.now() - conn.openedAt) });
  }

  function destroy(conn: PooledConnection) {
    if (conn.closed) return;
    markClosed(conn);
    try {
      if (conn.ws.readyState === 1) conn.ws.send(SESSION_CLOSE_MSG);
    } catch {}
    try {
      conn.ws.close();
    } catch {}
  }

  function armIdle(conn: PooledConnection) {
    if (conn.idleTimer) clearTimeout(conn.idleTimer);
    if (conn.closed || conn.busy) return;
    if (idleCloseMs <= 0) {
      destroy(conn);
      return;
    }
    conn.idleTimer = setTimeout(() => destroy(conn), idleCloseMs);
    conn.idleTimer.unref?.();
  }

  function openConnection(
    poolKey: string,
    voice: string,
    language: "pt" | "en",
    sessionKey?: string,
  ): PooledConnection {
    const ws = makeSocket(url, { Authorization: `Bearer ${apiKey}` });
    let resolveReady!: () => void;
    let rejectReady!: (err: Error) => void;
    const ready = new Promise<void>((res, rej) => {
      resolveReady = res;
      rejectReady = rej;
    });
    // Prevent unhandled rejection if caller aborts before awaiting ready.
    void ready.catch(() => {});

    const conn: PooledConnection = {
      key: poolKey,
      sessionKey,
      voice,
      language,
      ws,
      ready,
      openedAt: Date.now(),
      busy: false,
      closed: false,
      idleTimer: null,
      onMessage: null,
      onClose: null,
    };
    allConns.add(conn);

    let started = false;
    const startTimer = setTimeout(() => {
      if (!started) {
        rejectReady(new Error("GPT-Live session start timed out"));
        destroy(conn);
      }
    }, CONNECT_TIMEOUT_MS);
    startTimer.unref?.();

    ws.addEventListener("open", () => {
      try {
        ws.send(
          JSON.stringify({
            type: "session.start",
            session: {
              model,
              instructions: systemPromptFor(language),
              audio: {
                format: { type: "audio/pcm", rate: GPT_LIVE_SAMPLE_RATE },
                output: { voice },
              },
              speech_eagerness: "low",
              delegation: { type: "client" },
            },
          }),
        );
      } catch (err) {
        clearTimeout(startTimer);
        rejectReady(err instanceof Error ? err : new Error(String(err)));
        destroy(conn);
      }
    });

    ws.addEventListener("message", (ev) => {
      const raw = (ev as { data?: unknown })?.data;
      if (typeof raw !== "string") return;
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(raw) as Record<string, unknown>;
      } catch {
        return;
      }
      if (!started) {
        if (parsed.type === "session.started") {
          started = true;
          clearTimeout(startTimer);
          resolveReady();
          return;
        }
        if (parsed.type === "error") {
          clearTimeout(startTimer);
          const msg = (parsed.error as { message?: string } | undefined)?.message ?? "GPT-Live session refused";
          rejectReady(new Error(msg));
          destroy(conn);
          return;
        }
      }
      conn.onMessage?.(parsed);
    });

    ws.addEventListener("error", () => {
      clearTimeout(startTimer);
      if (!started) rejectReady(new Error("GPT-Live WebSocket error"));
      conn.onClose?.("error");
      destroy(conn);
    });

    ws.addEventListener("close", () => {
      clearTimeout(startTimer);
      if (!started) rejectReady(new Error("GPT-Live WebSocket closed before session.started"));
      markClosed(conn);
      conn.onClose?.("closed");
    });

    return conn;
  }

  async function acquire(sessionKey: string | undefined, voice: string, language: "pt" | "en") {
    const key = sessionKey ? `${sessionKey}|${voice}|${language}` : `ephemeral|${Math.random()}`;
    const existing = sessionKey ? pool.get(key) : undefined;
    // Reuse both open AND still-connecting warm sockets so a quick line after warmSession never opens a 2nd paid socket.
    if (existing && !existing.closed && !existing.busy && existing.ws.readyState <= 1) {
      if (existing.idleTimer) {
        clearTimeout(existing.idleTimer);
        existing.idleTimer = null;
      }
      existing.busy = true;
      try {
        await existing.ready;
        if (!existing.closed && existing.ws.readyState === 1) {
          return { conn: existing, pooled: true };
        }
      } catch {}
      existing.busy = false;
      destroy(existing);
    }
    const conn = openConnection(key, voice, language, sessionKey);
    conn.busy = true;
    if (sessionKey) pool.set(key, conn);
    try {
      await conn.ready;
      return { conn, pooled: Boolean(sessionKey) };
    } catch (err) {
      conn.busy = false;
      destroy(conn);
      throw err;
    }
  }

  async function* streamOnce(
    input: GptLiveSpeakInput,
    voice: string,
    language: "pt" | "en",
  ): AsyncGenerator<Uint8Array> {
    if (input.signal?.aborted) return;
    const { conn, pooled } = await acquire(input.sessionKey, voice, language);
    // Abort arrived during handshake: never send the prompt or leak a busy connection.
    if (input.signal?.aborted) {
      conn.busy = false;
      destroy(conn);
      return;
    }

    const queue: Array<Uint8Array | null> = [];
    let queueHead = 0;
    let wake: (() => void) | null = null;
    let finished = false;
    let completedNormally = false;
    let streamError: Error | null = null;
    let aborted = false;
    let spokenStarted = false;
    let silentFrames = 0;

    const push = (chunk: Uint8Array | null) => {
      queue.push(chunk);
      const fn = wake;
      wake = null;
      fn?.();
    };
    const end = (err?: Error, normal = false) => {
      if (finished) return;
      finished = true;
      if (normal && !err && !aborted) completedNormally = true;
      if (err) streamError = err;
      push(null);
    };

    // Keep full-duplex input clock alive while waiting/streaming so GPT-Live emits output frames promptly.
    const keepalive = setInterval(() => {
      if (!finished && !conn.closed && conn.ws.readyState === 1) {
        try {
          conn.ws.send(SILENCE_FRAME_MSG);
        } catch {}
      }
    }, 100);
    keepalive.unref?.();

    const firstTimer = setTimeout(() => {
      if (!spokenStarted) end(new Error("GPT-Live timed out waiting for speech audio"));
    }, FIRST_AUDIO_TIMEOUT_MS);
    firstTimer.unref?.();

    const maxTimer = setTimeout(() => {
      end();
    }, MAX_UTTERANCE_MS);
    maxTimer.unref?.();

    const onAbort = () => {
      aborted = true;
      end();
    };
    input.signal?.addEventListener("abort", onAbort, { once: true });

    conn.onMessage = (parsed) => {
      if (finished) return;
      const type = String(parsed.type ?? "");
      if (type === "error") {
        const msg = (parsed.error as { message?: string } | undefined)?.message ?? "GPT-Live error";
        end(new Error(msg));
        return;
      }
      if (type === "session.speech.ended" || type === "session.output.done") {
        if (spokenStarted) end(undefined, true);
        return;
      }
      if (type === "session.output_audio.delta" && typeof parsed.delta === "string") {
        const bytes = Buffer.from(parsed.delta, "base64");
        const rms = pcmRms(bytes);
        if (rms >= SPEECH_RMS_THRESHOLD) {
          if (!spokenStarted) {
            spokenStarted = true;
            clearTimeout(firstTimer);
          }
          silentFrames = 0;
          push(bytes);
        } else if (spokenStarted) {
          silentFrames += 1;
          // Emit a brief natural tail (200 ms) so word endings aren't clipped, then complete cleanly after sustained silence.
          if (silentFrames <= 2) push(bytes);
          if (silentFrames >= END_SILENCE_FRAMES) end(undefined, true);
        }
      }
    };

    conn.onClose = (reason) => {
      if (!spokenStarted) end(new Error(`GPT-Live closed (${reason}) before audio`));
      else end();
    };

    try {
      conn.ws.send(
        JSON.stringify({
          type: "session.instructions.append",
          delegation_id: null,
          content: turnPromptFor(input.text, language),
        }),
      );

      for (;;) {
        while (queueHead < queue.length) {
          const item = queue[queueHead];
          queue[queueHead++] = null;
          if (queueHead === queue.length) {
            queue.length = 0;
            queueHead = 0;
          } else if (queueHead >= 256 && queueHead * 2 >= queue.length) {
            queue.splice(0, queueHead);
            queueHead = 0;
          }
          if (item == null) {
            if (streamError && !aborted) throw streamError;
            return;
          }
          yield item;
        }
        if (finished) {
          if (streamError && !aborted) throw streamError;
          return;
        }
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }
    } finally {
      clearInterval(keepalive);
      clearTimeout(firstTimer);
      clearTimeout(maxTimer);
      input.signal?.removeEventListener("abort", onAbort);
      conn.onMessage = null;
      conn.onClose = null;
      conn.busy = false;
      // Reuse only connections that reached a verified normal provider completion; early return, maxTimer cutoff,
      // abort, or error destroy the socket so stale frames never contaminate the next turn.
      if (!pooled || !completedNormally || aborted || streamError || !spokenStarted) destroy(conn);
      else armIdle(conn);
    }
  }

  return {
    id: "gpt-live",
    model,
    async *speakStream(input) {
      const language = input.language ?? "pt";
      const voice = isGptLiveVoiceId(input.voice) ? input.voice : defaultVoiceForLanguage(language);
      let yieldedAny = false;
      try {
        for await (const chunk of streamOnce(input, voice, language)) {
          yieldedAny = true;
          yield chunk;
        }
      } catch (err) {
        // Retry once cleanly on a fresh socket if a pooled connection dropped before sending audio.
        if (yieldedAny || input.signal?.aborted || !input.sessionKey) throw err;
        for await (const chunk of streamOnce(input, voice, language)) {
          yield chunk;
        }
      }
    },
    async speakPcm(input) {
      const language = input.language ?? "pt";
      const voice = isGptLiveVoiceId(input.voice) ? input.voice : defaultVoiceForLanguage(language);
      const parts: Uint8Array[] = [];
      let total = 0;
      for await (const chunk of this.speakStream({ ...input, voice, language })) {
        parts.push(chunk);
        total += chunk.byteLength;
      }
      const pcm = new Uint8Array(total);
      let offset = 0;
      for (const p of parts) {
        pcm.set(p, offset);
        offset += p.byteLength;
      }
      return { pcm, model, voice, durationMs: Math.round((total / (GPT_LIVE_SAMPLE_RATE * 2)) * 1000) };
    },
    warmSession(input) {
      const language = input.language ?? "pt";
      const voice = isGptLiveVoiceId(input.voice) ? input.voice : defaultVoiceForLanguage(language);
      const key = `${input.sessionKey}|${voice}|${language}`;
      const existing = pool.get(key);
      if (existing && !existing.closed && existing.ws.readyState <= 1) return;
      const conn = openConnection(key, voice, language, input.sessionKey);
      pool.set(key, conn);
      void conn.ready.then(
        () => {
          if (!conn.closed && !conn.busy) armIdle(conn);
        },
        () => destroy(conn),
      );
    },
    hasActive() {
      for (const conn of allConns) {
        if (conn.busy) return true;
      }
      return false;
    },
    closeSession(sessionKey) {
      for (const conn of [...allConns]) {
        if (conn.sessionKey === sessionKey || conn.key.startsWith(`${sessionKey}|`)) destroy(conn);
      }
    },
    closeAll() {
      for (const conn of [...allConns]) destroy(conn);
    },
  };
}
