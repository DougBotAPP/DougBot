import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const src = (path: string) => readFileSync(join(import.meta.dir, "../src", path), "utf8");

// iPhone QA at the largest accessibility text size: "Ler QR code" and "Digitar o endereço" stayed small among huge
// words, the button's label capped at CHROME_MAX_SCALE. A button's words are what it does: they grow with the
// person's text size all the way, wrap rather than shrink or end in "…", and the button grows under them.
test("every button of the kit draws its label with the shared, uncapped text props", () => {
  const button = src("ui/Button.tsx");
  const label = button.match(/export const BUTTON_LABEL = (\{[^}]*\})/)?.[1] ?? "";
  expect(label).toContain("allowFontScaling: true");
  expect(label).not.toContain("maxFontSizeMultiplier");
  expect(label).not.toContain("numberOfLines");
  for (const file of ["ui/Button.tsx", "ui/HoldButton.tsx", "ui/SlideButton.tsx", "ui/RowAction.tsx"]) {
    const text = src(file);
    expect(text).toContain("{...BUTTON_LABEL}");
    // No cap, no single line, no shrinking on the label (the file has one text: the label).
    expect(text).not.toMatch(/maxFontSizeMultiplier=/);
    expect(text).not.toMatch(/numberOfLines=\{1\}/);
    expect(text).not.toMatch(/adjustsFontSizeToFit/);
    expect(text).not.toMatch(/allowFontScaling=\{false\}/);
  }
});

test("a button grows with its words: a minimum height, never a fixed one", () => {
  expect(src("ui/Button.tsx")).toMatch(/minHeight: s\.height/);
  expect(src("ui/HoldButton.tsx")).toMatch(/minHeight: s\.height/);
  expect(src("ui/SlideButton.tsx")).toMatch(/minHeight: s\.height/);
  const row = src("ui/RowAction.tsx");
  expect(row).toMatch(/row: \{ minHeight: 32 \}/);
  expect(row).not.toMatch(/row: \{ height:/);
});
