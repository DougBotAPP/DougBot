import { describe, expect, test } from "bun:test";
import { readCardSheet, type SheetPiece, sheetPlain, sheetTag, withoutSheetTag } from "../src/blocks/card-sheet";
import { type BlockViewPart, compileBlockForPortalCard, parseBlockSpec, splitSupport } from "../src/blocks/spec";

// The card in Gestão shows the work as the conversation did (docs/adr/doug-0200-the-card-looks-like-the-chat.md).

const PT = "pt-BR";
const ID = "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b";
const parts = (pieces: SheetPiece[] | null) => (pieces ?? []).flatMap((p) => ("part" in p ? [p.part] : []));
const kinds = (pieces: SheetPiece[] | null) => (pieces ?? []).map((p) => ("part" in p ? p.part.kind : "words"));
const one = <K extends BlockViewPart["kind"]>(pieces: SheetPiece[] | null, kind: K, at = 0) => {
  const found = parts(pieces).filter((p) => p.kind === kind)[at];
  if (!found) throw new Error(`no ${kind}`);
  return found as Extract<BlockViewPart, { kind: K }>;
};
const onCard = (spec: unknown, title = "Reel da torra") => {
  const made = compileBlockForPortalCard(parseBlockSpec(spec), {}, title, PT);
  return { ...made, card: `${made.description}\n\n${sheetTag(ID)}` };
};

const BILINGUAL = {
  parts: [
    { type: "tags", items: ["Reel ~20 s", "Café Aurora", "V2 final"] },
    { type: "heading", text: "Ajuste da V2 (15 a 20 s)" },
    { type: "text", text: "Mantido tudo até os 15 s, e o fechamento ganhou a torra ao vivo." },
    { type: "hook", label: "Gancho (EN)", text: "The roast that waits for you.\nPT: A torra que espera por você." },
    {
      type: "timeline",
      label: "Roteiro final V2 (EN + tradução PT)",
      pace: "Impacto > violino",
      style: "Legenda dourada no terço inferior",
      teleprompter: true,
      items: [
        {
          time: "00-03",
          stage: "1. Flashes",
          text: "(Sem narração: grãos caindo)",
          note: "Cortes rápidos",
          screen: "AURORA",
        },
        {
          time: "03-12",
          stage: "2. VOZ · A torra",
          text: "We roast every morning, in small batches.\nPT: A gente torra toda manhã, em lotes pequenos.",
          note: "Câmera entrando pela porta da frente",
          screen: "SMALL BATCHES",
        },
      ],
    },
    {
      type: "copy",
      label: "Legenda final V2 (EN)",
      text: "Roasted this morning.\n\nCOME TASTE IT\n\n10 seats by the window.\n#aurora",
    },
    { type: "copy", label: "Tradução da legenda V2 (PT-BR)", text: "Torrado hoje de manhã.\n\n#aurora" },
    { type: "note", text: "Apenas para conferência; não vai na publicação" },
  ],
};

