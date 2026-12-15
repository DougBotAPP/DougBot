import {
  applyVoiceFixes,
  type VoiceFact,
  type VoiceFactKind,
  type VoiceFix,
  voiceFactParts,
  voiceFacts,
  voiceFixesOf,
} from "@dougbot/ui/voice-facts";

/**
 * The voice eraser (ADR 0100, addendum 2026-12-15), as both apps draw it: a take read back before it goes, its facts
 * (names, prices, dates, quantities, times) as fields and the rest as plain words. Nothing here makes a voice: the
 * audio goes as it was said, or doesn't go at all.
 *
 * - `audio`: the recording goes, and the message's text is the corrected words (`review` on `voice.send`);
 * - `text`: only the corrected words go, as a typed message; the recording is thrown away.
 */
export type VoiceReviewSend = "audio" | "text";

export interface VoiceReviewDraft {
  /** The words read back (`voice.dictate`), trimmed. */
  said: string;
  facts: VoiceFact[];
  /** Each fact's field, by its index in `facts`, as the person left it. */
  values: Record<number, string>;
}

/** The draft of a take's words: a field per fact, each holding what was said. `names`: the workspace's own. */
export function voiceReviewDraft(said: string, names: readonly string[] = []): VoiceReviewDraft {
  const text = said.trim();
  const facts = voiceFacts(text, { names });
  return { said: text, facts, values: Object.fromEntries(facts.map((f, i) => [i, f.text])) };
}

/** The words and the fields between them, in order, for drawing; `key` is where each starts in the words. */
export function voiceReviewParts(
  draft: VoiceReviewDraft,
): ({ key: string; text: string } | { key: string; fact: number })[] {
  let at = 0;
  return voiceFactParts(draft.said, draft.facts).map((part) => {
    const key = `${"text" in part ? "t" : "f"}${at}`;
    at += "text" in part ? part.text.length : (draft.facts[part.fact]?.text.length ?? 0);
    return { ...part, key };
  });
}

/** The draft with one field changed. */
export function setVoiceReviewValue(draft: VoiceReviewDraft, index: number, value: string): VoiceReviewDraft {
  return { ...draft, values: { ...draft.values, [index]: value } };
}

/** Each field back to what was said. */
export function resetVoiceReview(draft: VoiceReviewDraft): VoiceReviewDraft {
  return { ...draft, values: Object.fromEntries(draft.facts.map((f, i) => [i, f.text])) };
}

/** A field the person changed, and one they emptied (which can't go: say the fact, or put it back). */
export function voiceReviewFieldState(draft: VoiceReviewDraft, index: number): "said" | "fixed" | "empty" {
  const value = draft.values[index] ?? "";
  if (!value.trim()) return "empty";
  return value.trim() === draft.facts[index]?.text ? "said" : "fixed";
}

export interface VoiceReviewResult {
  /** The corrected words: the message's text either way. */
  text: string;
  /** What goes to the server with the audio (`review`): the words read back and the facts put right. */
  review: { said: string; fixes: VoiceFix[] };
  /** "R$ 50 → R$ 500", one per fix, for the summary above the send. */
  changes: { kind: VoiceFactKind; from: string; to: string }[];
}

/**
 * What would go now: the corrected words and their fixes, or why it can't (`empty`: a field left blank; `nothing`: no
 * words at all; `invalid`: the server would refuse it, `voice.bad_review`).
 */
export function voiceReviewResult(
  draft: VoiceReviewDraft,
): { ok: true; result: VoiceReviewResult } | { ok: false; why: "empty" | "nothing" | "invalid" } {
  if (!draft.said) return { ok: false, why: "nothing" };
  if (draft.facts.some((_, i) => voiceReviewFieldState(draft, i) === "empty")) return { ok: false, why: "empty" };
  const fixes = voiceFixesOf(draft.facts, draft.values);
  const applied = applyVoiceFixes(draft.said, fixes);
  if (!applied) return { ok: false, why: "invalid" };
  return {
    ok: true,
    result: {
      text: applied.text,
      review: { said: draft.said, fixes: applied.fixes },
      changes: applied.fixes.map(({ kind, from, to }) => ({ kind, from, to })),
    },
  };
}

/** The i18n key of a fact's kind, for its field's name: "Preço", "Horário"… */
export const voiceFactKey = (kind: VoiceFactKind) => `voiceReview.kind.${kind}` as const;
