import { expect, test } from "bun:test";
import { htmlToText } from "@dougbot/adapters";
import { pagePreview } from "../src/page-evidence";
import { mapLines, markdownHeadings, type PageHeading, pageHeadings, pagePart } from "../src/page-parts";

const url = "https://docs.example/manual";
function reader(text: string, html?: string) {
  const page = { text, headings: pageHeadings(text, html), url, budget: 20000 };
  const owner = {};
  return (section: string) => pagePart({ ...page, pick: { section } }, owner);
}

test("e49711c28a 7e77fd842e: the section is its body, even when the table of contents spells the title better", () => {
  for (const [id, label] of [
    ["1", "Introdução"],
    ["12.2", "Limites"],
    ["12.20", "421 Misdirected Request"],
    ["B.2", "Mudanças"],
  ] as const) {
    const lead = id.startsWith("B") ? "Appendix" : "Section";
    const nav = `Table of contents\n\n${id}. ${label}\n\n99. References\n\n`;
    for (const style of ["anchors", "spaced", "markdown"]) {
      const heading = style === "anchors" ? `<a href="#n">${id}. </a><a href="#title">${label}</a>` : `${id}. ${label}`;
      const html = `<p>${nav}</p><h2>${heading}</h2><p>Body of ${id}</p><h2>99. References</h2><p>After</p>`;
      const read =
        style === "markdown"
          ? reader(`${nav}## ${heading}\nBody of ${id}\n## 99. References\nAfter`)
          : reader(htmlToText(html), html);
      for (const name of [id, `${lead} ${id}`, label, `${id}. ${label}`, `§ ${id}`]) {
        const result = read(name);
        expect(result.found).toBe(true);
        expect(result.text).toContain(`Body of ${id}`);
        expect(result.text).not.toContain("After");
      }
      for (const missing of ["999", "Section 10.1", "12.200"]) expect(read(missing).found).toBe(false);
    }
  }
});

test("e49711c28a: a repeated heading is a choice of lines, never proof from the first subsection", () => {
  for (const title of ["Limites", "Âmbito", "Examples"]) {
    for (const numbered of [false, true]) {
      const label = (n: number) => (numbered ? `${n}. ${title}` : title);
      const read = reader(`# A\n## ${label(1)}\nFirst\n# B\n## ${label(2)}\nSecond`);
      for (const name of [title, title.slice(0, 4), title.toLowerCase()]) {
        const result = read(name);
        expect(result.found).toBe(false);
        expect(result.text).toContain("2: ");
        expect(result.text).toContain("5: ");
        expect(result.text).not.toContain("First");
        expect(pagePreview(result.text)).toBe("(no match)");
      }
      if (numbered) for (const n of [1, 2]) expect(read(String(n)).text).toContain(n === 1 ? "First" : "Second");
    }
  }
});

test("7e77fd842e: actual headings win over an earlier partial match or a prefix of another section number", () => {
  for (const n of [1, 2, 9, 10, 20, 90]) {
    const read = reader(
      `# ${n}0. Introduction to routing\nWrong\n# ${n}. Routing\nRight\n# ${n}1. Routing notes\nAfter`,
    );
    for (const name of ["Routing", String(n), `Section ${n}`]) expect(read(name).text).toContain("Right");
    expect(read(`${String(n).slice(0, 1)}00.7`).found).toBe(false);
  }
});

test("7e77fd842e e49711c28a: only a matching fence of at least the opening length ends a code example", () => {
  for (const marker of ["\x60", "~"])
    for (const size of [4, 5, 8]) {
      const open = marker.repeat(size);
      const close = marker.repeat(size + 1);
      for (const inside of [open.slice(1), marker === "~" ? "\x60\x60\x60" : "~~~", `${open} text`]) {
        const block = [`${open}md`, inside, "", "# Hidden", "", "1. Hidden", "", "2. Example", "", close].join("\n");
        const md = reader(`${block}\n# Visible\nBody`);
        expect(md("Hidden").found).toBe(false);
        expect(md("Visible").text).toContain("Body");
        const plain = reader(`${block}\n\n3. Visible\n\nBody\n\n4. More`);
        expect(plain("Hidden").found).toBe(false);
        expect(plain("3").text).toContain("Body");
      }
    }
});

