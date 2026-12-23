import { expect, test } from "bun:test";
import { eq, schema } from "@dougbot/db";
import {
  cleanAnnotation,
  cleanRead,
  cleanViewport,
  PAGE_MAX,
  siteMessage,
  TAG,
  tabInfo,
} from "../../../apps/extension/src/protocol";
import { pageRefOf as clientPage, tabInfo as clientTab, plainPage } from "../../client/src/lib/page-ref";
import { cleanPageRef, PAGE_LIMITS as L, pageRefLine, pageRefOf, postPersonMessage, ValidationError } from "../src";
import { setup } from "./fixtures";

const url = "https://www.rfc-editor.org/rfc/rfc6455";
const pin = {
  index: 1,
  tag: "button",
  note: "Ajustar",
  selector: "#next",
  rect: { x: 1.2, y: -3, width: 5, height: 7 },
};

function withText(fill: (limit: number) => string) {
  return {
    url,
    title: fill(L.title),
    selection: fill(L.selection),
    text: fill(L.text),
    annotations: [
      {
        ...pin,
        note: fill(L.note),
        tag: fill(L.tag),
        id: fill(L.id),
        classes: [fill(L.className)],
        role: fill(L.role),
        accessibleName: fill(L.accessibleName),
        dataTestId: fill(L.dataTestId),
        selector: fill(L.selector),
        ancestorChain: [fill(L.ancestor)],
        text: fill(L.elementText),
        outerHtmlSnippet: fill(L.outerHtmlSnippet),
        styles: { color: fill(L.styleValue) },
        framework: {
          component: fill(L.frameworkComponent),
          ancestors: [fill(L.frameworkComponent)],
          source: { file: fill(L.frameworkFile), line: 3, col: 0 },
        },
      },
    ],
  };
}

test("687497144c bfc2c4b195: every page and pin field survives jsonb and is identical when read back", async () => {
  const f = await setup();
  try {
    for (const room of [2, 1, 0]) {
      const prefix = (n: number) => "a".repeat(n - room);
      const page = withText((n) => `${prefix(n)}📌`);
      const expected = withText((n) => prefix(n) + (room >= 2 ? "📌" : ""));
      const msg = await postPersonMessage(f, f.owner.id, f.org.id, f.general.id, { body: "Conferir a página", page });
      const [row] = await f.db
        .select({ meta: schema.messages.meta })
        .from(schema.messages)
        .where(eq(schema.messages.id, msg.id));
      expect(row?.meta?.page).toEqual(expected);
      expect(pageRefOf(row?.meta)).toEqual(expected);
      expect(clientPage(row?.meta)).toEqual(expected);
    }
    for (const invalid of ["\0", "\udc00", "\ud800"]) {
      const page = withText(() => `a${invalid}b`);
      const msg = await postPersonMessage(f, f.owner.id, f.org.id, f.general.id, { body: "Rever as notas", page });
      expect(pageRefOf(msg.meta)).toEqual(withText(() => "ab"));
    }
  } finally {
    await f.close();
  }
});

test("25f2804198 687497144c: panel messages, client and engine agree on the longest complete prefix", () => {
  expect(PAGE_MAX).toEqual(L);
  for (const suffix of ["🍏", "𐐨", "\0", "\ud800", "\udfff", " y"]) {
    const prefix = (n: number) => "a".repeat(n - 1);
    const page = withText((n) => prefix(n) + suffix);
    const expected = withText(prefix);
    expect(tabInfo(page)?.title === expected.title).toBe(true);
    expect(siteMessage({ [TAG]: 1, type: "annotate-note", index: 1, note: page.annotations[0]?.note })).toEqual({
      type: "annotate-note",
      index: 1,
      note: prefix(L.note),
    });
    for (const read of [cleanRead(page), cleanPageRef(page), pageRefOf({ page }), clientPage({ page })]) {
      expect(read).toEqual(expected);
    }
  }
});

