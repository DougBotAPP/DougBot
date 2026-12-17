import { describe, expect, test } from "bun:test";
import { isClicheSystemFont, isValidFontBinary, SONY_FONT_PACK, SONY_FONT_ZIP_EXTRAS } from "../src/sony-fonts";

describe("SONY curated font pack", () => {
  test("pins SHA-256 hashes, unique filenames, valid roles, and zero cliché system fonts", () => {
    expect(SONY_FONT_PACK.length).toBeGreaterThanOrEqual(20);
    const seenFiles = new Set<string>();
    const families = new Set<string>();
    for (const entry of SONY_FONT_PACK) {
      expect(entry.family.trim().length).toBeGreaterThan(0);
      expect(entry.styleHint.trim().length).toBeGreaterThan(10);
      expect(entry.license).toBe("OFL-1.1");
      expect(entry.files.length).toBeGreaterThan(0);
      expect(isClicheSystemFont(entry.family)).toBe(false);
      families.add(entry.family);
      for (const f of entry.files) {
        expect(/^[0-9a-f]{64}$/.test(f.sha256)).toBe(true);
        expect(f.url.startsWith("https://")).toBe(true);
        expect(seenFiles.has(f.filename)).toBe(false);
        seenFiles.add(f.filename);
      }
    }
    for (const extra of SONY_FONT_ZIP_EXTRAS) {
      expect(/^[0-9a-f]{64}$/.test(extra.sha256)).toBe(true);
      expect(extra.zipPath.length).toBeGreaterThan(0);
      expect(isClicheSystemFont(extra.family)).toBe(false);
      expect(seenFiles.has(extra.filename)).toBe(false);
      seenFiles.add(extra.filename);
    }
    // Editorial essentials are present in the curated pack.
    expect(families.has("Space Grotesk")).toBe(true);
    expect(families.has("Geist")).toBe(true);
    expect(families.has("Instrument Serif")).toBe(true);
    expect(families.has("Playfair Display")).toBe(true);
    expect(families.has("EB Garamond")).toBe(true);
    expect(families.has("Libre Baskerville")).toBe(true);
    expect(families.has("Bodoni Moda")).toBe(true);
  });

  test("isValidFontBinary accepts sfnt/TTF/OTF/TTC headers and rejects HTML/text stubs", () => {
    expect(isValidFontBinary(new Uint8Array([0x00, 0x01, 0x00, 0x00, 0, 19, 1, 0, 0, 4, 0, 48]))).toBe(true);
    expect(isValidFontBinary(new TextEncoder().encode("OTTO\x00\x0c\x00\x80\x00\x03\x00`"))).toBe(true);
    expect(isValidFontBinary(new TextEncoder().encode("ttcf\x00\x02\x00\x00\x00\x00\x00\x04"))).toBe(true);
    expect(isValidFontBinary(new TextEncoder().encode("<!DOCTYPE html><html>404</html>"))).toBe(false);
    expect(isValidFontBinary(new TextEncoder().encode("short"))).toBe(false);
  });

  test("isClicheSystemFont flags OS/web fallbacks and allows curated editorial typefaces", () => {
    for (const cliché of [
      "Arial",
      "Arial Bold",
      "Roboto",
      "Helvetica",
      "Helvetica Neue",
      "Liberation Sans",
      "DejaVu Sans",
      "Open Sans",
      "Lato",
      "Segoe UI",
      "system-ui",
      "sans-serif",
      "'Roboto', sans-serif",
    ]) {
      expect(isClicheSystemFont(cliché)).toBe(true);
    }
    for (const curated of [
      "Space Grotesk",
      "Space Grotesk Bold",
      "Instrument Serif",
      "Instrument Serif Italic",
      "Bricolage Grotesque",
      "Geist",
      "Playfair Display",
      "Inter",
      "Inter Display",
      "EB Garamond",
      "Libre Baskerville",
      "Bodoni Moda",
      "Host Grotesk",
      "DM Serif Display",
    ]) {
      expect(isClicheSystemFont(curated)).toBe(false);
    }
  });
});
