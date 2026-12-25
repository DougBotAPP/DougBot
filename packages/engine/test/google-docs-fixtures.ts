import { type RawDocument, readDocument } from "../src/connectors/native/google/docs-plan";

/** A picture's one character in a paragraph given to `fakeDoc`. */
export const PICTURE = "\uFFFC";

/** A paragraph's elements: a text run for its words and one element for each picture, its id the next of `ids`. */
function elementsOf(text: string, start: number, ids: string[]) {
  let at = start;
  return text
    .split(/(\uFFFC)/)
    .filter(Boolean)
    .map((piece) => {
      const place = { startIndex: at, endIndex: at + piece.length };
      at += piece.length;
      const id = piece === PICTURE ? ids.shift() : undefined;
      return id
        ? { ...place, inlineObjectElement: { inlineObjectId: id } }
        : { ...place, textRun: { content: piece, textStyle: {} } };
    });
}

/**
 * A document as Google's `documents.get` gives it with tabs: paragraphs of one text run each, indexes from 1. `pictures`:
 * the id of each `PICTURE` in them, in order.
 */
export function fakeDoc(
  paragraphs: string[],
  revisionId = "rev-1",
  extra: Partial<RawDocument> = {},
  pictures: string[] = [],
): RawDocument {
  const ids = [...pictures];
  let at = 1;
  const content = paragraphs.map((p) => {
    const text = `${p}\n`;
    const item = {
      startIndex: at,
      endIndex: at + text.length,
      paragraph: {
        elements: elementsOf(text, at, ids),
        paragraphStyle: { namedStyleType: "NORMAL_TEXT" },
      },
    };
    at += text.length;
    return item;
  });
  return {
    documentId: "doc-abcdefghij",
    title: "Plano",
    revisionId,
    tabs: [{ tabProperties: { tabId: "t.0", title: "Tab 1" }, documentTab: { body: { content } } }],
    ...extra,
  };
}

let made = 0;
/** The document's paragraphs and pictures once Google ran the requests, and what it answers each of them. */
export function applyBatch(doc: RawDocument, requests: Record<string, unknown>[]) {
  const model = readDocument(doc);
  const ids = new Map(model.pictures.map((p) => [p.index, p.id]));
  const cells: string[] = [""];
  model.at.forEach((index, i) => {
    cells[index] = ids.has(index) ? `picture:${ids.get(index)}` : (model.text[i] as string);
  });
  const replies = requests.map((r) => {
    const del = r.deleteContentRange as { range: { startIndex: number; endIndex: number } } | undefined;
    if (del) cells.splice(del.range.startIndex, del.range.endIndex - del.range.startIndex);
    const ins = r.insertText as { location: { index: number }; text: string } | undefined;
    if (ins) cells.splice(ins.location.index, 0, ...ins.text.split(""));
    const put = r.insertInlineImage as { location: { index: number }; uri: string } | undefined;
    if (!put) return {};
    if (!put.uri.startsWith("https://")) throw new Error(`Google can't fetch ${put.uri}`);
    made += 1;
    cells.splice(put.location.index, 0, `picture:kix.${made}`);
    return { insertInlineImage: { objectId: `kix.${made}` } };
  });
  const pictures = cells.filter((c) => c.startsWith("picture:")).map((c) => c.slice("picture:".length));
  const text = cells.map((c) => (c.startsWith("picture:") ? PICTURE : c)).join("");
  return { paragraphs: text.split("\n").slice(0, -1), pictures, replies };
}

type Style = Record<string, unknown>;

/** The named styles Google gives a new document, as far as spacing goes. */
export const NAMED_STYLES = {
  styles: [
    {
      namedStyleType: "NORMAL_TEXT",
      paragraphStyle: { alignment: "START", lineSpacing: 115, spaceAbove: { unit: "PT" }, spaceBelow: { unit: "PT" } },
    },
    {
      namedStyleType: "HEADING_1",
      paragraphStyle: { spaceAbove: { magnitude: 20, unit: "PT" }, spaceBelow: { magnitude: 6, unit: "PT" } },
    },
  ],
};

