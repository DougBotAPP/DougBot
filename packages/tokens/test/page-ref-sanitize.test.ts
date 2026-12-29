import { describe, expect, test } from "bun:test";
import { sanitizeOuterHtmlSnippet } from "../src/page-ref";

describe("sanitizeOuterHtmlSnippet", () => {
  test("fast-paths non-input HTML and redacts input values including quotes, truncation, and spacing", () => {
    const plain = '<div class="card" value="keep">Hello</div>';
    expect(sanitizeOuterHtmlSnippet(plain)).toBe(plain);

    expect(sanitizeOuterHtmlSnippet('<input type="password" value="hunter2">')).toBe(
      '<input type="password" value="[redacted]">',
    );
    expect(sanitizeOuterHtmlSnippet("<INPUT name='x' VALUE = 'a > b' data-value='keep'>")).toBe(
      "<INPUT name='x' value=\"[redacted]\" data-value='keep'>",
    );
    expect(sanitizeOuterHtmlSnippet('<input x=" value=keep " value=secret123>')).toBe(
      '<input x=" value=keep " value="[redacted]">',
    );
    expect(sanitizeOuterHtmlSnippet('<input value="">')).toBe('<input value="[redacted]">');
    expect(sanitizeOuterHtmlSnippet('<input value="truncated')).toBe('<input value="[redacted]"');
    expect(sanitizeOuterHtmlSnippet('<input value   value="secret">')).toBe('<input value value="[redacted]">');
    expect(sanitizeOuterHtmlSnippet("<input value= >")).toBe("<input value= >");
  });

  test("avoids ReDoS on space-heavy input tags", () => {
    const bad = `<input type="text"${" ".repeat(30_000)}name="q">`;
    const t0 = performance.now();
    expect(sanitizeOuterHtmlSnippet(bad)).toBe(bad);
    expect(performance.now() - t0).toBeLessThan(100);
  });
});
