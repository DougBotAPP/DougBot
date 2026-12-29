import { plainLines } from "./markdown";
import { clipText } from "./widgets/spec";

/**
 * The bracketed line the server opens a mention it relays to an agent outside the conversation with ("[@ada
 * mentioned you in #general, where you aren't a member, so it reaches you here]"): written for the agent, never
 * shown to people.
 */
const RELAY_MENTIONED = " mentioned you in ";
const RELAY_REACHES = "so it reaches you here";
const SENTENCE_END = /[.!?…](?:\s|$)/;

/** Matches ECMAScript `\s` without allocating or backtracking. */
function isJsWhitespace(code: number): boolean {
  if (code <= 0x20) return code === 0x20 || (code >= 0x09 && code <= 0x0d);
  if (code < 0xa0) return false;
  return (
    code === 0xa0 ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000 ||
    code === 0xfeff
  );
}

/** An agents' message as people read it: without the relay line the server wrote for the agent. */
export function withoutRelayLine(text: string): string {
  const len = text.length;
  if (len < 2) return text;
  let start = 0;
  let c = text.charCodeAt(0);
  if (c !== 91) {
    if (c > 0x20 && c < 0xa0) return text;
    while (start < len && isJsWhitespace(text.charCodeAt(start))) start++;
    if (start + 2 > len || text.charCodeAt(start) !== 91) return text;
  }
  if (text.charCodeAt(start + 1) !== 64) return text;
  const bodyStart = start + 2;
  const close = text.indexOf("]", bodyStart);
  if (close === -1) return text;
  if (text.lastIndexOf("\n", close) >= bodyStart) return text;
  const mentioned = text.indexOf(RELAY_MENTIONED, bodyStart);
  if (mentioned === -1 || mentioned + RELAY_MENTIONED.length > close) return text;
  const reaches = text.indexOf(RELAY_REACHES, mentioned + RELAY_MENTIONED.length);
  if (reaches === -1 || reaches + RELAY_REACHES.length > close) return text;
  let end = close + 1;
  while (end < len) {
    c = text.charCodeAt(end);
    if (c > 0x20 && c < 0xa0) break;
    if (!isJsWhitespace(c)) break;
    end++;
  }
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
  const end = line.search(SENTENCE_END);
  return clipText(end === -1 ? line : line.slice(0, end + 1), CONSULT_SUBJECT_CHARS);
}
