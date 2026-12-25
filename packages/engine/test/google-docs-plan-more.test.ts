import { describe, expect, test } from "bun:test";
import { downloadWebPicture } from "../src/connectors/google-docs-image";
import { documentRuleTarget } from "../src/connectors/native/google/docs";
import {
  applyRequests,
  inverseOf,
  previewOf,
  readDocument,
  requestsFor,
  resolveMoved,
  resolveOperations,
} from "../src/connectors/native/google/docs-plan";
import { NativeError } from "../src/connectors/native/types";
import { fakeDoc, PICTURE } from "./google-docs-fixtures";

test("a changed revision must be reviewed again before replacing a range", () => {
  const before = readDocument(fakeDoc(["Início", "Proposta original", "Fim"]));
  const operations = [{ type: "replace_range", find: "Início", until: "Fim", replace: "Nova proposta" }] as const;
  const planned = resolveOperations(before, [...operations]);
  const after = readDocument(fakeDoc(["Início", "Minha nova observação", "Fim"], "rev-2"));
  expect(() => resolveMoved(after, [...operations], previewOf(before, planned, before.tabId))).toThrow(
    "Someone changed this very excerpt",
  );
});

const refusal = (fn: () => unknown) => {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(NativeError);
    return (error as NativeError).message;
  }
  throw new Error("expected a refusal");
};

const textOf = (model: ReturnType<typeof readDocument>, requests: Record<string, unknown>[]) =>
  applyRequests(model, requests)
    .filter((c) => c !== null)
    .join("");

describe("insert_text that is bold, a heading or a list in the same operation", () => {
  test("the inserted words get the style, and its paragraphs the heading and the bullets", () => {
    const model = readDocument(fakeDoc(["Título", "Corpo."]));
    const changes = resolveOperations(model, [
      { type: "insert_text", after: "Corpo.", text: "\nNovo tópico", bold: true, heading: "HEADING_2", bullets: true },
    ]);
    expect(changes[0]?.style).toEqual({ heading: "HEADING_2", bullets: true, bold: true });
    const requests = requestsFor(changes, model.tabId);
    expect(requests).toContainEqual({
      updateTextStyle: {
        range: { startIndex: 14, endIndex: 26, tabId: "t.0" },
        textStyle: { bold: true },
        fields: "bold",
      },
    });
    expect(requests).toContainEqual({
      createParagraphBullets: {
        range: { startIndex: 15, endIndex: 26, tabId: "t.0" },
        bulletPreset: "BULLET_DISC_CIRCLE_SQUARE",
      },
    });
    expect(requests.some((r) => "updateParagraphStyle" in r)).toBe(true);
    expect(textOf(model, requests)).toBe("Título\nCorpo.\nNovo tópico\n");
    // The card says it is bold, a heading and a list.
    expect(previewOf(model, changes, model.tabId)[0]?.format).toEqual({
      heading: "HEADING_2",
      bullets: true,
      bold: true,
    });
  });

  test("bold alone needs no paragraph of its own, and its undo is the text going away", () => {
    const model = readDocument(fakeDoc(["Alfa beta."]));
    const changes = resolveOperations(model, [{ type: "insert_text", after: "Alfa", text: " novo", italic: true }]);
    expect(changes[0]?.style).toEqual({ italic: true });
    expect(requestsFor(changes, model.tabId)).toContainEqual({
      updateTextStyle: {
        range: { startIndex: 5, endIndex: 10, tabId: "t.0" },
        textStyle: { italic: true },
        fields: "italic",
      },
    });
    const back = inverseOf(changes);
    expect(back.map((c) => [c.kind, c.old])).toEqual([["delete", " novo"]]);
  });

  test("bullets on the paragraph it went into come off again on undo", () => {
    const model = readDocument(fakeDoc(["Alfa.", "Beta."]));
    const changes = resolveOperations(model, [{ type: "insert_text", after: "Alfa.", text: "\nItem", bullets: true }]);
    const [back] = inverseOf(changes);
    if (!back) throw new Error("Expected a reverse operation");
    expect(back?.restore?.fields.bullets).toBe("created");
    const edited = readDocument(fakeDoc(["Alfa.", "Item", "Beta."], "rev-2"));
    expect(requestsFor([back], edited.tabId)).toContainEqual({
      deleteParagraphBullets: { range: { startIndex: 6, endIndex: 7, tabId: "t.0" } },
    });
  });

  test("a heading with nothing of its own to go on is refused", () => {
    const model = readDocument(fakeDoc(["Alfa beta."]));
    expect(
      refusal(() =>
        resolveOperations(model, [{ type: "insert_text", after: "Alfa", text: " x", heading: "HEADING_1" }]),
      ),
    ).toContain("no paragraph of its own");
  });
});

