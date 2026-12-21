import { expect, test } from "bun:test";
import { concealedParts, dropHidden, htmlToText, withoutCode } from "../src/html-text";

const prefixes = ["", "İ", "e\u0301", "İ🍋İ", "東京"];

test("994b741542 ab439390fe: closing tags after Unicode leave the following hidden ranges at their original offsets", () => {
  for (const prefix of prefixes) {
    for (const name of ["script", "style", "noscript"]) {
      for (const close of [name, name.toUpperCase(), name[0]?.toUpperCase() + name.slice(1)]) {
        const open = `<${name} type="text/plain">`;
        const tail = `</${close} >`;
        const text = `${prefix + open}inside${tail}`;
        const hidden = "<div hidden>after</div>";
        const html = `${text + hidden}visible`;
        const parts = concealedParts(html);
        expect(parts.map((p) => p.inner)).toEqual(name === "style" ? ["after"] : ["inside", "after"]);
        expect(parts.at(-1)).toMatchObject({ start: text.length, end: text.length + hidden.length, by: "attribute" });
        expect(withoutCode(html)).toBe(name === "noscript" ? html : `${prefix + open + tail + hidden}visible`);
        expect(htmlToText(html)).toBe(`${prefix}visible`);
      }
    }
  }
});

test("5bc638fadf: the detector and text reader agree on outer ranges across tag names, quoting and depths", () => {
  for (const [attrs, by] of [
    ["HIDDEN", "attribute"],
    ["ARIA-hidden='tr&#117;e'", "aria"],
    ["sTYle='display:n&#111;ne'", "style"],
  ] as const) {
    for (const name of ["div", "A-b:c_1", "span"]) {
      for (const prefix of prefixes) {
        for (let depth = 0; depth <= 8; depth++) {
          const inner = `${`<${name}>`.repeat(depth)}<${name} hidden/>body${`</${name.toUpperCase()}>`.repeat(depth)}`;
          const block = `<${name} title="a > b" ${attrs}>${inner}</${name}>`;
          for (const closed of [true, false]) {
            const html = prefix + (closed ? `${block}tail` : block.slice(0, -name.length - 3));
            const keep = prefix + (closed ? "tail" : "");
            expect(dropHidden(html)).toBe(keep);
            expect(htmlToText(html)).toBe(keep);
            expect(concealedParts(html)).toEqual([
              {
                start: prefix.length,
                end: closed ? prefix.length + block.length : html.length,
                by,
                inner,
                words: "a > b",
              },
            ]);
          }
        }
      }
    }
  }
});

test("029ee494ef: a broken attribute before a closed hidden tag must not discard the later match", () => {
  for (const quote of ['"', "'"]) {
    for (const count of [1, 8, 40000]) {
      const broken = `${"<i ".repeat(count)}title=${quote}`;
      const body = "<b HIDDEN>secret</b>";
      expect(dropHidden(`${broken + body}tail`)).toBe(`${broken}tail`);
      expect(concealedParts(broken + body)).toEqual([
        { start: broken.length, end: broken.length + body.length, inner: "secret", words: "", by: "attribute" },
      ]);
    }
  }
});

test("ab439390fe: inspection keeps its special rules for hidden inputs, collapsed boxes and gradient letters", () => {
  for (const type of ["HIDDEN", "h&#105;dden", "&#104;&#105;&#100;&#100;&#101;&#110;"]) {
    const field = `<input type="${type}" value="secret">`;
    const box = '<div style="width:0;height:0">small</div>';
    const gradient = '<span style="background-clip:text;color:transparent">ink</span>';
    const html = field + box + gradient;
    expect(concealedParts(html).map((p) => [p.by, p.inner, p.words])).toEqual([
      ["attribute", "", "secret"],
      ["style", "small", ""],
    ]);
    expect(dropHidden(html)).toBe(field + box);
  }
});
