import { plainLines } from "./markdown";
import { clipText } from "./widgets/spec";

const RELAY_MENTION = " mentioned you in ";
const RELAY_REACHES = "so it reaches you here";

function isWhitespace(text: string, index: number): boolean {
  const code = text.charCodeAt(index);
  if (code === 32 || (code >= 9 && code <= 13)) return true;
  return code >= 160 && /\s/.test(text[index] ?? "");
}

/**
 * An agents' message as people read it: without the bracketed relay line the server opens a relayed mention with
 * ("[@ada mentioned you in #general, where you aren't a member, so it reaches you here]"), written for the agent and
 * never shown to people. Uses linear indexOf scanning to avoid quadratic regex backtracking on adversarial input.
 */
export function withoutRelayLine(text: string): string {
  const len = text.length;
  let i = 0;
  while (i < len && isWhitespace(text, i)) i++;
  if (i + 1 >= len || text.charCodeAt(i) !== 91 /* [ */ || text.charCodeAt(i + 1) !== 64 /* @ */) return text;
  const close = text.indexOf("]", i + 2);
  if (close === -1) return text;
  const nl = text.indexOf("\n", i + 2);
  if (nl !== -1 && nl < close) return text;
  const m1 = text.indexOf(RELAY_MENTION, i + 2);
  if (m1 === -1 || m1 + RELAY_MENTION.length > close) return text;
  const m2 = text.indexOf(RELAY_REACHES, m1 + RELAY_MENTION.length);
  if (m2 === -1 || m2 + RELAY_REACHES.length > close) return text;
  let end = close + 1;
  while (end < len && isWhitespace(text, end)) end++;
  return text.slice(end);
}

/** The most a question's subject holds: one line of a row, wrapped on a narrow one. */
export const CONSULT_SUBJECT_CHARS = 120;

/**
 * What a question between two agents is about, as one line of a row ("Investigate duplicate notifications."): the
 * first sentence of its first line of prose, without the relay line or Markdown, at most `CONSULT_SUBJECT_CHARS`
 * (`clipText`). Agents often write a question as "Context:" and a list, with no full stop, so the first sentence alone
 * could be the whole question. Empty when there is no question to take it from.
 */
export function consultSubject(question: string | null | undefined): string {
  const line = plainLines(withoutRelayLine(question ?? ""))[0] ?? "";
  const end = line.search(/[.!?…](?:\s|$)/);
  return clipText(end === -1 ? line : line.slice(0, end + 1), CONSULT_SUBJECT_CHARS);
}
