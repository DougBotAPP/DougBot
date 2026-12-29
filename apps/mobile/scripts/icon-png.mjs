// SVG to the icon files' PNG and ICO (ADR 0179; DougBot's icons, docs/adr/doug-0010-doug-app-icons.md), with resvg.
// Plain ESM so the phone's build plugin runs it under Node (scripts/made-icons.mjs) and Bun runs it from the
// committed files' scripts (scripts/app-icons.ts, scripts/brand-assets.ts).
import zlib, { deflateSync } from "node:zlib";
import { Resvg } from "@resvg/resvg-js";

const PNG_SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

let crcTable = null;
function fallbackCrc32(b) {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }
  let c = 0xffffffff;
  for (let i = 0; i < b.length; i++) c = crcTable[(c ^ b[i]) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

const crc32 = typeof zlib.crc32 === "function" ? (b) => zlib.crc32(b) >>> 0 : fallbackCrc32;

function chunk(type, data) {
  const len = Buffer.allocUnsafe(4);
  len.writeUInt32BE(data.length, 0);
  const td = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.allocUnsafe(4);
  crc.writeUInt32BE(crc32(td), 0);
  return Buffer.concat([len, td, crc]);
}

const draw = (svg, width) =>
  new Resvg(svg, { fitTo: { mode: "width", value: width }, font: { loadSystemFonts: false } }).render();

/** Renders an SVG to raw premultiplied RGBA pixels via Resvg (`tiny-skia` native pixel layout). */
export function renderRgba(svg, width) {
  const img = draw(svg, width);
  return { width: img.width, height: img.height, pixels: img.pixels };
}

/**
 * Computes the tight non-transparent bounding box of an RGBA overlay so per-face compositing visits only the small
 * fraction of pixels covered by the eyes.
 */
export function trimOverlay(rgba) {
  const { width, height, pixels } = rgba;
  let x0 = width;
  let y0 = height;
  let x1 = -1;
  let y1 = -1;
  for (let y = 0; y < height; y++) {
    const row = y * width * 4;
    for (let x = 0; x < width; x++) {
      if (pixels[row + x * 4 + 3] > 0) {
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
    }
  }
  return { width, height, pixels, x0, y0, x1, y1 };
}

/**
 * Composites a trimmed premultiplied-alpha RGBA overlay onto premultiplied `base` into `out` (or a fresh copy of
 * `base.pixels`). Uses exact premultiplied Porter-Duff source-over (`out = src + dst * (1 - sa)`) only inside the
 * overlay's non-transparent bounding box, matching `resvg`/`tiny-skia` rasterization within <= 1 LSB.
 */
export function compositeOver(base, overlay, out = new Uint8Array(base.pixels.length)) {
  out.set(base.pixels);
  const { x0, y0, x1, y1, pixels: src, width } = overlay;
  if (x1 < x0 || y1 < y0) return out;
  for (let y = y0; y <= y1; y++) {
    const row = y * width * 4;
    for (let x = x0; x <= x1; x++) {
      const i = row + x * 4;
      const sa = src[i + 3];
      if (sa === 0) continue;
      if (sa === 255) {
        out[i] = src[i];
        out[i + 1] = src[i + 1];
        out[i + 2] = src[i + 2];
        out[i + 3] = 255;
        continue;
      }
      const inv = 255 - sa;
      out[i] = Math.min(255, src[i] + Math.round((out[i] * inv) / 255));
      out[i + 1] = Math.min(255, src[i + 1] + Math.round((out[i + 1] * inv) / 255));
      out[i + 2] = Math.min(255, src[i + 2] + Math.round((out[i + 2] * inv) / 255));
      out[i + 3] = Math.min(255, sa + Math.round((out[i + 3] * inv) / 255));
    }
  }
  return out;
}

/**
 * Encodes premultiplied RGBA pixels (from `renderRgba` / `compositeOver`) into a PNG buffer using either Sub
 * (filter 1, smaller and faster on smooth gradients) or None (filter 0). `opaque: true` writes colour type 2 (RGB,
 * no alpha channel), required for Apple app icons; `opaque: false` unpremultiplies semi-transparent pixels per PNG spec.
 */
export function encodeRgbaPng(pixels, width, height, { opaque = false, filter = "sub", level = 6 } = {}) {
  const bpp = opaque ? 3 : 4;
  const stride = width * bpp + 1;
  const raw = Buffer.allocUnsafe(stride * height);
  const useSub = filter === "sub";
  for (let y = 0; y < height; y++) {
    const rowOut = y * stride;
    const rowIn = y * width * 4;
    raw[rowOut] = useSub ? 1 : 0;
    if (useSub) {
      let pr = 0;
      let pg = 0;
      let pb = 0;
      let pa = 0;
      if (opaque) {
        for (let x = 0; x < width; x++) {
          const i = rowIn + x * 4;
          const o = rowOut + 1 + x * 3;
          const r = pixels[i];
          const g = pixels[i + 1];
          const b = pixels[i + 2];
          raw[o] = (r - pr) & 255;
          raw[o + 1] = (g - pg) & 255;
          raw[o + 2] = (b - pb) & 255;
          pr = r;
          pg = g;
          pb = b;
        }
      } else {
        for (let x = 0; x < width; x++) {
          const i = rowIn + x * 4;
          const o = rowOut + 1 + x * 4;
          const a = pixels[i + 3];
          let r = pixels[i];
          let g = pixels[i + 1];
          let b = pixels[i + 2];
          if (a === 0) {
            r = 0;
            g = 0;
            b = 0;
          } else if (a < 255) {
            r = Math.min(255, Math.round((r * 255) / a));
            g = Math.min(255, Math.round((g * 255) / a));
            b = Math.min(255, Math.round((b * 255) / a));
          }
          raw[o] = (r - pr) & 255;
          raw[o + 1] = (g - pg) & 255;
          raw[o + 2] = (b - pb) & 255;
          raw[o + 3] = (a - pa) & 255;
          pr = r;
          pg = g;
          pb = b;
          pa = a;
        }
      }
    } else if (opaque) {
      for (let x = 0; x < width; x++) {
        const i = rowIn + x * 4;
        const o = rowOut + 1 + x * 3;
        raw[o] = pixels[i];
        raw[o + 1] = pixels[i + 1];
        raw[o + 2] = pixels[i + 2];
      }
    } else {
      for (let x = 0; x < width; x++) {
        const i = rowIn + x * 4;
        const o = rowOut + 1 + x * 4;
        const a = pixels[i + 3];
        if (a === 0) {
          raw[o] = 0;
          raw[o + 1] = 0;
          raw[o + 2] = 0;
          raw[o + 3] = 0;
        } else if (a < 255) {
          raw[o] = Math.min(255, Math.round((pixels[i] * 255) / a));
          raw[o + 1] = Math.min(255, Math.round((pixels[i + 1] * 255) / a));
          raw[o + 2] = Math.min(255, Math.round((pixels[i + 2] * 255) / a));
          raw[o + 3] = a;
        } else {
          raw[o] = pixels[i];
          raw[o + 1] = pixels[i + 1];
          raw[o + 2] = pixels[i + 2];
          raw[o + 3] = 255;
        }
      }
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = opaque ? 2 : 6;
  return Buffer.concat([
    PNG_SIG,
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw, { level })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

/** The picture as a PNG with its transparency. */
export const png = (svg, width) => Buffer.from(draw(svg, width).asPng());

/**
 * An opaque PNG (RGB, no alpha channel): Apple refuses an app icon that has one. `grey` writes each pixel's lightness
 * alone: the tinted appearance is a picture in greys that the system colours.
 */
export function opaquePng(svg, width, grey = false) {
  const img = draw(svg, width);
  const { width: w, height: h, pixels } = img;
  const raw = Buffer.allocUnsafe((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) {
    const rowOut = y * (w * 3 + 1);
    const rowIn = y * w * 4;
    raw[rowOut] = 0;
    for (let x = 0; x < w; x++) {
      const i = rowIn + x * 4;
      const o = rowOut + 1 + x * 3;
      const r = pixels[i];
      const g = pixels[i + 1];
      const b = pixels[i + 2];
      if (grey) {
        const l = Math.round(0.2126 * r + 0.7152 * g + 0.0722 * b);
        raw[o] = l;
        raw[o + 1] = l;
        raw[o + 2] = l;
      } else {
        raw[o] = r;
        raw[o + 1] = g;
        raw[o + 2] = b;
      }
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([
    PNG_SIG,
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw, { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

/** The square picture with the corners an icon of Android before 8 has (transparent around them). */
export function rounded(svg, share = 0.18) {
  const side = Number(/width="([\d.]+)"/.exec(svg)?.[1] ?? 1024);
  return svg
    .replace(
      /^(<svg[^>]*>)/,
      `$1<defs><clipPath id="rr"><rect width="${side}" height="${side}" rx="${side * share}"/></clipPath></defs><g clip-path="url(#rr)">`,
    )
    .replace(/<\/svg>$/, "</g></svg>");
}

/** An .ico with these PNGs in it (browsers pick one by size). */
export function ico(images) {
  const head = Buffer.alloc(6 + 16 * images.length);
  head.writeUInt16LE(0, 0);
  head.writeUInt16LE(1, 2);
  head.writeUInt16LE(images.length, 4);
  let at = head.length;
  images.forEach(({ size, png: bytes }, i) => {
    const e = 6 + 16 * i;
    head[e] = size >= 256 ? 0 : size;
    head[e + 1] = size >= 256 ? 0 : size;
    head.writeUInt16LE(1, e + 4);
    head.writeUInt16LE(32, e + 6);
    head.writeUInt32LE(bytes.length, e + 8);
    head.writeUInt32LE(at, e + 12);
    at += bytes.length;
  });
  return Buffer.concat([head, ...images.map((i) => i.png)]);
}
