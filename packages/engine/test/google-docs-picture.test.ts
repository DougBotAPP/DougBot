import { describe, expect, test } from "bun:test";
import {
  actionsOf,
  applyRequests,
  type DocOperation,
  inverseOf,
  placesOf,
  previewOf,
  type RawDocument,
  readDocument,
  requestsFor,
  resolveMoved,
  resolveOperations,
  withPictureIds,
} from "../src/connectors/native/google/docs-plan";
import { applyStyled, fakeDoc, PICTURE, styledDoc } from "./google-docs-fixtures";

/** A Drive picture in a Google Doc (docs/adr/doug-0219-google-docs-edits.md, decision 16): the plan alone. */

const FILE = "0198f000-0000-7000-8000-000000000001";
const put = (more: Partial<DocOperation> = {}, pixels = { width: 640, height: 320 }): DocOperation => ({
  type: "insert_image",
  image: FILE,
  picture: { artifactId: FILE, version: 2, name: "capa.png", pixels },
  ...more,
});

/** An edit made on a document: what goes to Google, the document it leaves and the way back. */
function made(doc: RawDocument, operations: DocOperation[], ids = ["kix.1"]) {
  const model = readDocument(doc);
  const changes = resolveOperations(model, operations);
  const requests = requestsFor(changes, model.tabId);
  const known = model.pictures.map((p) => p.id);
  const left = applyStyled(doc, requests, "rev-2", [...known, ...ids]);
  const inverse = withPictureIds(changes, inverseOf(changes, applyRequests(model, requests)), [...ids].reverse());
  return { model, changes, requests, left, inverse, lines: linesOf(left) };
}
const linesOf = (doc: RawDocument) => readDocument(doc).paragraphs.map((p) => p.text);
const back = (now: RawDocument, inverse: ReturnType<typeof made>["inverse"]) => {
  const model = readDocument(now);
  const places = placesOf(model, inverse);
  const known = model.pictures.map((p) => p.id);
  const standing = places.filter((c) => c !== null);
  const gone = standing.flatMap((c) => c.image?.objectId ?? []);
  const doc = applyStyled(
    now,
    requestsFor(standing, model.tabId),
    "rev-9",
    known.filter((id) => !gone.includes(id)),
  );
  return { places, doc, lines: linesOf(doc) };
};

