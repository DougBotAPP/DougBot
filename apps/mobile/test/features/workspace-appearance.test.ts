import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ACCENTS, accentColors, PALETTES, paletteColors } from "@dougbot/client/lib/appearance";
import { contrastRatio } from "../../src/lib/nav";
import { focusRim, glassLook } from "../../src/ui/glass-look";
import { appColors, simpleColors, workspaceColors } from "../../src/ui/palette";

describe("workspace appearance", () => {
  test("simple mode's default color is the lime, the same as the web's simple mode", () => {
    const css = readFileSync(join(import.meta.dir, "../../../web/src/simple-mode.css"), "utf8");
    const webAccent = (light: boolean) => {
      const block = css.split(light ? '[data-theme="light"] {' : "[data-simple-mode] {")[1] ?? "";
      return block.match(/--vd-accent:\s*(#[0-9a-f]{6})/i)?.[1]?.toUpperCase();
    };
    for (const scheme of ["dark", "light"] as const) {
      const colors = simpleColors(appColors(scheme), scheme);
      expect(colors.focusColor).toBe(webAccent(scheme === "light"));
      // The main action is lime with dark words, readable in both themes.
      expect(colors.action.toUpperCase()).toMatch(/^#(D2F780|C5F563)$/);
      expect(contrastRatio(colors.onAction, colors.action)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(colors.focusColor, colors.bg)).toBeGreaterThanOrEqual(4.5);
    }
  });

  for (const scheme of ["dark", "light"] as const) {
    test(`${scheme} keeps the original defaults and ignores flat palettes on glass`, () => {
      const base = appColors(scheme);
      expect(workspaceColors(base, scheme, false)).toBe(base);
      expect(workspaceColors(base, scheme, true, "default", "default")).toEqual(simpleColors(base, scheme));
      for (const palette of PALETTES) {
        expect(workspaceColors(base, scheme, false, "default", palette)).toBe(base);
        const colors = workspaceColors(base, scheme, true, "default", palette);
        const surfaces = paletteColors(palette, scheme);
        if (!surfaces) continue;
        expect(colors.bg).toBe(surfaces.pane);
        expect(contrastRatio(colors.faint, surfaces.card)).toBeGreaterThanOrEqual(4.5);
        expect(glassLook(scheme, "own", true, colors).solid).toBe(surfaces.own);
        expect(glassLook(scheme, "card", true, colors).solid).toBe(surfaces.card);
        for (const fill of Object.values(surfaces)) expect(contrastRatio(colors.ink, fill)).toBeGreaterThanOrEqual(4.5);
      }
      expect(base).toEqual(appColors(scheme));
    });

    test(`${scheme} highlights actions and focus without changing status`, () => {
      for (const simple of [true, false]) {
        const base = appColors(scheme);
        for (const palette of PALETTES) {
          const original = workspaceColors(base, scheme, simple, "default", palette);
          for (const accent of ACCENTS) {
            const colors = workspaceColors(base, scheme, simple, accent, palette);
            const highlight = accentColors(accent, scheme);
            if (!highlight) continue;
            const action = glassLook(scheme, "green", simple, colors);
            expect(action.solid).toBe(highlight.fill);
            expect(contrastRatio(action.ink, action.solid)).toBeGreaterThanOrEqual(4.5);
            expect(contrastRatio(colors.focusColor, colors.bg)).toBeGreaterThanOrEqual(3);
            expect(focusRim(scheme, simple, colors.accent).borderTopColor).toBe(highlight.fill);
            for (const token of ["attention", "ok", "warn", "badge", "danger", "info"] as const)
              expect(colors[token]).toBe(original[token]);
          }
        }
      }
    });
  }

  test("native switches use the selected accent and its contrasting thumb only when on", () => {
    const toggle = readFileSync(join(import.meta.dir, "../../src/ui/Toggle.tsx"), "utf8");
    expect(toggle).toContain('trackColor={{ false: off, true: colors.accent ?? (simple ? "#317256" : ON) }}');
    expect(toggle).toContain('thumbColor={value && colors.accent ? colors.onAction : "#FFFFFF"}');
    expect(toggle).toContain('Platform.OS === "web" && colors.accent ? { activeThumbColor: colors.onAction }');
  });

  test("native and web tab roots use the flat workspace backdrop in simple mode", () => {
    for (const suffix of [".android", "", ".web"]) {
      const layout = readFileSync(join(import.meta.dir, "../../app/(app)/(tabs)", `_layout${suffix}.tsx`), "utf8");
      expect(layout).toContain("simple ? colors.bg : stageLook(scheme).base");
    }
  });
});

test("tab search uses the workspace accent and the portal supplies its own outline strokes", () => {
  const tab = readFileSync(join(import.meta.dir, "../../src/features/shell/TabScreen.tsx"), "utf8");
  expect(tab).toContain("focusRim(scheme, simple, colors.accent)");
  const glyph = readFileSync(join(import.meta.dir, "../../src/ui/TabGlyphSvg.tsx"), "utf8");
  for (const path of ["roof", "outlineBody"]) {
    expect(glyph).toContain(`d={TAB_GLYPH_GEOMETRY.portal.${path}} fill="none" stroke={color}`);
  }
});
