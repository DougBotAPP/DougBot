import { HOUSE_VOICE_SAMPLE_RATE } from "@dougbot/providers/live-voice";
import {
  ambiguousDesktopAction,
  anticipatedDesktopPoint,
  declinedDesktopAction,
  spokenDesktopCommand,
} from "../../src/desktop/spoken-control";

const bytesPerMs = (HOUSE_VOICE_SAMPLE_RATE * 2) / 1000;

export function microphoneFrame(value?: string) {
  if (value !== undefined && value !== "20" && value !== "40" && value !== "80")
    throw new Error("FRAME_MS must be 20, 40 or 80");
  const ms = Number(value ?? 40);
  return { ms, bytes: bytesPerMs * ms };
}

export function microphoneSample(pcm: Uint8Array, frame: ReturnType<typeof microphoneFrame>) {
  if (pcm.byteLength % 2 !== 0) throw new Error("Expected PCM16");
  const samples = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  let end = pcm.byteLength;
  while (end && Math.abs(samples.getInt16(end - 2, true)) < 500) end -= 2;
  if (!end) throw new Error("No audible sample");
  const frames = Math.ceil(end / frame.bytes);
  return {
    endMs: end / bytesPerMs,
    frames,
    read(index: number) {
      const start = index * frame.bytes;
      const data = new Uint8Array(frame.bytes);
      data.set(pcm.subarray(start, Math.min(start + frame.bytes, end)));
      return data;
    },
  };
}

export function desktopReadiness(end: number, at: Record<string, number>, text: string, turns: number, app?: string) {
  if (turns !== 1 || !at.transcript || !text.trim()) return { reason: "uncertain_turn", readyForDispatch: null };
  if (declinedDesktopAction(text) || ambiguousDesktopAction(text)) return { reason: "veto", readyForDispatch: null };
  const action = spokenDesktopCommand(text, app);
  if (!action) return { reason: "not_direct", readyForDispatch: null };
  if (app && at.final && anticipatedDesktopPoint(text, app) && (!at.delegated || at.final <= at.delegated + 1200)) {
    if (at.final < end) return { reason: "premature", readyForDispatch: null };
    return { reason: "point", readyForDispatch: Math.round(at.final - end) };
  }
  if (!at.delegated) return { reason: "no_delegation", readyForDispatch: null };
  if (at.transcript > at.delegated + 1200) return { reason: "late_transcript", readyForDispatch: null };
  if (Math.min(at.delegated, at.transcript) < end) return { reason: "premature", readyForDispatch: null };
  return { reason: action.do, readyForDispatch: Math.round(Math.max(at.transcript, at.delegated) - end) };
}