describe("a picture put in a document", () => {
  test("on a line of its own under the paragraph its anchor is in, never inside a sentence", () => {
    const e = made(fakeDoc(["Proposta", "Um texto. Outro texto.", "Fim."]), [put({ after: "Um texto." })]);
    expect(e.lines).toEqual(["Proposta", "Um texto. Outro texto.", PICTURE, "Fim."]);
    expect(e.requests).toEqual([
      { insertText: { location: { index: 32, tabId: "t.0" }, text: "\n" } },
      {
        insertInlineImage: {
          uri: `drive-picture:${FILE}:2`,
          location: { index: 33, tabId: "t.0" },
          objectSize: { width: { magnitude: 468, unit: "PT" }, height: { magnitude: 234, unit: "PT" } },
        },
      },
    ]);
    expect(back(e.left, e.inverse).lines).toEqual(["Proposta", "Um texto. Outro texto.", "Fim."]);
  });

  test("an empty line takes it; with no anchor it goes to the end", () => {
    const end = made(fakeDoc(["Proposta", ""]), [put()]);
    expect(end.lines).toEqual(["Proposta", PICTURE]);
    expect(back(end.left, end.inverse).lines).toEqual(["Proposta", ""]);
    expect(made(fakeDoc(["Proposta"]), [put()]).lines).toEqual(["Proposta", PICTURE]);
  });

  test("its size: as asked, else its own, always inside the page", () => {
    const size = (more: Partial<DocOperation>, pixels: { width: number; height: number }) => {
      const { image } = made(fakeDoc(["A"]), [put(more, pixels)]).changes[0] ?? {};
      return [image?.width, image?.height];
    };
    expect(size({}, { width: 100, height: 50 })).toEqual([75, 37.5]);
    expect(size({}, { width: 4000, height: 2000 })).toEqual([468, 234]);
    expect(size({}, { width: 1000, height: 4000 })).toEqual([125, 500]);
    expect(size({ width: 200 }, { width: 4000, height: 2000 })).toEqual([200, 100]);
    expect(size({ width: 900 }, { width: 4000, height: 2000 })).toEqual([468, 234]);
    expect(() => size({ width: 5 }, { width: 10, height: 10 })).toThrow("from 20");
  });

  test("under a title its line is plain text, and the title stays one when it goes", () => {
    const doc = styledDoc([{ text: "Capa", style: { namedStyleType: "HEADING_1" } }, { text: "Texto" }]);
    const e = made(doc, [put({ after: "Capa" })]);
    const headings = (d: RawDocument) => readDocument(d).paragraphs.map((p) => [p.text, p.heading]);
    expect(headings(e.left)).toEqual([
      ["Capa", "HEADING_1"],
      [PICTURE, "NORMAL_TEXT"],
      ["Texto", "NORMAL_TEXT"],
    ]);
    expect(headings(back(e.left, e.inverse).doc)).toEqual([
      ["Capa", "HEADING_1"],
      ["Texto", "NORMAL_TEXT"],
    ]);
    // The card says a picture goes in, not that a line became plain text.
    expect(previewOf(e.model, e.changes, "t.0")[0]?.format).toBeUndefined();
  });

  test("centered: only its own line", () => {
    const e = made(styledDoc([{ text: "Um" }, { text: "Dois" }]), [put({ after: "Um", alignment: "CENTER" })]);
    expect(readDocument(e.left).paragraphs.map((p) => p.spacing.alignment)).toEqual(["START", "CENTER", "START"]);
    expect(readDocument(back(e.left, e.inverse).doc).paragraphs.map((p) => p.own.alignment)).toEqual([null, null]);
  });

  test("inside a list item it stays in the item", () => {
    const doc = fakeDoc(["Um", "Dois"]);
    const first = doc.tabs?.[0]?.documentTab?.body?.content?.[0];
    if (first?.paragraph) first.paragraph.bullet = {};
    expect(made(doc, [put({ after: "Um" })]).lines).toEqual([`Um\v${PICTURE}`, "Dois"]);
    expect(() => made(doc, [put({ after: "Um", alignment: "CENTER" })])).toThrow("list item");
  });

  test("the card shows the picture and where it goes, with no line break as its text", () => {
    const e = made(fakeDoc(["Um", "Dois"]), [put({ after: "Um" })]);
    const image = { artifactId: FILE, version: 2, name: "capa.png", width: 468, height: 234 };
    expect(previewOf(e.model, e.changes, "t.0")).toMatchObject([
      { kind: "insert", image, before: { lead: "Um", text: "" }, after: { text: "", tail: "\nDois\n" } },
    ]);
    expect(actionsOf(e.changes, e.inverse)).toMatchObject([{ kind: "insert", image, after: { text: "" } }]);
  });

  test("a text edit never deletes a picture", () => {
    const doc = fakeDoc(["Um", PICTURE, "Dois"], "rev-1", {}, ["kix.9"]);
    expect(() => resolveOperations(readDocument(doc), [{ type: "delete_text", find: `Um\n${PICTURE}` }])).toThrow(
      "has a picture",
    );
  });
});

describe("taking it out again", () => {
  const start = () => made(fakeDoc(["Um", "Dois"]), [put({ after: "Um" })]);

  test("someone's own picture is never taken for it, wherever theirs was put", () => {
    const { inverse } = start();
    const now = fakeDoc(["Um", PICTURE, "Meio", PICTURE, "Dois"], "rev-3", {}, ["kix.da-pessoa", "kix.1"]);
    const undone = back(now, inverse);
    expect(undone.lines).toEqual(["Um", PICTURE, "Meio", "Dois"]);
    expect(readDocument(undone.doc).pictures.map((p) => p.id)).toEqual(["kix.da-pessoa"]);
  });

  test("with a caption written beside it, the picture goes and the words stay", () => {
    const { inverse } = start();
    const now = fakeDoc(["Um", `${PICTURE} Figura 1`, "Dois"], "rev-3", {}, ["kix.1"]);
    expect(back(now, inverse).lines).toEqual(["Um", " Figura 1", "Dois"]);
  });

  test("already deleted by someone: there is nothing to put back", () => {
    expect(back(fakeDoc(["Um", "Dois"], "rev-3"), start().inverse).places).toEqual([null]);
  });

  test("two pictures and a text change: each goes back alone", () => {
    const e = made(
      fakeDoc(["Um", "Dois", "Três"]),
      [put({ after: "Um" }), { type: "replace_text", find: "Dois", replace: "2" }, put({ after: "Três" })],
      ["kix.a", "kix.b"],
    );
    expect(e.lines).toEqual(["Um", PICTURE, "2", "Três", PICTURE]);
    expect(e.inverse.map((c) => c.image?.objectId)).toEqual(["kix.a", undefined, "kix.b"]);
    const [first] = e.inverse;
    if (!first) throw new Error("no inverse");
    const undone = back(e.left, [first]);
    expect(undone.lines).toEqual(["Um", "2", "Três", PICTURE]);
  });
});

