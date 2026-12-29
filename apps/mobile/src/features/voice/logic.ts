import type { Message } from "@dougbot/client";
import { voiceFields as fields, pendingVoice, VOICE_SPEEDS, voiceParts } from "@dougbot/client/lib/voice";
import type { VoiceSend } from "./outbox";

/**
 * Voice on the phone (ADR 0100), the part with no device in it: how levels become a wave, and voice messages on their
 * way. What the web shares is in `@dougbot/client/lib/voice`.
 */

export const nextSpeed = (speed: number) =>
  VOICE_SPEEDS[(VOICE_SPEEDS.indexOf(speed as (typeof VOICE_SPEEDS)[number]) + 1) % VOICE_SPEEDS.length] ?? 1;

/**
 * The words said in a voice message, for its player: not what was typed beside the take, not when no engine could make
 * them out, nor before the server answers.
 */
export function spokenWords(message: Pick<Message, "body" | "meta" | "local">): string | null {
  return message.local ? null : voiceParts(message).words;
}

export const hasWords = (message: Pick<Message, "body" | "meta" | "local">) => spokenWords(message) !== null;

/** The upload's form fields besides the recording; an older server ignores `text` and `attachments`. */
export const voiceFields = (item: VoiceSend) => fields({ ...item, attachments: item.artifacts?.map((a) => a.id) });

/** Tries before the bubble says it didn't go (the first miss is often a blip the next try fixes). */
const FAILED_AFTER = 2;

/** The bubble until the real message arrives: my audio, not playable yet, no words; what I typed above it, my files. */
export const localVoiceMessage = (item: VoiceSend) =>
  pendingVoice(
    item,
    {
      ...(item.artifacts?.length ? { artifacts: item.artifacts } : {}),
      ...(item.lastError ? { sendError: item.lastError } : {}),
      // An HTTP 202 ends the uploading state while the words are still being prepared.
      ...(item.accepted ? { voiceAccepted: true } : {}),
    },
    `local:${item.clientId}`,
    (item.tries ?? 0) >= FAILED_AFTER ? "failed" : "pending",
  );

/** Waits between upload tries, while the phone has no way through. */
export function retryDelayMs(attempt: number): number {
  return [2_000, 5_000, 15_000, 30_000][Math.min(attempt, 3)] ?? 30_000;
}

/** An answer to an upload: done, wait and try again, or never going to work. */
export function uploadVerdict(status: number): "done" | "retry" | "refused" {
  if (status >= 200 && status < 300) return "done";
  if (status === 408 || status === 429 || status >= 500) return "retry";
  return "refused";
}
