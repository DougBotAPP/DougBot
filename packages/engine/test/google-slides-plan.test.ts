import { describe, expect, test } from "bun:test";
import {
  planSlides,
  presentationRef,
  type RawElement,
  type RawPresentation,
  readPresentation,
  replacesSlidesEdit,
  requestsBack,
  slidePreview,
  stillThere,
  withAfter,
  withNames,
} from "../src/connectors/native/google/slides-plan";
import { box } from "./google-slides-fixtures";

/** One edit of a presentation, run on a copy (docs/adr/doug-0220-google-slides-edits.md). */

const words = (text: string) => ({
  textElements: text ? [{ endIndex: text.length + 1, textRun: { content: `${text}\n`, style: {} } }] : [],
});
const table = (objectId: string, rows: string[][]): RawElement => ({
  objectId,
  table: { tableRows: rows.map((r) => ({ tableCells: r.map((c) => ({ text: words(c) })) })) },
});
const deck = (over: Partial<RawPresentation> = {}): RawPresentation => ({
  presentationId: "p",
  title: "Plano",
  revisionId: "r1",
  slides: [
    {
      objectId: "s1",
      pageElements: [box("t1", "Título velho", "TITLE"), box("b1", "Um\nDois", "BODY")],
      slideProperties: { notesPage: { pageElements: [box("n1", "Lembrar do preço", "BODY")] } },
    },
    {
      objectId: "s2",
      pageElements: [
        table("tb", [
          ["Mês", "Valor"],
          ["Janeiro", "10"],
          ["Março", "30"],
        ]),
        { objectId: "g", elementGroup: { children: [box("g1", "Dentro do grupo")] } },
      ],
    },
  ],
  ...over,
});
const plan = (...requests: Record<string, unknown>[]) => planSlides(deck(), withNames(requests, "new")).changes;
const replace = (objectId: string, text: string) => [
  { deleteText: { objectId, textRange: { type: "ALL" } } },
  { insertText: { objectId, insertionIndex: 0, text } },
];
const cell = (rowIndex: number, columnIndex: number) => ({ rowIndex, columnIndex });

