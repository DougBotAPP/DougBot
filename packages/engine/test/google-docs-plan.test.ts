import { describe, expect, test } from "bun:test";
import {
  applyRequests,
  documentRef,
  expectText,
  inverseOf,
  inverseWithout,
  placesOf,
  previewOf,
  type RawDocument,
  readDocument,
  requestsFor,
  resolveMoved,
  resolveOperations,
} from "../src/connectors/native/google/docs-plan";
import { NativeError } from "../src/connectors/native/types";
import { fakeDoc } from "./google-docs-fixtures";

const textAfter = (doc: RawDocument, changes: ReturnType<typeof resolveOperations>) => {
  const model = readDocument(doc);
  return applyRequests(model, requestsFor(changes, model.tabId))
    .filter((c) => c !== null)
    .join("");
};

const refusal = (fn: () => unknown) => {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(NativeError);
    return (error as NativeError).message;
  }
  throw new Error("expected a refusal");
};

/** An edit made on a document, and its inverse where it stands once the document reads `now`. */
const placedIn = (before: string[], operations: Parameters<typeof resolveOperations>[1], now: RawDocument) => {
  const model = readDocument(fakeDoc(before));
  const changes = resolveOperations(model, operations);
  const inverse = inverseOf(changes, applyRequests(model, requestsFor(changes, model.tabId)));
  return placesOf(readDocument(now), inverse);
};
const undoneTo = (now: RawDocument, places: ReturnType<typeof placesOf>) =>
  textAfter(
    now,
    places.filter((c) => c !== null),
  );

describe("What an edit wrote, found again in a document that moved", () => {
  test("a word the document has many times: only the one the edit wrote", () => {
    const now = fakeDoc(["Nova linha.", "Ana: sim", "Bia: sim", "Caio: sim", "Fim da lista."]);
    const places = placedIn(
      ["Ana: sim", "Bia: não", "Caio: sim", "Fim."],
      [{ type: "replace_text", find: "não", replace: "sim" }],
      now,
    );
    expect(undoneTo(now, places)).toBe("Nova linha.\nAna: sim\nBia: não\nCaio: sim\nFim da lista.\n");
    // The one it wrote is gone and others alike stay: never one of theirs.
    const gone = placedIn(
      ["Ana: sim", "Bia: não", "Caio: sim", "Fim."],
      [{ type: "replace_text", find: "não", replace: "sim" }],
      fakeDoc(["Ana: sim", "Bia: talvez", "Caio: sim", "Fim."]),
    );
    expect(gone).toEqual([null]);
  });

  test("lines all alike: told by which one it was, and given up once one of them goes", () => {
    const edit: Parameters<typeof resolveOperations>[1] = [{ type: "replace_text", find: "[z]", replace: "[x]" }];
    const alike = (n: number) => Array.from({ length: n }, () => "[x] item igual aos outros da lista, sem diferença");
    const lines = [...alike(2), "[z] item igual aos outros da lista, sem diferença", ...alike(2)];
    const now = fakeDoc(["Título", ...alike(5)]);
    expect(undoneTo(now, placedIn(lines, edit, now)).split("\n")[3]).toStartWith("[z]");
    expect(placedIn(lines, edit, fakeDoc(["Título", ...alike(4)]))).toEqual([null]);
  });

  test("deleted text goes back to its place, and nowhere once that place was rewritten", () => {
    const before = ["O contrato vence em março e renova sozinho todo ano."];
    const edit: Parameters<typeof resolveOperations>[1] = [{ type: "delete_text", find: " e renova sozinho" }];
    const now = fakeDoc(["Aviso.", "Atenção: o contrato vence em março todo ano, salvo aviso."]);
    expect(undoneTo(now, placedIn(before, edit, now))).toBe(
      "Aviso.\nAtenção: o contrato vence em março e renova sozinho todo ano, salvo aviso.\n",
    );
    expect(placedIn(before, edit, fakeDoc(["O contrato vence em março, uma vez por ano."]))).toEqual([null]);
  });

  test("a style goes back only while it is the one the edit set, on the excerpt's own paragraph", () => {
    const styled = (paragraphs: string[], bold: boolean) => {
      const doc = fakeDoc(paragraphs);
      const last = doc.tabs?.[0]?.documentTab?.body?.content?.at(-1)?.paragraph?.elements?.[0];
      if (last?.textRun) last.textRun.textStyle = { bold };
      return doc;
    };
    const edit: Parameters<typeof resolveOperations>[1] = [{ type: "format", find: "Valor total", bold: true }];
    const [kept] = placedIn(["Abertura", "Valor total"], edit, styled(["Abertura maior", "Valor total"], true));
    expect(kept).toMatchObject({ kind: "restore", start: 16, end: 27 });
    expect(kept?.restore?.runs).toEqual([{ start: 16, end: 27, bold: null, italic: null }]);
    expect(placedIn(["Abertura", "Valor total"], edit, styled(["Abertura maior", "Valor total"], false))).toEqual([
      null,
    ]);
  });
});