test("3abfb812a0: normalized addresses and tags either fit on every pass or are refused before storage", () => {
  for (const end of ["é", "🍐", "a", " "]) {
    for (const room of [0, 1, 2, 3, 6, 12, 18]) {
      const address = url.padEnd(L.url - room, "a") + end;
      const href = new URL(address).href;
      const input = { url: address, annotations: [{ ...pin, tag: "İ".repeat(L.tag) }] };
      if (address.length > L.url || href.length > L.url) {
        expect(cleanRead(input)).toBeNull();
        expect(() => cleanPageRef(input)).toThrow(ValidationError);
        continue;
      }
      const page = cleanPageRef(input);
      expect(page.url).toBe(href);
      expect(page.annotations?.[0]?.tag).toBe("i\u0307".repeat(L.tag / 2));
      for (const read of [cleanRead(input), pageRefOf({ page }), clientPage({ page }), cleanPageRef(page)])
        expect(read).toEqual(page);
    }
  }
});

test("3abfb812a0: form values stay redacted when a snippet ends inside an input or a quoted attribute", () => {
  for (const quote of ["'", '"', ""]) {
    for (const end of ["", quote, `${quote}>`]) {
      for (const label of ["Preço", "1 > 0"]) {
        for (const left of [0, L.outerHtmlSnippet - 42]) {
          const outerHtmlSnippet = `${"x".repeat(left)}<input title="${label}" value=${quote}confidencial${end}`;
          const input = { url, annotations: [{ ...pin, outerHtmlSnippet }] };
          const page = cleanPageRef(input);
          expect(page.annotations?.[0]?.outerHtmlSnippet ?? "").not.toContain("confi");
          expect(pageRefLine({ page })).not.toContain("confi");
          expect(cleanRead(input)).toEqual(page);
          expect(clientPage({ page: input })).toEqual(page);
          expect(pageRefOf({ page })).toEqual(page);
        }
      }
    }
  }
});

test("25f2804198 3abfb812a0: badge positions and viewport validation keep the panel and storage policies", () => {
  for (const index of [-1, 0, 1, 2.1, 10, 11, Number.NaN]) {
    const annotation = { ...pin, index };
    const valid = Number.isInteger(index) && index >= 1 && index <= 10;
    expect(cleanAnnotation(annotation, 3)?.index).toBe(valid ? index : 3);
    const stored = cleanPageRef({ url, annotations: [annotation] });
    expect(stored.annotations?.[0]?.index).toBe(
      Number.isFinite(index) ? Math.max(1, Math.min(10, Math.round(index))) : 1,
    );
  }
  for (const dpr of [0, 0.1, 2.01, 10, 20]) {
    const viewport = { width: 1024, height: 768, dpr };
    expect(cleanViewport(viewport)?.dpr).toBe(dpr >= 0.1 && dpr <= 10 ? dpr : undefined);
    expect(cleanPageRef({ url, viewport }).viewport?.dpr).toBe(Math.max(0.1, Math.min(10, dpr)));
    expect(cleanViewport({ ...viewport, width: 0 })).toBeUndefined();
  }
});

test("d7ee6a7f8a 25f2804198: ordinary page reads cannot supply author notes or truncate an address", () => {
  for (const address of [
    url,
    "https://例子.测试/ação",
    url.padEnd(L.url, "a"),
    url.padEnd(L.url + 1, "a"),
    "file:///tmp/text",
  ]) {
    const input = {
      url: address,
      title: "Test",
      text: "page",
      selection: "word",
      annotations: [pin],
      viewport: { width: 1200, height: 900 },
      note: "extra",
    };
    const accepted = address.startsWith("https:") && address.length <= L.url;
    const tab = accepted ? { url: new URL(address).href, title: "Test" } : null;
    expect(clientTab(input)).toEqual(tab);
    expect(plainPage(input)).toEqual(tab ? { ...tab, text: "page", selection: "word" } : null);
    expect(clientPage({ page: input })?.annotations).toEqual(accepted ? [pin] : undefined);
  }
});

test("3abfb812a0 687497144c: redaction before the second cut never splits a character or alters adjacent attributes", () => {
  const opening = '<input title="1 > 0 value=caption" value=x name="a">';
  const replaced = opening.replace("value=x", 'value="[redacted]"');
  for (const room of [0, 1, 2, 3]) {
    const suffix = "a".repeat(L.outerHtmlSnippet - replaced.length - room);
    const input = { url, annotations: [{ ...pin, outerHtmlSnippet: `${opening}${suffix}🔖` }] };
    const page = cleanPageRef(input);
    expect(page.annotations?.[0]?.outerHtmlSnippet).toBe(replaced + suffix + (room >= 2 ? "🔖" : ""));
    expect(cleanRead(input)).toEqual(page);
    expect(cleanPageRef(page)).toEqual(page);
  }
});