test("typing against the anchor's paragraph while the card waits doesn't stop the picture", () => {
  const shown = previewOf(
    readDocument(fakeDoc(["Valor: 10", "Fim"])),
    resolveOperations(readDocument(fakeDoc(["Valor: 10", "Fim"])), [put({ after: "Valor: 10" })]),
    "t.0",
  );
  const now = readDocument(fakeDoc(["Antes", "Valor: 10 mil reais", "Fim"], "rev-5"));
  const [change] = resolveMoved(now, [put({ after: "Valor: 10" })], shown);
  expect(change?.start).toBe(now.paragraphs[1]?.end === undefined ? -1 : now.paragraphs[1].end - 1);
  expect(() => resolveMoved(readDocument(fakeDoc(["Fim"], "rev-6")), [put({ after: "Valor: 10" })], shown)).toThrow(
    "Someone changed",
  );
});

describe("someone changing what is around it", () => {
  const headings = (d: RawDocument) => readDocument(d).paragraphs.map((p) => [p.text, p.heading]);
  const title = { text: "Capa", style: { namedStyleType: "HEADING_1" } };

  test("a line written between the title and the picture keeps its own style when the picture goes", () => {
    const e = made(styledDoc([title, { text: "Texto" }]), [put({ after: "Capa" })]);
    const now = styledDoc([title, { text: "Legenda" }, { text: PICTURE }, { text: "Texto" }], "rev-3", undefined, {}, [
      "kix.1",
    ]);
    expect(headings(back(now, e.inverse).doc)).toEqual([
      ["Capa", "HEADING_1"],
      ["Legenda", "NORMAL_TEXT"],
      ["Texto", "NORMAL_TEXT"],
    ]);
  });

  test("a title written between them stays a title, though the picture went in under plain text", () => {
    const e = made(styledDoc([{ text: "Um" }, { text: "Texto" }]), [put({ after: "Um" })]);
    const now = styledDoc([{ text: "Um" }, title, { text: PICTURE }, { text: "Texto" }], "rev-3", undefined, {}, [
      "kix.1",
    ]);
    expect(headings(back(now, e.inverse).doc)).toEqual([
      ["Um", "NORMAL_TEXT"],
      ["Capa", "HEADING_1"],
      ["Texto", "NORMAL_TEXT"],
    ]);
  });

  test("a title made plain by a person since is not made a title again", () => {
    const e = made(styledDoc([title, { text: "Texto" }]), [put({ after: "Capa" })]);
    const now = styledDoc([{ text: "Capa" }, { text: PICTURE }, { text: "Texto" }], "rev-3", undefined, {}, ["kix.1"]);
    expect(headings(back(now, e.inverse).doc)[0]).toEqual(["Capa", "NORMAL_TEXT"]);
  });

  test("its anchor's words now only in another place: it is asked again, never put there", () => {
    const op = [put({ after: "Preço" })];
    const then = readDocument(fakeDoc(["Proposta", "Preço", "Dez mil por mês.", "Anexo", "Fim."]));
    const shown = previewOf(then, resolveOperations(then, op), "t.0");
    const now = readDocument(fakeDoc(["Proposta", "Dez mil por mês.", "Anexo", "Preços antigos", "Fim."], "rev-5"));
    expect(() => resolveMoved(now, op, shown)).toThrow("Someone changed");
    const last = readDocument(fakeDoc(["Proposta", "Preço"]));
    const atEnd = previewOf(last, resolveOperations(last, op), "t.0");
    expect(() => resolveMoved(now, op, atEnd)).toThrow("Someone changed");
  });
});
