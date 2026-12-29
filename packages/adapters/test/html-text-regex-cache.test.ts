import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  clearCloseTagRegexCache,
  closeTagRegex,
  closeTagRegexCacheSize,
  concealedParts,
  htmlToText,
  MAX_CLOSE_TAG_REGEX_CACHE,
  withoutCode,
} from "../src/html-text";

beforeEach(() => {
  clearCloseTagRegexCache();
});

afterEach(() => {
  clearCloseTagRegexCache();
});

describe("htmlToText closing-tag regex cache invariants", () => {
  test("closeTagRegex reuses cached regexes case-insensitively and enforces LRU bound", () => {
    const a = closeTagRegex("script");
    const b = closeTagRegex("SCRIPT");
    const c = closeTagRegex("ScRiPt");
    expect(a).toBe(b);
    expect(a).toBe(c);
    expect(closeTagRegexCacheSize()).toBe(1);

    clearCloseTagRegexCache();
    const first = closeTagRegex("tag0");
    const second = closeTagRegex("tag1");
    for (let i = 2; i < MAX_CLOSE_TAG_REGEX_CACHE; i++) {
      closeTagRegex(`tag${i}`);
    }
    expect(closeTagRegexCacheSize()).toBe(MAX_CLOSE_TAG_REGEX_CACHE);

    // Promote tag0 while cache is full, then overflow by one to evict tag1.
    expect(closeTagRegex("tag0")).toBe(first);
    closeTagRegex(`tag${MAX_CLOSE_TAG_REGEX_CACHE}`);
    expect(closeTagRegexCacheSize()).toBe(MAX_CLOSE_TAG_REGEX_CACHE);
    expect(closeTagRegex("tag0")).toBe(first);
    expect(closeTagRegex("tag1")).not.toBe(second);
  });

  test("htmlToText preserves exact output across script, style, noscript, svg, template, links and case-mixed tags", () => {
    const page = [
      "<!DOCTYPE html>",
      "<html><HEAD><TITLE>Ignored Title</TITLE></head><body>",
      "<STYLE>.x { display: block; }</sTyLe>",
      "<SCRIPT type='text/javascript'>alert('x')</script  >",
      "<NOSCRIPT><p>Hidden fallback</p></NoScRiPt >",
      "<template><p>Template secret</p></template>",
      "<svg viewBox='0 0 10 10'><title>Chart Title</title><g><text>Revenue 42</text></g></svg>",
      "<p>Visit <A href='https://example.com/a'>Alpha <b>One</b></a > and <a href=\"https://example.com/b\">Beta</A>.</p>",
      "<p>Inline <a href='https://example.com/c'>https://example.com/c</a> and <a href='javascript:alert(1)'>safe label</a>.</p>",
      "<div hidden>outer <div>nested</div> still hidden</div>",
      "<p>Done</p>",
      "</body></html>",
    ].join("");

    const expected = [
      "Revenue 42",
      "Visit Alpha One (https://example.com/a) and Beta (https://example.com/b).",
      "",
      "Inline https://example.com/c and safe label.",
      "",
      "Done",
    ].join("\n");

    // Repeated calls must return byte-identical output (no stale `lastIndex` bleed).
    for (let i = 0; i < 5; i++) {
      expect(htmlToText(page)).toBe(expected);
    }
    expect(closeTagRegexCacheSize()).toBeLessThanOrEqual(MAX_CLOSE_TAG_REGEX_CACHE);
    expect(closeTagRegexCacheSize()).toBe(6);
  });

  test("unclosed tags and nested/case-mixed markup remain exact across repeated runs", () => {
    const cases: [string, string][] = [
      ["a<SCRIPT>drop</script >b<SCRIPT>unclosed", "abunclosed"],
      [
        '<a href="https://x.test">first</a> mid <A HREF="https://y.test">second</A  > <a href="z">open',
        "first (https://x.test) mid second (https://y.test) open",
      ],
      ["<style>a{}</STYLE><noscript>no</NOSCRIPT><p>ok</p>", "ok"],
      ["<template><div><span>t</span></div></template><svg><text>v</text></svg>", "v"],
    ];

    for (const [input, expected] of cases) {
      expect(htmlToText(input)).toBe(expected);
      expect(htmlToText(input)).toBe(expected);
    }
  });

  test("concealedParts and withoutCode stay consistent across case-mixed tags and collapsed boxes", () => {
    const html =
      '<SCRIPT type="text/plain">note</SCRIPT><Style>body{}</STYLE><div style="width:0px;height:0">collapsed</div><p>visible</p>';
    for (let i = 0; i < 3; i++) {
      expect(concealedParts(html).map((p) => [p.by, p.inner])).toEqual([
        ["unread", "note"],
        ["style", "collapsed"],
      ]);
      expect(withoutCode(html)).toBe(
        '<SCRIPT type="text/plain"></SCRIPT><Style></STYLE><div style="width:0px;height:0">collapsed</div><p>visible</p>',
      );
    }
  });
});
