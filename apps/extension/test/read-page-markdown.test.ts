import { describe, expect, test } from "bun:test";
import { renderMarkdown } from "../src/markdown";
import { readPage } from "../src/read-page";

describe("readPage", () => {
  test("short-circuits on the first matching container with a single innerText layout read", () => {
    const saved = { window: globalThis.window, document: globalThis.document, location: globalThis.location };
    let reads = 0;
    const mk = (text: string) => ({
      get innerText() {
        reads += 1;
        return text;
      },
    });
    const article = mk(`  ${"Hello world ".repeat(30)}\n\n\nNext paragraph  `);
    const main = mk("M".repeat(300));
    const roleMain = mk("R".repeat(300));
    const body = mk("B".repeat(300));
    try {
      (globalThis as Record<string, unknown>).window = { getSelection: () => "  picked  " };
      (globalThis as Record<string, unknown>).location = { href: "https://example.com/post" };
      (globalThis as Record<string, unknown>).document = {
        title: "Post",
        body,
        querySelector: (q: string) => (q === "article" ? article : q === "main" ? main : roleMain),
      };
      const out = readPage(500);
      expect(reads).toBe(1);
      expect(out.selection).toBe("picked");
      expect(out.text).toContain("Hello world");
      expect(out.text).toContain("\n\nNext paragraph");
    } finally {
      Object.assign(globalThis, saved);
    }
  });

  test("falls back to main and then body when earlier containers are short or absent", () => {
    const saved = { window: globalThis.window, document: globalThis.document, location: globalThis.location };
    let reads = 0;
    const mk = (text: string) => ({
      get innerText() {
        reads += 1;
        return text;
      },
    });
    const shortArticle = mk("Too short");
    const body = mk("Body fallback content");
    try {
      (globalThis as Record<string, unknown>).window = { getSelection: () => "" };
      (globalThis as Record<string, unknown>).location = { href: "https://example.com" };
      (globalThis as Record<string, unknown>).document = {
        title: "Fallback",
        body,
        querySelector: (q: string) => (q === "article" ? shortArticle : null),
      };
      const out = readPage(500);
      expect(reads).toBe(2);
      expect(out.text).toBe("Body fallback content");
    } finally {
      Object.assign(globalThis, saved);
    }
  });
});

describe("renderMarkdown", () => {
  type FakeNode = {
    tagName: string;
    children: (FakeNode | string)[];
    textContent?: string;
    href?: string;
    className?: string;
    tabIndex?: number;
    append: (...nodes: (FakeNode | string)[]) => void;
  };
  const mkNode = (tag: string): FakeNode => ({
    tagName: tag.toUpperCase(),
    children: [],
    append(...nodes) {
      this.children.push(...nodes);
    },
  });

  test("renders plain fast path and rich inline/block markdown identically", () => {
    const savedDoc = globalThis.document;
    (globalThis as Record<string, unknown>).document = {
      createDocumentFragment: () => mkNode("#frag"),
      createElement: (tag: string) => mkNode(tag),
    };
    try {
      const plain = renderMarkdown("Plain line one\r\nPlain line two") as unknown as FakeNode;
      expect(plain.children).toHaveLength(1);
      const p = plain.children[0] as FakeNode;
      expect(p.tagName).toBe("P");
      expect(p.children[0]).toBe("Plain line one");
      expect((p.children[1] as FakeNode).tagName).toBe("BR");
      expect(p.children[2]).toBe("Plain line two");

      const rich = renderMarkdown(
        "Hello **bold** _em_ `code` [site](https://dougbot.app) and https://example.com\n\n::card[skip]\n- item *one*",
      ) as unknown as FakeNode;
      expect(rich.children.map((n) => (n as FakeNode).tagName)).toEqual(["P", "UL"]);
      const richP = rich.children[0] as FakeNode;
      expect(richP.children.map((c) => (typeof c === "string" ? "#text" : c.tagName))).toEqual([
        "#text",
        "STRONG",
        "#text",
        "EM",
        "#text",
        "CODE",
        "#text",
        "A",
        "#text",
        "A",
      ]);
      const links = richP.children.filter((c): c is FakeNode => typeof c !== "string" && c.tagName === "A");
      expect(links.map((a) => [a.href, a.textContent])).toEqual([
        ["https://dougbot.app", "site"],
        ["https://example.com", "https://example.com"],
      ]);
    } finally {
      globalThis.document = savedDoc;
    }
  });
});