describe("what an edit changes, thing by thing", () => {
  test("an old text taken out and a new one put in is one change of that text", () => {
    expect(plan(...replace("t1", "Título novo"))).toMatchObject([
      { kind: "text", objectId: "t1", slide: 1, role: "TITLE", old: "Título velho", text: "Título novo" },
    ]);
    expect(slidePreview(plan(...replace("t1", "Título novo"))[0] as never)).toMatchObject({
      kind: "replace",
      before: { text: "Título velho" },
      after: { text: "Título novo" },
      slide: { number: 1, what: "text", pageId: "s1" },
    });
  });

  test("a new slide with its words is one change, and what was numbered after it moves", () => {
    const made = plan(
      {
        createSlide: {
          insertionIndex: 1,
          placeholderIdMappings: [{ layoutPlaceholder: { type: "TITLE" }, objectId: "nt" }],
        },
      },
      { insertText: { objectId: "nt", text: "Segundo slide" } },
      { insertText: { objectId: "tb", cellLocation: cell(1, 1), insertionIndex: 2, text: "0" } },
    );
    expect(made).toMatchObject([
      { kind: "slide_added", objectId: "new_0", slide: 2, text: "Segundo slide" },
      { kind: "text", cell: { row: 1, column: 1 }, slide: 3, old: "10", text: "100" },
    ]);
  });

  test("a slide or a group taken out shows every word it had, even cleared first", () => {
    expect(
      plan({ deleteText: { objectId: "b1", textRange: { type: "ALL" } } }, { deleteObject: { objectId: "s1" } }),
    ).toMatchObject([{ kind: "slide_removed", slide: 1, old: "Título velho\nUm\nDois\nLembrar do preço", text: "" }]);
    expect(plan({ deleteObject: { objectId: "g" } })).toMatchObject([{ kind: "item_removed", old: "Dentro do grupo" }]);
  });

  test("a slide taken out has the number people saw it with, whatever the edit put before it", () => {
    expect(plan({ createSlide: { insertionIndex: 0 } }, { deleteObject: { objectId: "s2" } })).toMatchObject([
      { kind: "slide_added", slide: 1 },
      { kind: "slide_removed", slide: 2 },
    ]);
  });

  test("a table row taken out shows its words, and the rows under it aren't told as changed", () => {
    expect(plan({ deleteTableRow: { tableObjectId: "tb", cellLocation: cell(1, 0) } })).toMatchObject([
      { kind: "item_removed", slide: 2, old: "Janeiro\n10" },
    ]);
    expect(plan({ deleteTableColumn: { tableObjectId: "tb", cellLocation: cell(0, 1) } })).toMatchObject([
      { kind: "item_removed", old: "Valor\n10\n30" },
    ]);
  });

  test("a row put in the middle: its words, and a text under it by where it ends up", () => {
    const made = plan(
      { insertTableRows: { tableObjectId: "tb", cellLocation: cell(1, 0), insertBelow: true, number: 1 } },
      { insertText: { objectId: "tb", cellLocation: cell(2, 0), text: "Fevereiro" } },
      { insertText: { objectId: "tb", cellLocation: cell(3, 1), insertionIndex: 2, text: "0" } },
    );
    expect(made).toHaveLength(3);
    expect(made).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "text", cell: { row: 2, column: 0 }, old: "", text: "Fevereiro" }),
        expect.objectContaining({ kind: "text", cell: { row: 3, column: 1 }, old: "30", text: "300" }),
        expect.objectContaining({ kind: "look", objectId: "s2" }),
      ]),
    );
  });

  test("replaceAllText reaches every slide, never the notes, and what it wrote isn't a pattern", () => {
    expect(
      plan({ replaceAllText: { containsText: { text: "do" }, replaceText: "$&" } }).map((c) => [c.objectId, c.text]),
    ).toEqual([["b1", "Um\n$&is"]].concat([["g1", "Dentro $& grupo"]]));
  });

  test("notes, looks and a text's style are each told as what they are", () => {
    expect(plan({ insertText: { objectId: "n1", text: "Não " } })).toMatchObject([
      { kind: "text", role: "NOTES", slide: 1 },
    ]);
    expect(plan({ updatePageProperties: { objectId: "s2", pageProperties: {}, fields: "*" } })).toMatchObject([
      { kind: "look", slide: 2 },
    ]);
    const [bold] = plan({ updateTextStyle: { objectId: "t1", style: { bold: true }, fields: "bold" } });
    expect(slidePreview(bold as never).kind).toBe("format");
  });

  test("the original changed after it was duplicated is told, and so is the copy, each as itself", () => {
    const copy = { duplicateObject: { objectId: "s1", objectIds: { s1: "copy1", t1: "copy_t1" } } };
    expect(plan(copy, ...replace("t1", "Mudou no original"))).toMatchObject([
      { kind: "text", objectId: "t1", slide: 1, text: "Mudou no original" },
      { kind: "slide_added", objectId: "copy1", slide: 2, text: "Título velho\nUm\nDois\nLembrar do preço" },
    ]);
    expect(plan(copy, ...replace("copy_t1", "Só na cópia"))).toMatchObject([
      { kind: "slide_added", text: "Só na cópia\nUm\nDois\nLembrar do preço" },
    ]);
    expect(plan({ duplicateObject: { objectId: "g" } })).toMatchObject([
      { kind: "item_added", text: "Dentro do grupo" },
    ]);
  });

  test("replaceAllText is written slide by slide, so nothing outside the card is reached", () => {
    const all = { containsText: { text: "velho" }, replaceText: "novo" };
    const { requests, changes } = planSlides(deck(), [{ replaceAllText: all }]);
    expect(changes).toMatchObject([{ objectId: "t1", text: "Título novo" }]);
    expect(requests).toEqual([{ replaceAllText: { ...all, pageObjectIds: ["s1", "s2"] } }]);
    expect(planSlides(deck(), [{ replaceAllText: { ...all, pageObjectIds: [] } }]).requests).toEqual(requests);
  });

  test("a merged cell is read where Google says it is, and its table keeps its rows", () => {
    const merged = deck();
    const cells = [
      { text: words("A"), columnSpan: 2 },
      { text: words("B"), location: { columnIndex: 2 } },
      { text: words("C"), location: { columnIndex: 3 } },
    ];
    merged.slides?.[1]?.pageElements?.splice(0, 1, { objectId: "tb", table: { tableRows: [{ tableCells: cells }] } });
    const clear = { deleteText: { objectId: "tb", cellLocation: cell(0, 2), textRange: { type: "ALL" } } };
    expect(planSlides(merged, [clear]).changes).toMatchObject([{ old: "B", cell: { row: 0, column: 2 } }]);
    expect(() => planSlides(merged, [{ deleteTableRow: { tableObjectId: "tb", cellLocation: cell(0, 0) } }])).toThrow(
      "merged cells",
    );
  });

  test("a slide that changes place says from where to where, and an address says itself", () => {
    const [moved] = plan({ updateSlidesPosition: { slideObjectIds: ["s2"], insertionIndex: 0 } });
    expect(slidePreview(moved as never)).toMatchObject({ after: { text: "2 → 1" }, slide: { what: "slide_moved" } });
    const link = { link: { url: "https://exemplo.test/pagar" } };
    const [linked] = plan({ updateTextStyle: { objectId: "t1", style: link, fields: "link" } });
    expect(slidePreview(linked as never).slide?.links).toEqual(["https://exemplo.test/pagar"]);
    const picture = { url: "https://exemplo.test/foto.png", elementProperties: { pageObjectId: "s1" } };
    expect(plan({ createImage: picture })).toMatchObject([{ kind: "item_added", links: [picture.url] }]);
  });

  test("the same words written again are told: their link and styles are gone", () => {
    expect(plan(...replace("t1", "Título velho"))).toMatchObject([
      { kind: "text", old: "Título velho", text: "Título velho" },
    ]);
  });

  test("a long text shows the piece that changes, not its two ends", () => {
    const long = deck();
    const start = "palavra ".repeat(120);
    const middle = "sem multa de cancelamento ";
    const text = `${start}${middle}${start}`;
    long.slides?.[0]?.pageElements?.splice(1, 1, box("b1", text, "BODY"));
    const cut = { type: "FIXED_RANGE", startIndex: start.length, endIndex: start.length + middle.length };
    const [change] = planSlides(long, [{ deleteText: { objectId: "b1", textRange: cut } }]).changes;
    const shown = slidePreview(change as never);
    expect(shown.before.text.trim()).toBe("sem multa de cancelamento");
    expect(shown.before.lead).toMatch(/^….*palavra $/);
    expect(shown.after.text.trim()).toBe("");
    expect(() => plan({ insertText: { objectId: "b1", text: "x".repeat(7000) } })).toThrow("too long");
  });

  test("made and taken out by the same edit is nothing", () => {
    expect(() => plan({ createSlide: { objectId: "tmp1" } }, { deleteObject: { objectId: "tmp1" } })).toThrow(
      "change nothing",
    );
  });

  test.each([
    ["a text that isn't there", { insertText: { objectId: "nope", text: "x" } }],
    [
      "a range past its text",
      { deleteText: { objectId: "t1", textRange: { type: "FIXED_RANGE", startIndex: 0, endIndex: 99 } } },
    ],
    ["a layout or a master", { updatePageProperties: { objectId: "layout1", pageProperties: {}, fields: "*" } }],
    ["a pattern", { replaceAllText: { containsText: { text: ".*", searchByRegex: true }, replaceText: "" } }],
    ["words that aren't there", { replaceAllText: { containsText: { text: "nada disso" }, replaceText: "" } }],
    [
      "a layout among the pages",
      { replaceAllText: { containsText: { text: "Um" }, replaceText: "", pageObjectIds: ["s1", "layout1"] } },
    ],
    ["a picture swapped", { replaceImage: { imageObjectId: "b1", url: "https://exemplo.test/x.png" } }],
    ["a comment", { insertComment: { objectId: "s1", content: "oi" } }],
    ["fields Google reads another way", { deleteTableRow: { tableObjectId: "tb", cell_location: { row_index: 1 } } }],
    ["two kinds in one", { insertText: { objectId: "t1", text: "x" }, deleteObject: { objectId: "s2" } }],
    ["something that isn't a request", { "drop table": {} }],
  ])("refused before Google: %s", (_what, request) => {
    expect(() => planSlides(deck(), [request])).toThrow("Nothing was changed.");
  });

  test("links and ids", () => {
    const id = "1AbCdEfGhIjKl";
    for (const given of [
      id,
      `https://docs.google.com/presentation/d/${id}/edit#slide=id.p`,
      `https://docs.google.com/presentation/u/1/d/${id}`,
    ])
      expect(presentationRef(given)).toBe(id);
    expect(() => presentationRef(`https://docs.google.com/document/d/${id}/edit`)).toThrow("Google Slides link");
  });
});