describe("a block's work on a card reads back as the block drew it", () => {
  test("a script in English with its translation: every scene's time, stage, words, shot and screen text", () => {
    const { card } = onCard(BILINGUAL);
    const sheet = readCardSheet(card, PT);
    expect(kinds(sheet)).toEqual(["tags", "heading", "words", "hook", "timeline", "copy", "copy", "note"]);
    const script = one(sheet, "timeline");
    expect(script).toMatchObject({
      label: "Roteiro final V2 (EN + tradução PT)",
      pace: "Impacto > violino",
      style: "Legenda dourada no terço inferior",
      reviewable: false,
    });
    expect(script.items).toEqual([
      {
        time: "00-03",
        stage: "1. Flashes",
        text: "(Sem narração: grãos caindo)",
        note: "Cortes rápidos",
        screen: "AURORA",
        flagged: false,
        flagNote: "",
      },
      {
        time: "03-12",
        stage: "2. VOZ · A torra",
        text: "We roast every morning, in small batches.\nPT: A gente torra toda manhã, em lotes pequenos.",
        note: "Câmera entrando pela porta da frente",
        screen: "SMALL BATCHES",
        flagged: false,
        flagNote: "",
      },
    ]);
    // The caption comes back whole, its line in capitals and the one that starts with a number included.
    expect(one(sheet, "copy").text).toBe("Roasted this morning.\n\nCOME TASTE IT\n\n10 seats by the window.\n#aurora");
    expect(one(sheet, "copy", 1).label).toBe("Tradução da legenda V2 (PT-BR)");
    expect(one(sheet, "tags").items).toEqual(["Reel ~20 s", "Café Aurora", "V2 final"]);
    expect(one(sheet, "hook").text.before).toBe("The roast that waits for you.\nPT: A torra que espera por você.");
  });

  test("the translation stays on the card and never goes into the client's caption", () => {
    const made = onCard(BILINGUAL);
    expect(made.caption).toContain("Roasted this morning.");
    expect(made.caption).not.toContain("Torrado hoje");
    expect(made.description).toContain("Torrado hoje de manhã.");
  });

  test("a long script is kept whole: its translation at the end included", () => {
    const items = Array.from({ length: 20 }, (_, i) => ({
      time: `${i * 5}-${i * 5 + 5}`,
      text: `${"We roast every morning. ".repeat(6)}\nPT: ${"A gente torra toda manhã. ".repeat(6)}`,
    }));
    const { description } = onCard({
      parts: [
        { type: "timeline", items },
        { type: "copy", label: "Tradução", text: "O fim da tradução." },
      ],
    });
    expect(description.length).toBeGreaterThan(6000);
    expect(description).toEndWith("O fim da tradução.");
  });

  test("slides, a static piece with its button, a list and facts", () => {
    const sheet = readCardSheet(
      onCard({
        parts: [
          {
            type: "slides",
            label: "Carrossel",
            items: [
              { tag: "Capa", title: "O segredo do espresso", art: "Xícara em close" },
              { title: "Água a 92 graus", text: "Nunca fervendo." },
            ],
          },
          {
            type: "poster",
            eyebrow: "Novo",
            title: "Cold brew chegou",
            sub: "Só em dezembro",
            button: "Provar",
            art: "Copo alto",
          },
          { type: "list", items: ["Luz quente", "Sem trilha"] },
          { type: "fields", items: [{ label: "Edição", value: "Ana" }] },
        ],
      }).card,
      PT,
    );
    expect(one(sheet, "slides").items.map((s) => [s.tag, s.title, s.text, s.art])).toEqual([
      ["Capa", "O segredo do espresso", "", "Xícara em close"],
      ["", "Água a 92 graus", "Nunca fervendo.", ""],
    ]);
    expect(one(sheet, "poster")).toMatchObject({
      eyebrow: "Novo",
      sub: "Só em dezembro",
      button: "Provar",
      art: "Copo alto",
    });
    expect(one(sheet, "fields").items).toEqual([{ label: "Edição", value: "Ana" }]);
  });

  test("a word fixed on the card changes the scene, and what a person adds after the work stays as their words", () => {
    const { card } = onCard(BILINGUAL);
    const fixed = `${card.replace("small batches", "tiny batches")}\n\nPasta: https://drive.example.com/torra`;
    const sheet = readCardSheet(fixed, PT);
    expect(one(sheet, "timeline").items[1]?.text).toContain("tiny batches");
    expect(sheet?.at(-1)).toMatchObject({ source: "Pasta: https://drive.example.com/torra" });
    expect(JSON.stringify(sheet)).not.toContain("[Bloco:");
  });
});