describe("Google Docs edit plan", () => {
  test("a link with /document/d/<id>/ and ?tab=, or a bare id", () => {
    expect(documentRef("https://docs.google.com/document/d/1AbC_def-GHIjkl/edit?tab=t.k2x#heading=h.1")).toEqual({
      documentId: "1AbC_def-GHIjkl",
      tabId: "t.k2x",
    });
    expect(documentRef("https://docs.google.com/document/u/1/d/1AbC_def-GHIjkl/edit")).toEqual({
      documentId: "1AbC_def-GHIjkl",
      tabId: null,
    });
    expect(documentRef("1AbC_def-GHIjkl")).toEqual({ documentId: "1AbC_def-GHIjkl", tabId: null });
    expect(refusal(() => documentRef("https://example.com/x"))).toContain("isn't a Google Docs link");
  });

  test("reads numbered paragraphs with their indexes and the tab", () => {
    const model = readDocument(fakeDoc(["Título", "Primeiro parágrafo."]));
    expect(model.tabId).toBe("t.0");
    expect(model.paragraphs.map((p) => [p.n, p.start, p.end, p.text])).toEqual([
      [1, 1, 8, "Título"],
      [2, 8, 28, "Primeiro parágrafo."],
    ]);
    expect(model.bodyEnd).toBe(28);
    expect(refusal(() => readDocument(fakeDoc(["a"]), "t.nope"))).toContain('no tab "t.nope"');
  });

  test("an excerpt is found once, or refused when missing or ambiguous", () => {
    const doc = fakeDoc(["O prazo é sexta.", "O prazo é sexta também."]);
    const model = readDocument(doc);
    const missing = refusal(() => resolveOperations(model, [{ type: "replace_text", find: "segunda", replace: "x" }]));
    expect(missing).toContain("isn't in the document");
    expect(
      refusal(() => resolveOperations(model, [{ type: "replace_text", find: "O prazo é sexta", replace: "x" }])),
    ).toContain("appears 2 times");
    const [change] = resolveOperations(model, [{ type: "replace_text", find: "sexta também", replace: "segunda" }]);
    expect(change).toMatchObject({ kind: "replace", start: 28, end: 40, old: "sexta também", text: "segunda" });
  });

  test("never removes the body's last line break, and refuses overlapping operations", () => {
    const model = readDocument(fakeDoc(["Fim."]));
    expect(refusal(() => resolveOperations(model, [{ type: "delete_text", find: "Fim.\n" }]))).toContain(
      "last line break",
    );
    const two = readDocument(fakeDoc(["Um dois três."]));
    expect(
      refusal(() =>
        resolveOperations(two, [
          { type: "replace_text", find: "dois", replace: "2" },
          { type: "format", find: "dois três", bold: true },
        ]),
      ),
    ).toContain("touch the same text");
  });

  test("requests go from the last place to the first and carry the tab", () => {
    const doc = fakeDoc(["Alfa beta.", "Gama delta."]);
    const model = readDocument(doc);
    const changes = resolveOperations(model, [
      { type: "replace_text", find: "beta", replace: "BETA!" },
      { type: "insert_text", after: "Gama", text: " nova" },
      { type: "delete_text", find: "Alfa " },
      { type: "format", find: "delta", bold: true, heading: "HEADING_2" },
    ]);
    const requests = requestsFor(changes, model.tabId);
    expect(requests).toEqual([
      {
        updateTextStyle: {
          range: { startIndex: 17, endIndex: 22, tabId: "t.0" },
          textStyle: { bold: true },
          fields: "bold",
        },
      },
      {
        updateParagraphStyle: {
          range: { startIndex: 17, endIndex: 22, tabId: "t.0" },
          paragraphStyle: { namedStyleType: "HEADING_2" },
          fields: "namedStyleType",
        },
      },
      { insertText: { location: { index: 16, tabId: "t.0" }, text: " nova" } },
      { deleteContentRange: { range: { startIndex: 6, endIndex: 10, tabId: "t.0" } } },
      { insertText: { location: { index: 6, tabId: "t.0" }, text: "BETA!" } },
      { deleteContentRange: { range: { startIndex: 1, endIndex: 6, tabId: "t.0" } } },
    ]);
    expect(textAfter(doc, changes)).toBe("BETA!.\nGama nova delta.\n");
  });

  test("insert_text without an anchor goes before the last line break", () => {
    const doc = fakeDoc(["Texto."]);
    const changes = resolveOperations(readDocument(doc), [{ type: "insert_text", text: " Mais." }]);
    expect(changes[0]).toMatchObject({ kind: "insert", start: 7 });
    expect(textAfter(doc, changes)).toBe("Texto. Mais.\n");
  });

  test("the preview's before and after are what applying the requests gives", () => {
    const doc = fakeDoc(["O contrato vence em março de 2027 e renova sozinho.", "Assinado: Ana."]);
    const model = readDocument(doc);
    const changes = resolveOperations(model, [
      { type: "replace_text", find: "março de 2027", replace: "junho de 2027" },
      { type: "delete_text", find: " e renova sozinho" },
      { type: "insert_text", after: "Assinado: Ana", text: " e Bruno" },
    ]);
    const preview = previewOf(model, changes, model.tabId);
    expect(preview.map((c) => c.kind)).toEqual(["replace", "delete", "insert"]);
    expect(preview[0]?.before).toEqual({
      lead: "O contrato vence em ",
      text: "março de 2027",
      tail: " e renova sozinho.\nAssinado: Ana.\n",
    });
    expect(preview[0]?.after.text).toBe("junho de 2027");
    expect(preview[1]?.before.text).toBe(" e renova sozinho");
    expect(preview[1]?.after.text).toBe("");
    expect(preview[2]?.after).toEqual({
      lead: "O contrato vence em junho de 2027.\nAssinado: Ana",
      text: " e Bruno",
      tail: ".\n",
    });
    // Every after, put together with its context, is a piece of the text the requests leave.
    const applied = textAfter(doc, changes);
    expect(applied).toBe("O contrato vence em junho de 2027.\nAssinado: Ana e Bruno.\n");
    for (const c of preview) expect(applied).toContain(`${c.after.lead}${c.after.text}${c.after.tail}`);
  });

  test("the inverse changes put the text and the styles back", () => {
    const doc = fakeDoc(["Alfa beta.", "Gama delta."]);
    const model = readDocument(doc);
    const changes = resolveOperations(model, [
      { type: "replace_text", find: "beta", replace: "BETA!" },
      { type: "insert_text", after: "Gama", text: " nova" },
      { type: "delete_text", find: "Alfa " },
      { type: "format", find: "delta", italic: true, bullets: true },
    ]);
    const after = textAfter(doc, changes);
    // The document as the edit left it, read back as Google would give it.
    const edited = fakeDoc(after.split("\n").slice(0, -1), "rev-2");
    const inverse = inverseOf(changes);
    // In the order of the places the edit changed: "Alfa " and "beta" both go back at index 1, "Alfa " first.
    expect(inverse.map((c) => [c.kind, c.start, c.end, c.old, c.text])).toEqual([
      ["insert", 1, 1, "", "Alfa "],
      ["replace", 1, 6, "BETA!", "beta"],
      ["delete", 12, 17, " nova", ""],
      ["restore", 18, 23, "delta", "delta"],
    ]);
    const editedPreview = previewOf(readDocument(edited), inverse, "t.0");
    expect(editedPreview.map((c) => c.after.text)).toEqual(["Alfa ", "beta", "", "delta"]);
    const undone = textAfter(edited, inverse);
    for (const c of editedPreview) expect(undone).toContain(`${c.after.lead}${c.after.text}${c.after.tail}`);
    expect(textAfter(edited, inverse)).toBe("Alfa beta.\nGama delta.\n");
    const editedModel = readDocument(edited);
    const back = requestsFor(inverse, editedModel.tabId);
    // Italic back to what the paragraph's style says (no value in the mask's field), the bullets it never had gone.
    expect(back).toContainEqual({
      updateTextStyle: { range: { startIndex: 18, endIndex: 23, tabId: "t.0" }, textStyle: {}, fields: "italic" },
    });
    expect(back).toContainEqual({ deleteParagraphBullets: { range: { startIndex: 8, endIndex: 25, tabId: "t.0" } } });
  });

  test("an excerpt across a table cell's edge is refused", () => {
    const cell = (start: number, text: string) => ({
      content: [
        {
          startIndex: start,
          endIndex: start + text.length + 1,
          paragraph: {
            elements: [{ startIndex: start, endIndex: start + text.length + 1, textRun: { content: `${text}\n` } }],
          },
        },
      ],
    });
    const empty = (at: number) => ({
      startIndex: at,
      endIndex: at + 1,
      paragraph: { elements: [{ startIndex: at, endIndex: at + 1, textRun: { content: "\n" } }] },
    });
    const doc: RawDocument = {
      documentId: "doc-abcdefghij",
      title: "T",
      revisionId: "r",
      body: {
        content: [
          empty(1),
          { startIndex: 2, endIndex: 20, table: { tableRows: [{ tableCells: [cell(4, "um"), cell(8, "dois")] }] } },
          empty(20),
        ],
      },
    };
    const model = readDocument(doc);
    expect(model.tabId).toBeNull();
    expect(resolveOperations(model, [{ type: "replace_text", find: "dois", replace: "três" }])[0]).toMatchObject({
      start: 8,
      end: 12,
    });
    expect(refusal(() => resolveOperations(model, [{ type: "delete_text", find: "um\ndois" }]))).toContain(
      "table cell",
    );
  });
});

