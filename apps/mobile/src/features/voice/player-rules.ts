/**
 * The voice note's rules, shared by the app's own conversations and WhatsApp's (docs/adr/doug-0057-redesign-vidro-celular.md,
 * docs/adr/doug-0034-whatsapp-files.md addendum 2026-11-21), pure so they are unit-tested: a recording's loudness as the
 * bars drawn, the microphone's level while recording, and what a hold on the mic means at each moment.
 */

/** A bar's width and the room after it, in points. */
export const BAR_W = 3;
export const BAR_GAP = 2;
/** The lowest a bar is drawn, as a share of the wave's height: silence still reads as a voice note. */
export const BAR_FLOOR = 0.14;

/** How many bars fit `width` points. */
export const barCount = (width: number) =>
  width > 0 ? Math.max(8, Math.floor((width + BAR_GAP) / (BAR_W + BAR_GAP))) : 0;

/**
 * A recording's loudness taken to `count` bars, each 0 to 1 (never under `BAR_FLOOR`), the loudest at full height:
 * WhatsApp's waveform (0 to 100) and the app's peaks (0 to 1) alike. With none, a calm shape of the message's own
 * (`seed`), the same every time.
 */
export function barsOf(levels: readonly number[] | null | undefined, seed: string, count: number): number[] {
  if (count <= 0) return [];
  if (levels && levels.length > 0) {
    const len = levels.length;
    let peak = 1e-6;
    for (let i = 0; i < len; i++) {
      const v = levels[i];
      if (v > peak) peak = v;
    }
    const out = new Array<number>(count);
    for (let i = 0; i < count; i++) {
      const from = Math.floor((i * len) / count);
      const rawTo = Math.floor(((i + 1) * len) / count);
      const to = rawTo > from + 1 ? rawTo : from + 1;
      const end = to < len ? to : len;
      let max = Number.NEGATIVE_INFINITY;
      for (let j = from; j < end; j++) {
        const v = levels[j];
        if (v > max) max = v;
      }
      const value = max / peak;
      out[i] = Math.max(BAR_FLOOR, Math.min(1, value));
    }
    return out;
  }
  let hash = 0;
  for (let i = 0; i < seed.length; i++) hash = (hash * 31 + seed.charCodeAt(i)) >>> 0;
  const out = new Array<number>(count);
  for (let i = 0; i < count; i++) {
    hash = (hash * 1103515245 + 12345) >>> 0;
    out[i] = BAR_FLOOR + ((hash % 1000) / 1000) * 0.6;
  }
  return out;
}

/** What the clock under the wave says: the whole length at rest, where it is once played or moved (seconds). */
export function clockSeconds(durationMs: number, at: number, started: boolean): number {
  const total = Math.max(0, durationMs) / 1000;
  return started ? total * Math.min(1, Math.max(0, at)) : total;
}

/** A fraction of the wave from a touch at `x` of `width`. */
export function fractionAt(x: number, width: number): number {
  "worklet";
  return width > 0 ? Math.max(0, Math.min(0.999, x / width)) : 0;
}

// ── Recording ────────────────────────────────────────────────────────────────

/** How often the live wave reads the microphone's level: about 25 times a second. */
export const METER_MS = 40;
/** How often the answer sheet's live wave reads the microphone's level (~13.3 Hz): smooth on 40 bars with fewer bridge calls. */
export const ANSWER_METER_MS = 75;
/** The bars the live wave keeps: what fits the recording strip, the newest on the right. */
export const LIVE_BARS = 40;
/** The quietest level that still moves a bar (dBFS); below it is the room's hiss. */
const QUIET_DB = -50;

/** The microphone's level (`metering`, dBFS, -160 to 0) as a bar's height, 0 to 1 (never under `BAR_FLOOR`). */
export function meterLevel(db: number | null | undefined): number {
  if (db === null || db === undefined || !Number.isFinite(db)) return BAR_FLOOR;
  const share = (db - QUIET_DB) / -QUIET_DB;
  return Math.max(BAR_FLOOR, Math.min(1, share));
}

/**
 * The live wave after one more reading: the newest last, the oldest dropped past `max`. The default is read inside
 * the body (as `fitCam` explains): a module constant in a default parameter is undefined on the UI thread.
 */
export function pushLevel(levels: readonly number[], level: number, max?: number): number[] {
  "worklet";
  const limit = max ?? LIVE_BARS;
  // A non-finite reading keeps the wave it had: one bad meter sample never blanks the strip while someone talks.
  if (!Number.isFinite(level) || limit < 1 || Number.isNaN(limit)) return levels.slice();
  const cap = Number.isFinite(limit) ? Math.floor(limit) : levels.length + 1;
  const start = levels.length >= cap ? levels.length - cap + 1 : 0;
  const keep = levels.length - start;
  const next = new Array<number>(keep + 1);
  for (let i = 0; i < keep; i++) next[i] = levels[start + i];
  next[keep] = level;
  return next;
}

/** Where a voice note being recorded stands: nothing, held under the finger, or locked (hands free). */
export type MicPhase = "idle" | "hold" | "locked";
/** What happened to it. */
export type MicEvent = "press" | "release" | "cancel" | "lock" | "send" | "drop" | "full" | "failed";
/** What the screen does once the phase changes: send the take, drop it, or nothing. */
export type MicOutcome = "send" | "drop" | null;

/**
 * A voice note's states, as WhatsApp's mic: pressed it records (`hold`); let go it sends; slid left it drops; slid up
 * it locks, and then only the trash (`drop`) or send end it; full (the longest a note may be) it sends whatever the
 * phase; a recorder that couldn't start goes back to rest.
 */
export function micNext(phase: MicPhase, event: MicEvent): { phase: MicPhase; outcome: MicOutcome } {
  switch (event) {
    case "press":
      return { phase: phase === "idle" ? "hold" : phase, outcome: null };
    case "lock":
      return { phase: phase === "hold" ? "locked" : phase, outcome: null };
    case "release":
      // Let go while locked: the finger left, the take goes on.
      return phase === "hold" ? { phase: "idle", outcome: "send" } : { phase, outcome: null };
    case "cancel":
      return phase === "hold" ? { phase: "idle", outcome: "drop" } : { phase, outcome: null };
    case "send":
      return phase === "locked" ? { phase: "idle", outcome: "send" } : { phase, outcome: null };
    case "drop":
      return phase === "locked" ? { phase: "idle", outcome: "drop" } : { phase, outcome: null };
    case "full":
      return phase === "idle" ? { phase, outcome: null } : { phase: "idle", outcome: "send" };
    case "failed":
      return { phase: "idle", outcome: null };
  }
}

/**
 * What the person did while the recorder was starting, played back in order once it records: the first outcome ends
 * it, else the phase it reached (a lock stays a lock, and the release after it keeps the take going).
 */
export function micReplay(phase: MicPhase, events: readonly MicEvent[]): { phase: MicPhase; outcome: MicOutcome } {
  let now = phase;
  for (const event of events) {
    const next = micNext(now, event);
    if (next.outcome) return next;
    now = next.phase;
  }
  return { phase: now, outcome: null };
}
