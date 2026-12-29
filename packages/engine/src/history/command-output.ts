import { cutTextEnd } from "../format";
import { redactCredentials } from "../tool-detail";

/**
 * The part of a command's output worth carrying to another session: its end, where a test's verdict, a build's error
 * and a script's last line are (docs/adr/doug-0253-background-idle-compaction-and-portable-handoff.md).
 */

/** Characters of a command's output a handoff or a history page carries. */
export const HANDOFF_COMMAND_OUTPUT_CHARS = 2_000;

/** A first line cut in half is dropped when the next one starts within this. */
const PARTIAL_LINE_CHARS = 200;

/**
 * The last characters of `text`, from the start of a line where one is near. Credentials are masked before the cut:
 * after it, half of one no longer looks like a credential.
 */
export function commandTail(text: string, max = HANDOFF_COMMAND_OUTPUT_CHARS): string {
  const masked = redactCredentials(text);
  if (masked.length <= max) return masked;
  const tail = cutTextEnd(masked, max);
  if (masked[masked.length - tail.length - 1] === "\n") return tail;
  const next = tail.indexOf("\n");
  return next >= 0 && next < PARTIAL_LINE_CHARS && next + 1 < tail.length ? tail.slice(next + 1) : tail;
}

/** A captured command result as its run's step keeps it. */
export interface StoredCommandOutput {
  /** The first characters of the output, whole when it was short. */
  content?: unknown;
  /** The end of a longer one. */
  contentTail?: unknown;
  /** How long the whole output was. */
  contentChars?: unknown;
}

/**
 * The end of a captured command's output, marked when something was left out. A step from before the end was kept says
 * that its end is missing: its last stored line is not the command's last line.
 */
export function limitCommandOutput(stored: StoredCommandOutput, max = HANDOFF_COMMAND_OUTPUT_CHARS): string {
  const kept = typeof stored.contentTail === "string" && stored.contentTail ? stored.contentTail : null;
  const content = kept ?? (typeof stored.content === "string" ? stored.content : "");
  if (!content.trim()) return "";
  const tail = commandTail(content, max);
  // The stored size counts what the model read, a few characters over the text itself in an ordinary result.
  const whole = typeof stored.contentChars === "number" ? stored.contentChars : content.length;
  const lostEnd = kept === null && content.length >= 4_000 && whole > content.length;
  const cut = kept !== null || tail.length < redactCredentials(content).length;
  return [cut ? "[truncated: the start was left out]" : "", tail, lostEnd ? "[truncated: the end was not kept]" : ""]
    .filter(Boolean)
    .join("\n");
}
