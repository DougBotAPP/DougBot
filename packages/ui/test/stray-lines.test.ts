import { describe, expect, test } from "bun:test";
import { shownWhileWriting, withoutAnswerDirectives, withoutStrayDirectives } from "../src/answer/cards";
import { parseMarkdown } from "../src/markdown";

/*
 * A line an agent writes in the answer lines' shape that draws nothing (docs/adr/doug-0054-rich-answers.md): a small
 * model, told its block was "in your reply as block <id>", wrote `::block[<id>]`, and the app showed it raw.
 */

const BLOCK = "::block[01a2429e-2db1-7442-9689-0e0fce13ae73]";
const SAID = `Objetivo: atrair compradores.\n\n${BLOCK}\n\nResponda: aprovo 1`;
const CLEAN = "Objetivo: atrair compradores.\n\nResponda: aprovo 1";

describe("a line the answer lines don't know", () => {
  test("is taken out of the words, whatever it names; the answer lines stay", () => {
    expect(withoutStrayDirectives(SAID)).toBe(CLEAN);
    for (const line of [
      BLOCK,
      "  ::poll[abc]  ",
      "- ::artifact[01a2429e]",
      // The right name with no result of a search.
      "::card[01a2429e-2db1-7442-9689-0e0fce13ae73]",
      "::images[]",
      "::chart[vendas] ::chart[leads]",
      // Cut before it closed.
      "::block[01a2429e-2db1",
    ])
      expect(withoutStrayDirectives(`Antes\n${line}\nDepois`)).toBe("Antes\nDepois");
    const kept = "::card[p1]\n::map[p1,p2]\n::images[i1]";
    expect(withoutStrayDirectives(kept)).toBe(kept);
  });

  test("words that only look near it stay: code, addresses, a line that says more", () => {
    for (const text of [
      "Use `::block[id]` no código.",
      "veja ::block[x] aqui",
      "::1 é o localhost",
      "::-webkit-scrollbar { width: 0 }",
      "::std::vector<int> v;",
      "::: aviso",
      `\`\`\`\n${BLOCK}\n\`\`\``,
      `\`\`\`md\nantes\n\n\n${BLOCK}\n\`\`\``,
    ])
      expect(withoutStrayDirectives(text)).toBe(text);
  });

  test("an agent's reply parsed for its answer lines never shows it as text", () => {
    expect(parseMarkdown(`Antes\n${BLOCK}\nDepois`, { breaks: true, answers: true })).toEqual([
      { type: "paragraph", text: "Antes\nDepois" },
    ]);
    expect(parseMarkdown(SAID, { breaks: true, answers: true }).map((b) => b.type)).toEqual(["paragraph", "paragraph"]);
  });

  test("while the reply is written it never shows, not even half typed", () => {
    expect(shownWhileWriting("Antes\n::artifact[01a2")).toBe("Antes\n");
    expect(shownWhileWriting("Antes\n::artifact")).toBe("Antes\n");
    expect(shownWhileWriting(`Antes\n${BLOCK}`)).toBe("Antes\n");
    expect(shownWhileWriting(`Antes\n${BLOCK}\nDepois`)).toBe("Antes\nDepois");
    expect(shownWhileWriting("Antes\n::card[p1]")).toBe("Antes\n::card[p1]");
  });

  test("a preview, a notification or a WhatsApp message leaves it out too", () => {
    expect(withoutAnswerDirectives(SAID)).toBe(CLEAN);
  });
});
