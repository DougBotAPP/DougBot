import { brandFontFiles } from "../pdf";
import { loadResvg } from "../square-image";
import { setSvgRasterizer } from "./svg";

/**
 * Turns on drawing SVG pictures as PNGs (ADR 0196 §8) with resvg's WebAssembly build and the brand fonts, for what
 * can't show an SVG: exports, a model looking at a picture, references sent to an image AI. False when it can't load:
 * those then leave SVG pictures out, as without it. The SVG is already sanitized and bounded when it gets here.
 */
export async function enableSvgRasterizer(): Promise<boolean> {
  try {
    const resvg = await loadResvg();
    if (!resvg) return false;
    const fontBuffers = brandFontFiles();
    setSvgRasterizer(async (svg) => {
      const drawing = new resvg.Resvg(new TextDecoder().decode(svg), {
        font: { fontBuffers, loadSystemFonts: false, defaultFontFamily: "Onest" },
      });
      try {
        return drawing.render().asPng();
      } finally {
        drawing.free();
      }
    });
    return true;
  } catch {
    return false;
  }
}
