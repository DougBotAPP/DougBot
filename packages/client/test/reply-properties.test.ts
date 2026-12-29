import { expect, test } from "bun:test";
import { array, bool, forAll, int, pick, tuple } from "@dougbot/ui/testing/property";
import type { Message } from "../src/api/types";
import { localMeta, replyOf } from "../src/lib/reply";
import { buildTimeline } from "../src/lib/timeline";
import { listedText, voiceOf, voiceParts } from "../src/lib/voice";

const row = (id: string, threadId: string | null = null): Message => ({
  id,
  threadId,
  channelId: "c",
  author: { type: "person", id: "u" },
  body: "",
  mentionedAgentIds: [],
  agentRunId: null,
  createdAt: "2026-01-01T10:00:00Z",
});
function contexts(root: Message) {
  const rows = buildTimeline([root, row("1"), row("2", root.id), row("3"), row("4", root.id)], [], []);
  return rows.flatMap((r) => (r.kind === "message" && r.context ? [r.context] : []));
}

// 7ebfa70cdf. A quote of a file has words even without an accompanying message.
test("local replies and separated thread replies name the first remaining file", () => {
  forAll(
    tuple(array(pick(["deleted", "empty", "blank"]), { max: 8 }), int(0, 100), pick(["", "  ", "\n"])),
    ([prefix, n, body]) => {
      const title = `report ${n}.pdf`;
      const artifacts = [
        ...prefix.map((kind) => ({
          deleted: kind === "deleted",
          title: kind === "deleted" ? "removed" : kind === "blank" ? " " : "",
        })),
        { title },
        { title: "later" },
      ].map((f, i) => ({ ...f, id: String(i), version: 1 }));
      const root = { ...row("0"), body, meta: { artifacts } };
      const local = replyOf(localMeta(root, "", []));
      if (!local) throw new Error("Missing quote");
      expect(local?.excerpt).toBe(title);
      expect(contexts(root)).toEqual([local, local]);
    },
  );
});

// 9689f3855e, cd5eda31d5. An older client can see the typed text of an unheard take. No quote carries a transcript.
test("voice quotes show only typed words regardless of wave, corrections or silence", () => {
  forAll(
    tuple(bool, bool, pick(["", "Hello", "👋"]), array(pick([1, 0, "bad", null]))),
    ([unheard, noWords, text, peaks]) => {
      const meta = {
        voice: {
          clipId: "audio",
          durationMs: 700,
          unheard,
          noWords,
          text,
          peaks,
          fixes: [null, { kind: "name", from: "A", to: "B" }],
        },
      };
      const root = { ...row("0"), meta, body: `${text ? `${text}\n\n` : ""}transcript` };
      expect(listedText(root.body, meta)).toBe(text);
      expect(voiceParts(root)).toEqual({ typed: text, words: noWords || unheard ? null : "transcript" });
      expect(voiceOf(meta)?.peaks).toEqual(peaks.filter((p) => typeof p === "number"));
      expect(voiceOf(meta)?.fixes).toEqual([{ kind: "name", from: "A", to: "B" }]);
      const local = replyOf(localMeta(root, "", []));
      if (!local) throw new Error("Missing quote");
      expect(local?.media).toBe(text ? undefined : "voice");
      expect(local?.excerpt).toBe(text);
      expect(contexts(root)).toEqual([local, local]);
    },
  );
});

// f81720f7d0, b64dad14b6. An agent's consultation envelope is never the quote.
test("implicit and optimistic quotes of a consultation use only the words for the reader", () => {
  for (const kind of ["consult_reply", "run_retried", "wake_skipped", "unknown"])
    for (const answer of [undefined, 42, "", "Tudo pronto", "🟢"]) {
      const root = {
        ...row("0"),
        body: "agent envelope",
        meta: { notice: { kind, text: "agent envelope", refs: { answer } } },
      };
      const expected = kind === "consult_reply" && typeof answer === "string" ? answer : "";
      expect(replyOf(localMeta(root, "", []))?.excerpt).toBe(expected);
      for (const quote of contexts(root)) expect(quote.excerpt).toBe(expected);
    }
});