describe("a short excerpt between two that this round already changed", () => {
  const asked = [{ type: "replace_text" as const, find: "sim", replace: "talvez" }];
  const card = readDocument(fakeDoc(["Ana: não", "sim", "Bia: não"]));
  const shown = previewOf(card, resolveOperations(card, asked), "t.0");
  const now = fakeDoc(["Ana: quem sabe", "sim", "Caio: nunca"], "rev-3");
  const wrote = (operations: Parameters<typeof resolveOperations>[1]) =>
    placedIn(["Ana: não", "sim", "Bia: não"], operations, now).filter((c) => c !== null);

  test("is still found when the changes around it are ours, and not when they are someone's", () => {
    const ours = wrote([
      { type: "replace_text", find: "Ana: não", replace: "Ana: quem sabe" },
      { type: "replace_text", find: "Bia: não", replace: "Caio: nunca" },
    ]);
    expect(ours).toHaveLength(2);
    expect(resolveMoved(readDocument(now), asked, shown, ours)).toMatchObject([{ start: 16, end: 19 }]);
    expect(() => resolveMoved(readDocument(now), asked, shown)).toThrow("Someone changed");
  });

  test("the same word written elsewhere by another agent is never taken for it", () => {
    const moved = fakeDoc(["Ana: não", "acho", "Caio: sim"], "rev-3");
    const ours = placedIn(
      ["Ana: não", "sim", "Bia: não"],
      [
        { type: "replace_text", find: "\nsim\n", replace: "\nacho\n" },
        { type: "replace_text", find: "Bia: não", replace: "Caio: sim" },
      ],
      moved,
    ).filter((c) => c !== null);
    expect(ours).toHaveLength(2);
    expect(() => resolveMoved(readDocument(moved), asked, shown, ours)).toThrow("Someone changed");
  });
});

