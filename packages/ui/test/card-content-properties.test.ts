import { expect, test } from "bun:test";
import { classifyContentBlock, compileBlockForPortalCard } from "../src/blocks/pipeline";
import { type BlockPart, type DraftChannel, parseBlockSpec } from "../src/blocks/spec";

const draft = (channel: DraftChannel, text: string): BlockPart => ({
  type: "channel_draft",
  channel,
  text,
  subject: `Assunto ${text}`,
});
const make = (parts: BlockPart[], locale = "pt-BR", title = "Post") =>
  compileBlockForPortalCard(parseBlockSpec({ parts }), {}, title, locale);

test("84bfc86d5c: mixing a direct reply with a public post leaves the title, caption, summary and description of the post alone", () => {
  for (const channel of ["email", "slack", "whatsapp"] as const) {
    const reply = draft(channel, "Resposta ao cliente");
    expect(classifyContentBlock(parseBlockSpec({ parts: [reply] })).applicable).toBe(false);
    for (const network of ["instagram", "linkedin"] as const)
      for (const locale of ["pt-BR", "en", "es"]) {
        const post = draft(network, "Texto para publicar");
        const expected = make([post], locale);
        expect(expected.caption).toBe("Texto para publicar");
        for (const parts of [
          [reply],
          [{ type: "heading", text: "Assunto privado" }, reply],
          [{ type: "more", label: "Notas internas", parts: [reply] }],
          [{ type: "card", label: "Privado", parts: [reply] }],
        ] as BlockPart[][]) {
          for (const mixed of [
            [...parts, post],
            [post, ...parts],
          ])
            expect(make(mixed, locale)).toEqual(expected);
        }
      }
  }
});

test("687497144c beadd04534: a title, description or summary cut for a card never ends in half an emoji", () => {
  const content = draft("linkedin", "Legenda");
  for (const mark of ["🍏", "🇧🇷", "👩🏿‍💻"]) {
    for (let n = 117; n <= 121; n++) {
      const title = `${"a".repeat(n) + mark} sobre viagens`;
      const made = make([content], "pt-BR", title);
      expect(made.title.length).toBeLessThanOrEqual(120);
      const letters = "a".repeat(Math.min(119, n));
      expect(made.title).toBe(`${letters + (n + mark.length <= 119 ? mark : "")}…`);
      expect(made.title).not.toMatch(/[\uD800-\uDFFF]/u);
    }
    for (const limit of [500, 17000]) {
      const field = limit === 500 ? "summary" : "description";
      const content = (s: string) =>
        limit === 500
          ? [draft("instagram", "Legenda"), { type: "channel_draft", channel: "linkedin", text: s } as BlockPart]
          : [
              ...Array.from({ length: 11 }, () => ({ type: "text", text: "z".repeat(1500) }) as BlockPart),
              { type: "text", text: s } as BlockPart,
            ];
      const prefix = make(content("marcador"))[field].indexOf("marcador");
      expect(prefix).toBeGreaterThan(0);
      for (const delta of [-2, -1, 0, 1]) {
        const result = make(content(`${"s".repeat(limit - prefix + delta) + mark} mais texto`))[field];
        expect(result.length).toBeLessThanOrEqual(limit);
        expect(result).not.toMatch(/[\uD800-\uDFFF]/u);
        expect(result.endsWith("…")).toBe(true);
      }
    }
  }
});