test("7e77fd842e 1cf547e619: only placed HTML headings take precedence over the full Markdown scan", () => {
  for (const newline of ["\n", "\r\n", "\r", "\u2028", "\u2029"]) {
    for (const first of ["", "İ🍋", "# One", "~~~", "`".repeat(4)]) {
      for (const marker of ["", " ", "## ", " # ", "######\t", "####### ", "~~~", "`".repeat(3)]) {
        for (const last of ["", " # End", "# End", "~~~\n## End"]) {
          const text = [first, `${marker}Árvore 🍏`, last].join(newline);
          const expected = markdownHeadings(text.split("\n"));
          for (const source of [undefined, null, [], "<p>Body</p>", [{ line: 1, title: "Removed", level: 2 }]]) {
            expect(pageHeadings(text, source)).toEqual(expected);
          }
          const html = [{ title: "Visible", line: 1, level: 3 }];
          expect(pageHeadings(`Visible\n${text}`, html)).toEqual(html);
        }
      }
    }
  }
});

test("7e77fd842e: the map fits its room including digits, newlines and the exact omitted count", () => {
  for (const n of [9, 10, 99, 100, 101, 1001]) {
    const headings = Array.from({ length: n }, (_, i) => ({ line: i + 1, title: "🍏", level: 3 }));
    for (const max of [0, 20, 61, 65, 101, 104, 105, 159, 303, 6000]) {
      const map = mapLines(headings, max);
      expect(map.join("\n").length).toBeLessThanOrEqual(max);
      if (max > 100 && map.length < n) expect(map.at(-1)).toContain(`and ${n - map.length + 1} more headings`);
      if (max >= n * 10) expect(map).toHaveLength(n);
    }
  }
});

test("7e77fd842e: only a visible heading can place its title, regardless of earlier identical lines", () => {
  for (const title of ["Árvore", "Units", "🍏", "Next &amp; previous"]) {
    for (const space of ["", " ", "\n", "\n\n", "\r\n\t"]) {
      for (const n of [0, 1, 25]) {
        const nav = `<p>${title}</p>`.repeat(n);
        const html = `${nav}<!--<h4>${title}</h4>--><h3 hidden>${title}</h3><h2>${space}<b>${title}</b>${space}</h2><p>Body</p>`;
        const tags: PageHeading[] = [];
        const text = htmlToText(html, tags);
        expect(text).toBe(htmlToText(html));
        const lines = text.split("\n");
        const visible = htmlToText(title);
        const expected = [{ line: lines.lastIndexOf(visible) + 1, level: 2, title: visible }];
        expect(pageHeadings(text, tags)).toEqual(expected);
        expect(pageHeadings(text, html)).toEqual(expected);
        expect(pageHeadings(text.replaceAll(visible, ""), tags)).toEqual([]);
      }
    }
  }
});

test("039b3ea55a 029ee494ef: a heading index cannot change the visible text or add lines from hidden content", () => {
  for (const prefix of ["", "İ🍋İ", "\n\n\n", "<i", "&#xA;", "<br>", "\u0000+3", "&#0;+3", "&#x0;-1"]) {
    for (const wrapper of ["h1", "H3", "h6"]) {
      for (const inner of ["A\tB", "A\nB", "&#xA;Item", "<span hidden>secret</span>B", "A</h6>B", "<h2>inner</h2>"]) {
        const html = `${prefix}<${wrapper}>${inner}</${wrapper}><h2 hidden>secret</h2><p>After</p>`;
        const tags: PageHeading[] = [];
        const text = htmlToText(html, tags);
        expect(text).toBe(htmlToText(html));
        expect(text.endsWith("After")).toBe(true);
        for (const h of tags) {
          expect(text.split("\n")[h.line - 1]).toBe(h.title);
          expect(h.title).not.toContain("secret");
        }
      }
    }
  }
});

test("e49711c28a: cached title matches belong to the same heading list and page", () => {
  const owner = {};
  const content = "A paragraph from the body. ".repeat(120);
  const a = { line: 1, level: 2, title: "1. Limits" };
  const b = { line: 3, level: 2, title: "2. Limits" };
  for (const name of ["First", "New"]) {
    const text = [a.title, name, b.title, content].join("\n");
    for (const headings of [[a], [b], [a, b], [a]]) {
      const o = { url, text, headings, pick: { section: "Limits" }, budget: 4000 };
      const current = pagePart(o);
      expect(pagePart(o, owner)).toEqual(current);
      expect(pagePart(o, owner)).toEqual(current);
      expect(current.found).toBe(headings.length === 1);
      expect(current.text.includes(name)).toBe(headings.length === 1 && headings[0] === a);
    }
  }
});
