import { describe, expect, test } from "bun:test";
import { insertQuotes } from "@dougbot/ui/quote";
import { parseBlocks } from "../../src/features/chat/logic";
import { passagePieces, pickedPassages } from "../../src/features/chat/passages";

const texts = (body: string) => passagePieces(body).map((p) => p.text);
const pick = (body: string, ...at: number[]) => pickedPassages(passagePieces(body), new Set(at));

describe("a message in pieces to quote (doug-0232)", () => {
  test("sentences, items, code's lines, rows and a closed part's words, each its own", () => {
    expect(texts("Custa R$ 3.50 hoje. Amanhã sobe!\nVeja **isto** em https://acme.com/a.b agora")).toEqual([
      "Custa R$ 3.50 hoje.",
      "Amanhã sobe!",
      "Veja isto em https://acme.com/a.b agora",
    ]);
    expect(
      texts("# Plano\n- um\n- dois\n\n```ts\nif (a) {\n\n  b();\n```\n| A | B |\n| --- | --- |\n| 1 | 2 |"),
    ).toEqual(["Plano", "um", "dois", "if (a) {", "  b();", "A · B", "1 · 2"]);
    expect(texts("<details><summary>Mais</summary>\nDentro.\n</details>")).toEqual(["Mais", "Dentro."]);
    expect(texts("---")).toEqual([]);
  });

  test("pieces that follow each other are one passage, a gap starts another", () => {
    const body = "Um. Dois. Três.\nQuatro.\n\nCinco.";
    expect(pick(body, 0, 1)).toEqual(["Um. Dois."]);
    expect(pick(body, 0, 2, 3, 4)).toEqual(["Um.", "Três.\nQuatro.\n\nCinco."]);
    expect(pick(body)).toEqual([]);
  });

  test("a list keeps its marks, but not on one item alone; code goes as inline code", () => {
    expect(pick("Faça:\n- um\n- dois", 1, 2)).toEqual(["- um\n- dois"]);
    expect(pick("Faça:\n- um\n- dois", 0, 1)).toEqual(["Faça:\n\n- um"]);
    expect(pick("Faça:\n1. um\n2. dois", 2)).toEqual(["dois"]);
    expect(pick("```\na\n  b\n```", 0, 1)).toEqual(["`a`\n`  b`"]);
  });

  test("the quotes and comments of a sent message read as blocks of their own, a quote on one plate", () => {
    const draft = insertQuotes("", 0, ["um\n\ndois"]);
    const body = `${draft.value}comentário\n\n> três\n\noutro`;
    const blocks = parseBlocks(body);
    expect(blocks.map((b) => b.kind)).toEqual(["quote", "paragraph", "quote", "paragraph"]);
    expect(blocks[0]).toEqual({ kind: "quote", inline: [{ kind: "text", text: "um\n\ndois" }] });
    expect(parseBlocks("antes\n> a\ndepois").map((b) => b.kind)).toEqual(["paragraph", "quote", "paragraph"]);
  });
});
