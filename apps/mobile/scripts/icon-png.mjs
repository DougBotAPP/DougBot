// SVG to the icon files' PNG and ICO (ADR 0179; DougBot's icons, docs/adr/doug-0010-doug-app-icons.md), with resvg.
// Plain ESM so the phone's build plugin runs it under Node (scripts/made-icons.mjs) and Bun runs it from the
// committed files' scripts (scripts/app-icons.ts, scripts/brand-assets.ts).
//
// Uses pure-Node per-row adaptive PNG filtering (RFC 2083: None, Sub, Up, Average, Paeth) with level-9 zlib deflate
// for 100% bit-exact lossless compression with zero extra dependencies.
import { deflateSync, inflateSync } from "node:zlib";
import { Resvg } from "@resvg/resvg-js";

const PNG_SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const KEPT_ANCILLARY = new Set(["sRGB", "gAMA", "cHRM", "pHYs", "iCCP", "PLTE", "tRNS"]);

const CRC = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  CRC[n] = c >>> 0;
}

function crc32(b) {
  let c = 0xffffffff;
  for (let i = 0; i < b.length; i++) c = CRC[(c ^ b[i]) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const out = Buffer.allocUnsafe(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 4, "ascii");
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p >= a ? p - a : a - p;
  const pb = p >= b ? p - b : b - p;
  const pc = p >= c ? p - c : c - p;
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

function bppOf(colorType) {
  if (colorType === 6) return 4;
  if (colorType === 2) return 3;
  if (colorType === 4) return 2;
  if (colorType === 0) return 1;
  return 0;
}

/**
 * Decodes an 8-bit non-interlaced PNG (color types 0, 2, 4, 6) into raw straight pixel bytes.
 * Returns `null` for unsupported formats (e.g. indexed/interlaced/non-8-bit).
 */
export function decodePng(bytes) {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  if (buf.length < 33 || !buf.subarray(0, 8).equals(PNG_SIG)) return null;
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  const bitDepth = buf[24];
  const colorType = buf[25];
  const compression = buf[26];
  const filterMethod = buf[27];
  const interlace = buf[28];
  const bpp = bppOf(colorType);
  if (bitDepth !== 8 || bpp === 0 || compression !== 0 || filterMethod !== 0 || interlace !== 0) return null;

  const idats = [];
  const ancillary = [];
  let off = 8;
  while (off + 12 <= buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString("ascii", off + 4, off + 8);
    const dataEnd = off + 8 + len;
    if (dataEnd + 4 > buf.length) return null;
    if (type === "IDAT") {
      idats.push(buf.subarray(off + 8, dataEnd));
    } else if (KEPT_ANCILLARY.has(type)) {
      ancillary.push({ type, data: Buffer.from(buf.subarray(off + 8, dataEnd)) });
    } else if (type === "IEND") {
      break;
    }
    off = dataEnd + 4;
  }

  const raw = inflateSync(Buffer.concat(idats));
  const stride = width * bpp;
  if (raw.length !== (stride + 1) * height) return null;

  const pixels = Buffer.allocUnsafe(stride * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const dst = y * stride;
    if (filter === 0) {
      raw.copy(pixels, dst, src, src + stride);
    } else if (filter === 1) {
      for (let x = 0; x < stride; x++) {
        const a = x >= bpp ? pixels[dst + x - bpp] : 0;
        pixels[dst + x] = (raw[src + x] + a) & 0xff;
      }
    } else if (filter === 2) {
      if (y === 0) {
        raw.copy(pixels, dst, src, src + stride);
      } else {
        for (let x = 0; x < stride; x++) {
          pixels[dst + x] = (raw[src + x] + pixels[dst - stride + x]) & 0xff;
        }
      }
    } else if (filter === 3) {
      for (let x = 0; x < stride; x++) {
        const a = x >= bpp ? pixels[dst + x - bpp] : 0;
        const b = y > 0 ? pixels[dst - stride + x] : 0;
        pixels[dst + x] = (raw[src + x] + ((a + b) >> 1)) & 0xff;
      }
    } else if (filter === 4) {
      for (let x = 0; x < stride; x++) {
        const a = x >= bpp ? pixels[dst + x - bpp] : 0;
        const b = y > 0 ? pixels[dst - stride + x] : 0;
        const c = y > 0 && x >= bpp ? pixels[dst - stride + x - bpp] : 0;
        pixels[dst + x] = (raw[src + x] + paeth(a, b, c)) & 0xff;
      }
    } else {
      return null;
    }
  }

  return { width, height, bitDepth, colorType, bpp, pixels, ancillary };
}

/**
 * Encodes 8-bit raw pixel bytes into a bit-exact lossless PNG using per-row adaptive filtering
 * (minimum sum of absolute signed deltas across None/Sub/Up/Average/Paeth) and zlib level-9 deflate.
 */
export function encodePng(width, height, pixels, colorType = 6, ancillary = []) {
  const bpp = bppOf(colorType);
  if (bpp === 0) throw new Error(`encodePng: unsupported colorType ${colorType}`);
  const stride = width * bpp;
  const filtered = Buffer.allocUnsafe((stride + 1) * height);

  // Reusable per-filter row buffers avoid 5*height allocations per image.
  const cand0 = new Uint8Array(stride);
  const cand1 = new Uint8Array(stride);
  const cand2 = new Uint8Array(stride);
  const cand3 = new Uint8Array(stride);
  const cand4 = new Uint8Array(stride);
  const cands = [cand0, cand1, cand2, cand3, cand4];

  for (let y = 0; y < height; y++) {
    const rowOff = y * stride;
    const prevOff = rowOff - stride;
    let s0 = 0;
    let s1 = 0;
    let s2 = 0;
    let s3 = 0;
    let s4 = 0;

    for (let x = 0; x < stride; x++) {
      const v = pixels[rowOff + x];
      const a = x >= bpp ? pixels[rowOff + x - bpp] : 0;
      const b = y > 0 ? pixels[prevOff + x] : 0;
      const c = y > 0 && x >= bpp ? pixels[prevOff + x - bpp] : 0;

      const f0 = v;
      const f1 = (v - a) & 0xff;
      const f2 = (v - b) & 0xff;
      const f3 = (v - ((a + b) >> 1)) & 0xff;
      const f4 = (v - paeth(a, b, c)) & 0xff;

      cand0[x] = f0;
      cand1[x] = f1;
      cand2[x] = f2;
      cand3[x] = f3;
      cand4[x] = f4;

      s0 += f0 < 128 ? f0 : 256 - f0;
      s1 += f1 < 128 ? f1 : 256 - f1;
      s2 += f2 < 128 ? f2 : 256 - f2;
      s3 += f3 < 128 ? f3 : 256 - f3;
      s4 += f4 < 128 ? f4 : 256 - f4;
    }

    let bestF = 0;
    let bestS = s0;
    if (s1 < bestS) {
      bestS = s1;
      bestF = 1;
    }
    if (s2 < bestS) {
      bestS = s2;
      bestF = 2;
    }
    if (s3 < bestS) {
      bestS = s3;
      bestF = 3;
    }
    if (s4 < bestS) {
      bestF = 4;
    }

    const outOff = y * (stride + 1);
    filtered[outOff] = bestF;
    filtered.set(cands[bestF], outOff + 1);
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = colorType;

  const parts = [PNG_SIG, chunk("IHDR", ihdr)];
  for (const extra of ancillary) parts.push(chunk(extra.type, extra.data));
  parts.push(chunk("IDAT", deflateSync(filtered, { level: 9 })), chunk("IEND", Buffer.alloc(0)));
  return Buffer.concat(parts);
}

/**
 * Losslessly re-encodes an existing PNG with adaptive per-row filtering + level-9 deflate, preserving color-profile
 * ancillary chunks and returning the original bytes unchanged if the re-encoded form is not smaller.
 */
export function reencodePng(bytes) {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  const decoded = decodePng(buf);
  if (!decoded) return buf;
  const encoded = encodePng(decoded.width, decoded.height, decoded.pixels, decoded.colorType, decoded.ancillary);
  return encoded.length < buf.length ? encoded : buf;
}

const draw = (svg, width) =>
  new Resvg(svg, { fitTo: { mode: "width", value: width }, font: { loadSystemFonts: false } }).render();

/** The picture as a PNG with its transparency (bit-exact adaptive-filtered lossless re-encode of resvg's output). */
export const png = (svg, width) => reencodePng(Buffer.from(draw(svg, width).asPng()));

/**
 * An opaque PNG (RGB, no alpha channel): Apple refuses an app icon that has one. `grey` writes each pixel's lightness
 * alone: the tinted appearance is a picture in greys that the system colours.
 */
export function opaquePng(svg, width, grey = false) {
  const img = draw(svg, width);
  const { width: w, height: h, pixels } = img;
  const rgb = Buffer.allocUnsafe(w * h * 3);
  for (let i = 0, o = 0; i < pixels.length; i += 4, o += 3) {
    const r = pixels[i];
    const g = pixels[i + 1];
    const b = pixels[i + 2];
    if (grey) {
      const l = Math.round(0.2126 * r + 0.7152 * g + 0.0722 * b);
      rgb[o] = l;
      rgb[o + 1] = l;
      rgb[o + 2] = l;
    } else {
      rgb[o] = r;
      rgb[o + 1] = g;
      rgb[o + 2] = b;
    }
  }
  return encodePng(w, h, rgb, 2);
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
