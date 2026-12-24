import { describe, expect, test } from "bun:test";
import { firstMentioned, mentionsHandle, parseMarkdown } from "../src/markdown";
import { insertQuotes, quoteBlock, quotesIn, removeQuote, withoutQuotes } from "../src/quote";

/** The draft with its caret as `|`, and the edit written the same way. */
const at = (marked: string) => ({ value: marked.replace("|", ""), caret: marked.indexOf("|") });
const quoted = (marked: string, ...passages: string[]) => {
  const { value, caret } = at(marked);
  const e = insertQuotes(value, caret, passages);
  expect(e.start).toBe(e.end);
  return `${e.value.slice(0, e.start)}|${e.value.slice(e.start)}`;
};

describe("quoteBlock", () => {
  test("every line is quoted, the empty ones too, and the edges are trimmed", () => {
    expect(quoteBlock("\n\none\n\n  two  \r\nthree\n")).toBe("> one\n>\n>   two\n> three");
    expect(quoteBlock(" \n ")).toBe("");
  });

  test("a list, code and a quote inside stay one quote", () => {
    for (const text of ["- a\n- b", "```ts\nconst a = 1\n```", "> said\nanswered", "# title\n---\n| a | b |"]) {
      const blocks = parseMarkdown(quoteBlock(text), { breaks: true });
      expect(blocks.map((b) => b.type)).toEqual(["quote"]);
    }
  });
});

describe("insertQuotes", () => {
  test("goes where the caret is, with the caret on an empty line under it", () => {
    expect(quoted("|", "a")).toBe("> a\n\n|");
    expect(quoted("before|", "a")).toBe("before\n\n> a\n\n|");
    expect(quoted("|after", "a")).toBe("> a\n\n|\n\nafter");
    expect(quoted("before\n|\nafter", "a\nb")).toBe("before\n\n> a\n> b\n\n|\n\nafter");
  });

  test("two quotes and two comments, one after the other", () => {
    let draft = insertQuotes("", 0, ["first"]);
    draft = { ...draft, value: `${draft.value}about the first` };
    draft = insertQuotes(draft.value, draft.value.length, ["second"]);
    const body = `${draft.value}about the second`;
    expect(body).toBe("> first\n\nabout the first\n\n> second\n\nabout the second");
    expect(parseMarkdown(body).map((b) => b.type)).toEqual(["quote", "paragraph", "quote", "paragraph"]);
  });

  test("two passages at once are two quotes", () => {
    expect(quoted("|", "a", " ", "b")).toBe("> a\n\n> b\n\n|");
  });

  test("never splits a quote or code: it goes after it", () => {
    expect(quoted("> one| two\n> three\nafter", "a")).toBe("> one two\n> three\n\n> a\n\n|\n\nafter");
    expect(quoted("```\ncode|\n```\nafter", "a")).toBe("```\ncode\n```\n\n> a\n\n|\n\nafter");
    expect(quoted("```\ncode|", "a")).toBe("```\ncode\n```\n\n> a\n\n|");
  });

  test("nothing to quote changes nothing", () => {
    expect(quoted("a|b", "  \n")).toBe("a|b");
  });
});

describe("removeQuote", () => {
  const body = "> one\n> more\n\ncomment one\n\n> two\n\ncomment two";

  test("takes that quote alone out, the comments stay", () => {
    expect(quotesIn(body).map((q) => q.text)).toEqual(["one\nmore", "two"]);
    expect(removeQuote(body, 0).value).toBe("comment one\n\n> two\n\ncomment two");
    expect(removeQuote(body, 1).value).toBe("> one\n> more\n\ncomment one\n\ncomment two");
    expect(removeQuote(body, 5).value).toBe(body);
    expect(removeQuote("> only", 0).value).toBe("");
  });

  test("what looks like a quote inside code is code", () => {
    expect(quotesIn("```\n> a\n```\n> b").map((q) => q.text)).toEqual(["b"]);
  });
});

describe("a name inside a quote", () => {
  test("calls nobody", () => {
    expect(withoutQuotes("> ask @ana\n\n@bia, see this")).toBe("\n\n@bia, see this");
    expect(mentionsHandle("> ask @ana\n\nfine", "ana")).toBe(false);
    expect(mentionsHandle("> ask @bia\n\nfine, @ana", "ana")).toBe(true);
    expect(firstMentioned("> @ana\n\n@bia", [{ handle: "ana" }, { handle: "bia" }])?.handle).toBe("bia");
  });
});