/** `fakeDoc` with each paragraph's own style and the document's named styles. */
export function styledDoc(
  paragraphs: { text: string; style?: Style }[],
  revisionId = "rev-1",
  named: unknown = NAMED_STYLES,
  extra: Partial<RawDocument> = {},
  pictures: string[] = [],
): RawDocument {
  const doc = fakeDoc(
    paragraphs.map((p) => p.text),
    revisionId,
    extra,
    pictures,
  );
  const tab = doc.tabs?.[0]?.documentTab;
  if (!tab) throw new Error("no tab");
  tab.namedStyles = named as NonNullable<typeof tab.namedStyles>;
  tab.body?.content?.forEach((item, i) => {
    if (item.paragraph) item.paragraph.paragraphStyle = { namedStyleType: "NORMAL_TEXT", ...paragraphs[i]?.style };
  });
  return doc;
}

/**
 * The document once Google ran the requests, paragraph styles included: a paragraph's style lives on its line break, a
 * line break typed in copies the style of the paragraph it goes into, and a field in the mask with no value is unset.
 */
export function applyStyled(
  doc: RawDocument,
  requests: Record<string, unknown>[],
  revisionId: string,
  pictures: string[] = [],
): RawDocument {
  const tab = doc.tabs?.[0]?.documentTab;
  const cells: { char: string; style?: Style }[] = [];
  for (const item of tab?.body?.content ?? []) {
    const text = item.paragraph?.elements?.map((e) => e.textRun?.content ?? PICTURE).join("") ?? "";
    for (const char of text)
      cells.push(char === "\n" ? { char, style: { ...item.paragraph?.paragraphStyle } } : { char });
  }
  const closing = (i: number) => cells.findIndex((c, at) => at >= i && c.char === "\n");
  for (const r of requests as Record<string, never>[]) {
    const {
      deleteContentRange: del,
      insertText: ins,
      insertInlineImage: put,
      updateParagraphStyle: up,
    } = r as {
      deleteContentRange?: { range: { startIndex: number; endIndex: number } };
      insertText?: { location: { index: number }; text: string };
      insertInlineImage?: { location: { index: number } };
      updateParagraphStyle?: { range: { startIndex: number; endIndex: number }; paragraphStyle: Style; fields: string };
    };
    if (del) cells.splice(del.range.startIndex - 1, del.range.endIndex - del.range.startIndex);
    if (ins) {
      const at = ins.location.index - 1;
      const style = cells[closing(at)]?.style ?? {};
      const added = ins.text.split("").map((char) => (char === "\n" ? { char, style: { ...style } } : { char }));
      cells.splice(at, 0, ...added);
    }
    if (put) cells.splice(put.location.index - 1, 0, { char: PICTURE });
    if (up) {
      if (up.range.endIndex <= up.range.startIndex) throw new Error("Google refuses an empty range");
      const [from, to] = [closing(up.range.startIndex - 1), closing(up.range.endIndex - 2)];
      for (let i = from; i <= to; i++) {
        const style = cells[i]?.style;
        if (!style) continue;
        for (const field of up.fields.split(",")) {
          if (up.paragraphStyle[field] === undefined) delete style[field];
          else style[field] = up.paragraphStyle[field];
        }
      }
    }
  }
  const paragraphs: { text: string; style?: Style }[] = [];
  let text = "";
  for (const c of cells) {
    if (c.char !== "\n") text += c.char;
    else {
      paragraphs.push({ text, ...(c.style ? { style: c.style } : {}) });
      text = "";
    }
  }
  const extra = { documentId: doc.documentId ?? "", title: doc.title ?? "" };
  return styledDoc(paragraphs, revisionId, tab?.namedStyles, extra, pictures);
}
