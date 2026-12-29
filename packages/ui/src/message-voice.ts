/** A recording beside a message (ADR 0100). The transcript is in the body and stays out of previews. */
export interface MessageVoice {
  clipId: string;
  durationMs: number;
  peaks: number[];
  expiresAt?: string;
  noWords?: boolean;
  /** Older apps hide a noWords body, including typed text. The wire uses unheard when text is present. */
  unheard?: true;
  text?: string;
  /** The corrected words are in the body. The audio still says the original. */
  fixes?: { kind: string; from: string; to: string }[];
}

type Meta = Record<string, unknown> | null | undefined;

function isRecording(value: unknown): value is Record<string, unknown> & Pick<MessageVoice, "clipId" | "durationMs"> {
  const v = value as Record<string, unknown> | null;
  return typeof v?.clipId === "string" && typeof v.durationMs === "number";
}

/** Undefined for other messages, an empty string for audio without typed words. Never copy a wave for a quote. */
export function voiceText(meta: Meta): string | undefined {
  const v = meta?.voice;
  return isRecording(v) ? (typeof v.text === "string" ? v.text : "") : undefined;
}

/** Shared playback fields. Corrections are only read by the transcript player. */
export function voiceOf(meta: Meta): MessageVoice | null {
  const v = meta?.voice;
  return isRecording(v)
    ? {
        clipId: v.clipId,
        durationMs: v.durationMs,
        peaks: Array.isArray(v.peaks) ? v.peaks : [],
        ...(typeof v.expiresAt === "string" ? { expiresAt: v.expiresAt } : {}),
        ...(v.noWords === true || v.unheard === true ? { noWords: true } : {}),
        ...(typeof v.text === "string" && v.text ? { text: v.text } : {}),
      }
    : null;
}