describe("putting it back", () => {
  test("only the piece that differs is written, with the styles it had", () => {
    const [change] = plan({ insertText: { objectId: "b1", insertionIndex: 7, text: " e três" } });
    const now = deck();
    now.slides?.[0]?.pageElements?.splice(1, 1, box("b1", "Um\nDois e três", "BODY"));
    const [kept] = withAfter([change as never], now, true);
    const model = readPresentation(now);
    expect(stillThere(now, model, kept as never, [kept as never])).toBe(true);
    expect(requestsBack(model, [kept as never])).toEqual([
      { deleteText: { objectId: "b1", textRange: { type: "FIXED_RANGE", startIndex: 7, endIndex: 14 } } },
      {
        updateTextStyle: {
          objectId: "b1",
          textRange: { type: "FIXED_RANGE", startIndex: 0, endIndex: 7 },
          style: {},
          fields: "*",
        },
      },
    ]);
  });

  test("a cell whose row moved isn't another row's, though its words are the same", () => {
    const edit = plan(
      ...replace("tb", "Sim").map((r) =>
        Object.fromEntries(Object.entries(r).map(([k, b]) => [k, { ...b, cellLocation: cell(1, 1) }])),
      ),
    );
    const withRows = (rows: string[][]) => {
      const d = deck();
      d.slides?.[1]?.pageElements?.splice(0, 1, table("tb", rows));
      return d;
    };
    const left = withRows([
      ["Mês", "Valor"],
      ["Janeiro", "Sim"],
      ["Março", "30"],
    ]);
    const kept = withAfter(edit, left, true);
    expect(stillThere(left, readPresentation(left), kept[0] as never, kept)).toBe(true);
    const later = withRows([
      ["Mês", "Valor"],
      ["Caio", "Sim"],
      ["Janeiro", "Sim"],
      ["Março", "30"],
    ]);
    expect(stillThere(later, readPresentation(later), kept[0] as never, kept)).toBe(false);
  });

  test("something added is only kept a way back when nobody else can have written in it", () => {
    const edit = plan({ createSlide: { objectId: "novo1", insertionIndex: 0 } });
    const now = deck();
    now.slides?.unshift({ objectId: "novo1", pageElements: [box("foto", "da Ana")] });
    expect(withAfter(edit, now, false)[0]?.after).toBeUndefined();
    expect(withAfter(edit, now, true)[0]?.after).toBeTruthy();
  });

  test("an emoji for another goes back whole", () => {
    const change = { kind: "text", objectId: "t1", slide: 1, role: null, old: "Oi 😀", text: "Oi 😁", after: "x" };
    const now = deck();
    now.slides?.[0]?.pageElements?.splice(0, 1, box("t1", "Oi 😁", "TITLE"));
    expect(requestsBack(readPresentation(now), [change as never])).toEqual([
      { deleteText: { objectId: "t1", textRange: { type: "FIXED_RANGE", startIndex: 3, endIndex: 5 } } },
      { insertText: { objectId: "t1", insertionIndex: 3, text: "😀" } },
    ]);
  });

  test("never for a removal, a look, a text Google left another way, or one that lost a slide number", () => {
    const keeps = (now: RawPresentation, ...requests: Record<string, unknown>[]) =>
      withAfter(plan(...requests), now, true).map((c) => Boolean(c.after));
    expect(keeps(deck(), { deleteObject: { objectId: "g" } })).toEqual([false]);
    expect(keeps(deck(), { updatePageProperties: { objectId: "s2", fields: "*" } })).toEqual([false]);
    expect(keeps(deck(), ...replace("t1", "Outro"))).toEqual([false]);
    const change = { kind: "text", objectId: "t1", slide: 1, role: null, old: "Página \uFFFC", text: "Título velho" };
    expect(withAfter([change as never], deck(), true)[0]?.after).toBeUndefined();
  });
});

