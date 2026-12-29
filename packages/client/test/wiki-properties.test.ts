import { expect, test } from "bun:test";
import { array, forAll, int, pick, tuple } from "@dougbot/ui/testing/property";
import {
  completeWikiLink,
  prefixLines,
  resolveWikiLink,
  wikiLinksIn,
  wikiQuery,
  wikiSlug,
  wikiTools,
  wikiTree,
} from "../src/lib/wiki";

test("the server's 80 character slug limit holds for long titles including a separator at the cut", () => {
  for (let n = 70; n <= 100; n++) {
    const title = `${"á".repeat(n)} fácil e rápido`;
    const expected = `${"a".repeat(n)}-facil-e-rapido`.slice(0, 80).replace(/-$/, "");
    expect(wikiSlug(`Pasta/${title}`)).toBe(expected);
    const page = { title: "Other", slug: expected, folder: "" };
    expect(resolveWikiLink([page], `${title}#part`)).toBe(page);
  }
});

test("prefixing from any cursor preserves the text outside its lines and never inverts the selection", () => {
  for (const text of ["\n", "\ntexto", "- text", "## Header\n", "\n- [ ] Done\nLast", "abc\n\ndef"]) {
    for (const prefix of ["- ", "## ", "- [ ] "]) {
      for (let start = 0; start <= text.length; start++)
        for (let end = start; end <= text.length; end++) {
          const line = text.slice(0, start).lastIndexOf("\n") + 1;
          const block = text.slice(line, end).split("\n");
          const expected = block.map((l) => (l.startsWith(prefix) ? l : prefix + l)).join("\n");
          const actual = prefixLines(text, start, end, prefix);
          expect(actual.text).toBe(text.slice(0, line) + expected + text.slice(end));
          expect(actual.start).toBeLessThanOrEqual(actual.end);
          expect(actual.text.slice(actual.end)).toBe(text.slice(end));
        }
    }
  }
});

test("resolving a wiki link follows title, path, slug and first occurrence per snapshot", () => {
  const token = pick(["Água", "agua", "áGua", "hey", "HELLO", "constructor", "__proto__", "two words", "中", ""]);
  const fold = (s: string) =>
    s
      .toLowerCase()
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .trim();
  forAll(
    array(tuple(token, token, int(0, 12)), { max: 100 }),
    (entries) => {
      const pages = entries.map(([title, folder, n]) => ({ title, folder, slug: n === 0 ? "agua" : String(n) }));
      for (const snapshot of [pages, [...pages].reverse()]) {
        const tree = wikiTree(snapshot);
        expect(tree.pages.length + tree.folders.reduce((n, f) => n + f.pages.length, 0)).toBe(pages.length);
        for (const name of ["água", "constructor", "__proto__", "hey/hello", "hey", "two words", "none", "5"]) {
          const key = fold(name);
          const expected =
            snapshot.find((p) => fold(p.title) === key) ??
            snapshot.find((p) => fold(p.folder ? `${p.folder}/${p.title}` : p.title) === key) ??
            snapshot.find((p) => p.slug === wikiSlug(name));
          expect(resolveWikiLink(snapshot, `${name}#section`)).toBe(expected);
        }
      }
      const names = pages.map((p) => p.title);
      expect(wikiLinksIn(names.map((n) => `![[${n}]] [[${n}|label]]`).join(" "))).toEqual(
        names.filter((n, i) => n && names.indexOf(n) === i),
      );
    },
    { maxSize: 100 },
  );
});

test("wiki completion looks back only as far as a valid title and consumes one closing pair", () => {
  expect(wikiQuery("[[ok ", -1)).toBeNull();
  for (const n of [0, 1, 79, 80, 81, 1024]) {
    for (const prefix of ["", "[[other]] ", "x".repeat(10000)])
      for (const tail of ["", " end", "]] end", "]]]] end"]) {
        const text = `${prefix}[[${"x".repeat(n)}${tail}`;
        const token = wikiQuery(text, prefix.length + 2 + n);
        if (n > 80) {
          expect(token).toBeNull();
          continue;
        }
        if (!token) throw new Error("Missing query");
        const head = `${prefix}[[Água]]`;
        expect(completeWikiLink(text, token, "Água")).toEqual({
          text: head + tail.replace(/^\]\]/, ""),
          start: head.length,
          end: head.length,
        });
      }
  }
});

test("both editor toolbars read selection on press and keep the selected text inside the new marks", () => {
  for (const placeholder of [true, false]) {
    const body = "the words";
    let start = 0;
    let result = { text: "", start: 0, end: 0 };
    const tools = wikiTools(
      body,
      () => ({ start, end: body.length }),
      (r) => {
        result = r;
      },
      ((key: string) => key) as Parameters<typeof wikiTools>[3],
      placeholder,
    );
    for (start = 0; start <= body.length; start++) {
      for (const key of ["link", "bold", "italic", "code"] as const) {
        tools[key]();
        const empty = key === "link" && !placeholder;
        expect(result.text.slice(result.start, result.end)).toBe(
          body.slice(start) ||
            (empty
              ? ""
              : {
                  link: "wiki.editor.linkText",
                  code: "wiki.editor.codeSample",
                  italic: "wiki.editor.italicText",
                  bold: "wiki.editor.boldText",
                }[key]),
        );
      }
    }
  }
});