describe("large documents, repeated needles, empty lines, and huge insertions", () => {
  test("exact inverseOf, placesOf, expectText, and inverseWithout on multi-KB doc with repeated needles and empty lines", () => {
    const paras: string[] = [];
    for (let i = 0; i < 300; i++) {
      if (i % 15 === 0) paras.push("");
      paras.push(`Linha ${i}: status sim | bloco repetido [ok] marcador #${String(i).padStart(4, "0")} fim.`);
    }
    const model = readDocument(fakeDoc(paras));
    const ops = Array.from({ length: 25 }, (_, k) => ({
      type: "replace_text" as const,
      find: `marcador #${String(k * 10).padStart(4, "0")}`,
      replace: "sim",
    }));
    const changes = resolveOperations(model, ops);
    const reqs = requestsFor(changes, model.tabId);
    const after = applyRequests(model, reqs);
    const inv = inverseOf(changes, after);
    expect(inv).toHaveLength(25);

    const movedParas = [
      "Cabeçalho novo.",
      "",
      ...paras.map((p) => {
        const m = /marcador #(\d{4})/.exec(p);
        const n = m ? Number(m[1]) : -1;
        return n >= 0 && n % 10 === 0 && n / 10 < 25 ? p.replace(`marcador #${String(n).padStart(4, "0")}`, "sim") : p;
      }),
    ];
    const movedDoc = fakeDoc(movedParas, "rev-2");
    const movedModel = readDocument(movedDoc);
    const places = placesOf(movedModel, inv);
    expect(places.every((p) => p !== null)).toBe(true);
    const kept = places.filter((p): p is NonNullable<typeof p> => p !== null);
    expect(() => expectText(movedModel, kept)).not.toThrow();

    // Undo all 25 changes and verify exact restoration of original lines after the new header.
    const undone = textAfter(movedDoc, kept);
    expect(undone).toBe(`${["Cabeçalho novo.", "", ...paras].join("\n")}\n`);

    // Partial undo (first 5 actions) updates remaining inverses accurately.
    const remaining = inverseWithout(movedModel, inv, places, [0, 1, 2, 3, 4]);
    expect(remaining).toHaveLength(25);
    expect(remaining[5]?.near?.before).toContain("[ok] ");
  });

  test("applyRequests handles huge (>150 KB) text insertions without call-stack overflow", () => {
    const model = readDocument(fakeDoc(["Início.", "Fim."]));
    const huge = "A".repeat(180_000);
    const changes = resolveOperations(model, [{ type: "insert_text", after: "Início.", text: `\n${huge}` }]);
    const out = applyRequests(model, requestsFor(changes, model.tabId));
    const text = out.filter((c) => c !== null).join("");
    expect(text).toBe(`Início.\n${huge}\nFim.\n`);
  });
});
