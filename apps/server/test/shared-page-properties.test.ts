import { expect, test } from "bun:test";
import { previewLine, withSharedPreview } from "../src/http/shared-page";

test("1ddbb589e6: the title, description and link remain literal in every preview field", () => {
  const template = (t: string, d: string, u: string) =>
    `<title>${t}</title><meta name="description" content="${d}" /><meta property="og:url" content="${u}" /><meta property="og:title" content="${t}" /><meta property="og:description" content="${d}" /><meta name="twitter:title" content="${t}" /><meta name="twitter:description" content="${d}" /><meta property="og:image" content="keep" />`;
  const html = template("t", "d", "u");
  for (const [text, escaped] of [
    ["$&", "$&amp;"],
    ["$$", "$$"],
    ["$'", "$'"],
    [`$${String.fromCharCode(96)}`, `$${String.fromCharCode(96)}`],
    ['"<A & B>"', "&quot;&lt;A &amp; B&gt;&quot;"],
  ] as const) {
    const value = withSharedPreview(html, { title: `t${text}`, description: `d${text}`, url: `u${text}` });
    expect(value).toBe(template(`t${escaped}`, `d${escaped}`, `u${escaped}`));
  }
});
test("shared descriptions collapse spaces before choosing a whole word or a whole character", () => {
  for (const n of [10, 50, 200]) {
    for (const i of [n * 0.6, n * 0.6 + 1, n - 1]) {
      const left = "x".repeat(i);
      const raw = `${left}\n\t${"y".repeat(n)}`;
      expect(previewLine(raw, n)).toBe(`${i > n * 0.6 ? left : raw.replace(/\s+/g, " ").slice(0, n)}…`);
    }
    for (const mark of ["💡", "🇧🇷", "👩🏿‍💻", "q\u0308"]) {
      for (let i = 1; i < mark.length; i++) {
        const prefix = "x".repeat(n - i);
        expect(previewLine(`${prefix + mark} words`, n)).toBe(`${prefix}…`);
      }
    }
  }
});
