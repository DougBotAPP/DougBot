import { describe, expect, test } from "bun:test";
import { parseBlocks } from "../../src/features/chat/logic";
import { docBlocks } from "../../src/features/wiki/logic";

const SENTENCE = "144. Tudo pronto por aqui após o reinício.";

describe("a reply that opens with a large number, on the phone", () => {
  test("is a sentence, not the 144th item of a list, in a message and on a wiki page", () => {
    expect(parseBlocks(SENTENCE).map((b) => b.kind)).toEqual(["paragraph"]);
    expect(docBlocks(SENTENCE).map((b) => b.kind)).toEqual(["paragraph"]);
    expect(parseBlocks(`${SENTENCE}\n   O resto vem depois.`).map((b) => b.kind)).toEqual(["paragraph"]);
  });

  test("a real list that far stays one, and a short one split by paragraphs keeps its numbers", () => {
    for (const read of [parseBlocks, docBlocks]) {
      expect(read("144. a\n145. b").map((b) => b.kind)).toEqual(["bullet", "bullet"]);
      expect(read("144. a\n   mais\n145. b").map((b) => b.kind)).toEqual(["bullet", "paragraph", "bullet"]);
      expect(read("1. a\n\nTexto.\n\n2. b").map((b) => b.kind)).toEqual(["bullet", "paragraph", "bullet"]);
    }
  });
});