describe("cards written before, and by agents by hand, are drawn too", () => {
  test("the one-line scenes the panel used to write", () => {
    const sheet = readCardSheet(
      `Legenda:\nTrês erros no seu espresso\n\n10 dicas na bio\n\nRoteiro (rápido · selfie):\n[00-08s] (Gancho) Você moe na hora? | Nota: close no moedor | Tela: 92 GRAUS\n[08-12s] Salva para depois\n  Corte: Encurtar 2s\n\n${sheetTag(ID)}`,
      PT,
    );
    expect(one(sheet, "copy").text).toBe("Três erros no seu espresso\n\n10 dicas na bio");
    expect(one(sheet, "timeline").items).toMatchObject([
      { time: "00-08", stage: "Gancho", text: "Você moe na hora?", note: "close no moedor", screen: "92 GRAUS" },
      { time: "08-12", text: "Salva para depois", flagged: true, note: "Encurtar 2s" },
    ]);
  });

  test.each([
    [
      "CENA N (time) | title",
      "ROTEIRO CENA A CENA\n\nCENA 1 (00-03s) | Abertura\nTela: AURORA\nFala (EN): We roast daily.\nFala (PT): A gente torra todo dia.\nTake: fachada\n\nCENA 2 (03-08s) | Torra\nFala (EN): Small batches.\nFala (PT): Lotes pequenos.\nTake: grãos",
      {
        time: "00-03",
        stage: "Abertura",
        text: "We roast daily.\nPT: A gente torra todo dia.",
        note: "fachada",
        screen: "AURORA",
      },
    ],
    [
      "numbered, with dashes",
      "ROTEIRO POR BLOCO (~20s)\n\n1. [00-03s] We roast daily.\n- Tela: AURORA\n- Direção: fachada\n\n2. [03-08s] Small batches.\n- Tela: LOTES",
      { time: "00-03", text: "We roast daily.", note: "fachada", screen: "AURORA" },
    ],
    [
      "a spoken stretch and the clip it takes",
      'DIREÇÃO DE CORTES\n\n0 a 3 s · "We roast daily."\nVídeo 3, de 8 a 12 s: fachada.\n\n3 a 5 s · "Small batches."\nVídeo 1, de 0 a 5 s: grãos.',
      { time: "0-3", text: "We roast daily.", note: "Vídeo 3, de 8 a 12 s: fachada." },
    ],
    [
      "blocks with a quote and no time",
      "**BLOCO 1**\n> **NARRAÇÃO:** We roast daily.\n\nCENA: fachada.\n\n**BLOCO 2**\n> **NARRAÇÃO:** Small batches.\n\nCENA: grãos.",
      { time: "1", text: "We roast daily.", note: "fachada." },
    ],
  ])("%s", (_, text, first) => {
    const script = one(readCardSheet(text, PT), "timeline");
    expect(script.items).toHaveLength(2);
    expect(script.items[0]).toMatchObject(first);
  });

  test("a card of before this shape: the caption ends where the tags start, the script's brackets are its style", () => {
    const pieces = readCardSheet(
      `Legenda:\nRoasted on Monday.\n\n#Aurora\n\nTags: Reel · Café\n\nGancho (EN): 18 mornings, one roast.\n\nRoteiro (2 cenas) (Firme · Letra grande (duas palavras)):\n[00-03] (Abertura) We roast daily. PT: A gente torra. | Nota: fachada | Tela: AURORA\n[03-08] (Torra) Small batches.\n\n${sheetTag(ID)}`,
      PT,
    );
    expect(one(pieces, "copy").text).toBe("Roasted on Monday.\n\n#Aurora");
    expect(one(pieces, "tags").items).toEqual(["Reel", "Café"]);
    expect(one(pieces, "hook").text.before).toBe("18 mornings, one roast.");
    const script = one(pieces, "timeline");
    expect([script.label, script.style]).toEqual(["Roteiro (2 cenas)", "Firme · Letra grande (duas palavras)"]);
  });

  test("a hook that opens with a number is a hook, never a slide", () => {
    const pieces = readCardSheet(
      `### Gancho (EN)\n**18 mornings, one roast.**\nPT: 18 manhãs, uma torra.\n\n${sheetTag(ID)}`,
      PT,
    );
    expect(one(pieces, "hook").text.before).toBe("18 mornings, one roast.\nPT: 18 manhãs, uma torra.");
  });

  test("a person's own words stay an article: a link, a request, a list of facts, one scene", () => {
    for (const own of [
      "",
      "https://drive.example.com/pasta",
      "Fazer o post de Natal.\n\nPrazo: sexta\nEditor: Ana",
      "## Referências\n- [Aurora](https://aurora.example.com)\n\nUsar a foto da fachada.",
      "[00-03] só esta cena muda",
    ])
      expect(readCardSheet(own, PT)).toBeNull();
  });
});

describe("the words around it", () => {
  test("a translation under a text is told apart, one with nothing over it is the text", () => {
    expect(splitSupport("Come in.\nPT: Entra.")).toEqual({ main: "Come in.", support: "PT: Entra." });
    expect(splitSupport("PT: Entra.")).toEqual({ main: "PT: Entra.", support: "" });
    expect(splitSupport("Preço: R$ 10\nEntra.")).toEqual({ main: "Preço: R$ 10\nEntra.", support: "" });
  });

  test("a preview line has none of the marks, and the tag never shows", () => {
    expect(sheetPlain("### Roteiro\n\n**[00-03] Gancho**\nOi\n_nota_")).toBe("Roteiro\n\n[00-03] Gancho\nOi\nnota");
    expect(withoutSheetTag(`Oi\n\n${sheetTag(ID)}\n\nTchau`)).toBe("Oi\n\nTchau");
  });
});
