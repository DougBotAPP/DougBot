/*
 * Voice messages from the panel (ADR 0100, docs/adr/doug-0079-person-browser.md addendum 2026-12-09): a take recorded
 * here, sent as the app sends one (`POST …/channels/{id}/voice`), its words written by the server. Chrome shows no
 * microphone prompt in a side panel, so the first take asks on a page of the extension's own (`mic.html`), whose grant
 * holds for the panel too.
 */

export const VOICE_MAX_MS = 5 * 60_000;
const PEAKS = 64;

export interface Take {
  blob: Blob;
  durationMs: number;
  peaks: number[];
}

export interface Recorder {
  /** The level now, 0 to 1, for the live wave. */
  level(): number;
  elapsedMs(): number;
  stop(): Promise<Take>;
  cancel(): void;
}

/** Starts a take. "denied": the microphone isn't allowed yet (ask on `mic.html`); "none": there is no microphone. */
export async function startRecording(): Promise<Recorder | "denied" | "none"> {
  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
  } catch (error) {
    const name = error instanceof DOMException ? error.name : "";
    return name === "NotFoundError" || name === "OverconstrainedError" ? "none" : "denied";
  }
  const type = ["audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus"].find((t) =>
    MediaRecorder.isTypeSupported(t),
  );
  const rec = new MediaRecorder(stream, type ? { mimeType: type } : undefined);
  const chunks: Blob[] = [];
  rec.ondataavailable = (e) => {
    if (e.data.size > 0) chunks.push(e.data);
  };
  const audio = new AudioContext();
  const analyser = audio.createAnalyser();
  analyser.fftSize = 512;
  audio.createMediaStreamSource(stream).connect(analyser);
  const buf = new Float32Array(analyser.fftSize);
  const levels: number[] = [];
  const level = () => {
    analyser.getFloatTimeDomainData(buf);
    let sum = 0;
    for (const v of buf) sum += v * v;
    // A voice's loudness reads small: its square root, scaled, so speaking fills the wave and silence stays low.
    return Math.min(1, Math.sqrt(Math.sqrt(sum / buf.length)) * 2.2);
  };
  const sampler = setInterval(() => levels.push(level()), 100);
  const started = performance.now();
  rec.start(250);
  const close = () => {
    clearInterval(sampler);
    for (const track of stream.getTracks()) track.stop();
    void audio.close().catch(() => undefined);
  };
  return {
    level,
    elapsedMs: () => performance.now() - started,
    cancel() {
      rec.onstop = null;
      if (rec.state !== "inactive") rec.stop();
      close();
    },
    stop() {
      const durationMs = Math.round(performance.now() - started);
      return new Promise<Take>((resolve) => {
        rec.onstop = () => {
          close();
          resolve({
            blob: new Blob(chunks, { type: rec.mimeType || "audio/webm" }),
            durationMs,
            peaks: peaksOf(levels),
          });
        };
        rec.stop();
      });
    },
  };
}

/** The wave in at most `PEAKS` bars, each the loudest of its stretch, 0 to 1 at two decimals. */
function peaksOf(levels: number[]): number[] {
  if (levels.length === 0) return [];
  const size = Math.max(1, Math.ceil(levels.length / PEAKS));
  const out: number[] = [];
  for (let i = 0; i < levels.length; i += size)
    out.push(Math.round(Math.max(...levels.slice(i, i + size)) * 100) / 100);
  return out;
}

export function clock(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}