describe("replace_range: a section, or all of the text, without copying it", () => {
  test("from the first words to the last, the final line break kept", () => {
    const model = readDocument(fakeDoc(["Um texto antigo.", "Com duas linhas."]));
    const changes = resolveOperations(model, [
      { type: "replace_range", find: "Um texto", until: "duas linhas.", replace: "Tudo novo." },
    ]);
    expect(changes[0]).toMatchObject({ kind: "replace", start: 1, end: 34, old: "Um texto antigo.\nCom duas linhas." });
    expect(textOf(model, requestsFor(changes, model.tabId))).toBe("Tudo novo.\n");
    const [back] = inverseOf(changes);
    expect(back).toMatchObject({ kind: "replace", old: "Tudo novo.", text: "Um texto antigo.\nCom duas linhas." });
  });

  test("refused when the end comes first, a picture is inside, or it would take the last line break", () => {
    const model = readDocument(fakeDoc(["Alfa beta.", `Gama ${PICTURE} delta.`], "r", {}, ["kix.1"]));
    expect(
      refusal(() => resolveOperations(model, [{ type: "replace_range", find: "beta", until: "Alfa", replace: "x" }])),
    ).toContain("after");
    expect(
      refusal(() => resolveOperations(model, [{ type: "replace_range", find: "Alfa", until: "delta.", replace: "x" }])),
    ).toContain("picture");
    const one = readDocument(fakeDoc(["Alfa beta."]));
    expect(
      refusal(() => resolveOperations(one, [{ type: "replace_range", find: "Alfa", until: "beta.\n", replace: "x" }])),
    ).toContain("last line break");
    expect(refusal(() => resolveOperations(model, [{ type: "replace_range", find: "Alfa", until: "beta" }]))).toContain(
      "replace",
    );
  });
});

describe("a picture from the web", () => {
  test("a picture and text in the same file share one rule, while another document stays separate", () => {
    const doc = "https://docs.google.com/document/d/abcdefghijklmnop/edit";
    const operations = [{ type: "insert_image", image_url: "https://x.example/a.png" }];
    const target = documentRuleTarget({ document: doc, operations });
    expect(target).toBe("google-doc:abcdefghijklmnop");
    expect(documentRuleTarget({ document: doc, operations: [{ type: "replace_text", find: "a", replace: "b" }] })).toBe(
      target,
    );
    expect(documentRuleTarget({ document: "https://docs.google.com/document/d/other_document/edit", operations })).toBe(
      "google-doc:other_document",
    );
    expect(documentRuleTarget({ operations })).toBeNull();
  });

  const PNG = new Uint8Array([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 2, 0, 0, 0, 3, 8, 6,
    0, 0, 0,
  ]);

  test("follows a redirect, names the file by where it came from, and refuses what isn't a picture", async () => {
    const calls: string[] = [];
    const fetcher = (async (input: string | URL) => {
      const url = String(input);
      calls.push(url);
      if (url.endsWith("/a")) return new Response(null, { status: 302, headers: { location: "/img/foto%20boa.png" } });
      if (url.endsWith(".png")) return new Response(PNG, { status: 200 });
      return new Response("<html>", { status: 200 });
    }) as unknown as typeof fetch;
    const got = await downloadWebPicture("https://site.example/a", fetcher);
    expect(got.contentType).toBe("image/png");
    expect(got.name).toBe("foto boa (site.example).png");
    expect(calls).toEqual(["https://site.example/a", "https://site.example/img/foto%20boa.png"]);
    await expect(downloadWebPicture("https://site.example/page", fetcher)).rejects.toThrow("isn't a PNG");
    await expect(downloadWebPicture("http://site.example/a.png", fetcher)).rejects.toThrow("https");
  });
});