test("a newer request takes an older one's place only when it changes the same things again", () => {
  const ask = (...requests: Record<string, unknown>[]) => {
    const { changes, seen } = planSlides(deck(), withNames(requests, "new"));
    return {
      tool: "google_slides_slides_edit",
      params: { presentation: "1AbCdEfGhIjKl", revision_id: "r1", requests },
      preview: { target: { kind: "google_slides" }, changes: changes.map((c, i) => slidePreview(c, false, seen[i])) },
    };
  };
  const title = ask(...replace("t1", "Novo"));
  expect(replacesSlidesEdit(ask(...replace("t1", "Outro")), title)).toBe(true);
  expect(replacesSlidesEdit(ask(...replace("b1", "Corpo")), title)).toBe(false);
  expect(replacesSlidesEdit(title, ask(...replace("t1", "Novo"), ...replace("b1", "Corpo")))).toBe(false);
  const elsewhere = { ...title, params: { ...title.params, presentation: "1OutraApresentacao" } };
  expect(replacesSlidesEdit(elsewhere, title)).toBe(false);
});

test("taking back an image insertion and its layout restores the previous image's transform", () => {
  const raw = deck();
  const photo = {
    objectId: "photo",
    image: {},
    transform: { scaleX: 0.8, scaleY: 0.9, translateX: 12700, translateY: 25400, unit: "EMU" },
  };
  raw.slides?.[0]?.pageElements?.push(photo);
  const updatePageElementTransform = {
    objectId: "photo",
    applyMode: "ABSOLUTE",
    transform: { scaleX: 1, scaleY: 1, translateX: 50, translateY: 0, unit: "PT" },
  };
  const changes = planSlides(
    raw,
    withNames(
      [
        {
          createImage: {
            objectId: "photoNew",
            url: "https://example.test/photo.png",
            elementProperties: { pageObjectId: "s1" },
          },
        },
        { updatePageElementTransform },
      ],
      "new",
    ),
  ).changes;
  expect(requestsBack(readPresentation(raw), changes)).toContainEqual({
    updatePageElementTransform: { objectId: "photo", applyMode: "ABSOLUTE", transform: photo.transform },
  });
});
