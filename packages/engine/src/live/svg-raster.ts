import { brandFontFiles } from "../pdf";
import { loadResvg } from "../square-image";
import { setSvgRasterizer } from "./svg";

type LoadedRasterizer = {
  resvg: NonNullable<Awaited<ReturnType<typeof loadResvg>>>;
  fontBuffers: Uint8Array[];
};

const utf8 = new TextDecoder();
let loaded: Promise<LoadedRasterizer | null> | null = null;

function loadRasterizer(): Promise<LoadedRasterizer | null> {
  loaded ??= (async () => {
    try {
      const resvg = await loadResvg();
      if (!resvg) return null;
      return { resvg, fontBuffers: brandFontFiles() };
    } catch {
      return null;
    }
  })();
  return loaded;
}

export interface EnableSvgRasterizerOptions {
  /** Called once if resvg fails to load on the first SVG rasterization. */
  onLoadFailure?: () => void;
}

/**
 * Turns on drawing SVG pictures as PNGs (ADR 0196 §8) with resvg's WebAssembly build and the brand fonts, for what
 * can't show an SVG: exports, a model looking at a picture, references sent to an image AI. Loading resvg WASM and
 * reading font files is deferred until the first actual SVG rasterization so idle processes keep no WASM memory.
 * If resvg fails to load on first use, rasterization returns null and SVG pictures are left out.
 */
export async function enableSvgRasterizer(options?: EnableSvgRasterizerOptions): Promise<boolean> {
  let notifiedFailure = false;
  setSvgRasterizer(async (svg) => {
    const ready = await loadRasterizer();
    if (!ready) {
      if (!notifiedFailure) {
        notifiedFailure = true;
        options?.onLoadFailure?.();
      }
      return null;
    }
    const drawing = new ready.resvg.Resvg(utf8.decode(svg), {
      font: { fontBuffers: ready.fontBuffers, loadSystemFonts: false, defaultFontFamily: "Onest" },
    });
    try {
      return drawing.render().asPng();
    } finally {
      drawing.free();
    }
  });
  return true;
}
