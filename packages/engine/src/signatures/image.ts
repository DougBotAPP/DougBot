import { deflateSync, inflateSync } from "node:zlib";
import { ValidationError } from "../errors";

/**
 * An uploaded picture turned into a clean written signature (docs/adr/doug-0171-draw-to-sign.md addendum 2026-12-17):
 * the server reads any picture Bun decodes, estimates the paper's brightness around each pixel, keeps only what is
 * darker than it (the pen's ink), cuts the blank margins and returns dark ink on transparent as a PNG, the same kind
 * the white box sends. A transparent PNG keeps its alpha instead. Nothing is kept here; the caller either shows the
 * preview or stores the result as the person's saved signature.
 */

export const SIGNATURE_IMAGE_LIMITS = {
  /** The picture as uploaded, before it becomes a signature. */
  bytes: 5_000_000,
  /** The longest side the processed signature keeps (sharp on paper, small enough for 2 MB). */
  side: 1200,
  /** The most input pixels Bun decodes (a small file can't claim a giant canvas). */
  pixels: 50_000_000,
} as const;

const INK = [0x16, 0x18, 0x1d] as const;

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

const badImage = (message = "The image can't be read as a signature") =>
  new ValidationError(message, "signature.bad_image");

// ── PNG in and out ───────────────────────────────────────────────────────────

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = (CRC_TABLE[(c ^ (bytes[i] as number)) & 0xff] as number) ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, body: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + body.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, body.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(body, 8);
  view.setUint32(8 + body.length, crc32(out.subarray(4, 8 + body.length)));
  return out;
}

/** The 8-bit RGBA PNG (color type 6) with its rows unfiltered, as the signature is stored and shown. */
export function encodePngRgba(width: number, height: number, rgba: Uint8Array): Uint8Array {
  const stride = width * 4;
  const rows = new Uint8Array(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    const at = y * (stride + 1);
    rows[at] = 0;
    rows.set(rgba.subarray(y * stride, (y + 1) * stride), at + 1);
  }
  const ihdr = new Uint8Array(13);
  const head = new DataView(ihdr.buffer);
  head.setUint32(0, width);
  head.setUint32(4, height);
  ihdr.set([8, 6, 0, 0, 0], 8);
  const parts = [
    new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", new Uint8Array(deflateSync(rows, { level: 9 }))),
    chunk("IEND", new Uint8Array()),
  ];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

/** A PNG's pixels as 8-bit RGBA (color types 0, 2, 3, 4 and 6, non-interlaced), for reading what Bun wrote. */
export function decodePngRgba(bytes: Uint8Array): { width: number; height: number; data: Uint8Array } {
  if (bytes.length < 33 || bytes[0] !== 0x89 || bytes[1] !== 0x50 || bytes[2] !== 0x4e || bytes[3] !== 0x47) {
    throw new Error("not a PNG");
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let width = 0;
  let height = 0;
  let depth = 8;
  let type = 0;
  let interlace = 0;
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idat: Uint8Array[] = [];
  let at = 8;
  while (at + 8 <= bytes.length) {
    const len = view.getUint32(at);
    const kind = String.fromCharCode(bytes[at + 4] ?? 0, bytes[at + 5] ?? 0, bytes[at + 6] ?? 0, bytes[at + 7] ?? 0);
    const body = bytes.subarray(at + 8, at + 8 + len);
    if (kind === "IHDR") {
      width = view.getUint32(at + 8);
      height = view.getUint32(at + 12);
      depth = bytes[at + 16] ?? 8;
      type = bytes[at + 17] ?? 0;
      interlace = bytes[at + 20] ?? 0;
    } else if (kind === "PLTE") palette = body;
    else if (kind === "tRNS") trns = body;
    else if (kind === "IDAT") idat.push(body);
    else if (kind === "IEND") break;
    at += 12 + len;
  }
  if (!width || !height || interlace !== 0) throw new Error("unsupported PNG");
  const channels = type === 0 ? 1 : type === 2 ? 3 : type === 3 ? 1 : type === 4 ? 2 : type === 6 ? 4 : 0;
  if (!channels || ![8, 16].includes(depth) || (type === 3 && depth !== 8)) throw new Error("unsupported PNG");
  const bytesPerSample = depth / 8;
  const bpp = channels * bytesPerSample;
  const rowBytes = width * bpp;
  const joined = new Uint8Array(idat.reduce((n, c) => n + c.length, 0));
  let offset = 0;
  for (const c of idat) {
    joined.set(c, offset);
    offset += c.length;
  }
  let raw: Uint8Array;
  try {
    raw = new Uint8Array(inflateSync(joined, { maxOutputLength: height * (rowBytes + 1) + 1024 }));
  } catch {
    throw new Error("bad PNG");
  }
  if (raw.length < height * (rowBytes + 1)) throw new Error("bad PNG");
  const pixels = new Uint8Array(height * rowBytes);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (rowBytes + 1)] ?? 0;
    const src = y * (rowBytes + 1) + 1;
    const row = y * rowBytes;
    const prev = row - rowBytes;
    for (let x = 0; x < rowBytes; x++) {
      const v = raw[src + x] ?? 0;
      const a = x >= bpp ? (pixels[row + x - bpp] as number) : 0;
      const b = y > 0 ? (pixels[prev + x] as number) : 0;
      const c = y > 0 && x >= bpp ? (pixels[prev + x - bpp] as number) : 0;
      let decoded: number;
      if (filter === 1) decoded = v + a;
      else if (filter === 2) decoded = v + b;
      else if (filter === 3) decoded = v + ((a + b) >> 1);
      else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        decoded = v + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c);
      } else decoded = v;
      pixels[row + x] = decoded & 0xff;
    }
  }
  const data = new Uint8Array(width * height * 4);
  const sample = (row: number, index: number): number => pixels[row + index * bytesPerSample] as number;
  for (let y = 0; y < height; y++) {
    const row = y * rowBytes;
    for (let x = 0; x < width; x++) {
      const out = (y * width + x) * 4;
      const at8 = row + x * bpp;
      if (type === 3) {
        const idx = pixels[at8] as number;
        data[out] = palette?.[idx * 3] ?? 0;
        data[out + 1] = palette?.[idx * 3 + 1] ?? 0;
        data[out + 2] = palette?.[idx * 3 + 2] ?? 0;
        data[out + 3] = trns && idx < trns.length ? (trns[idx] as number) : 255;
        continue;
      }
      if (type === 0 || type === 4) {
        const g = sample(row, x * channels);
        data[out] = g;
        data[out + 1] = g;
        data[out + 2] = g;
        data[out + 3] = type === 4 ? sample(row, x * channels + 1) : 255;
        continue;
      }
      data[out] = sample(row, x * channels);
      data[out + 1] = sample(row, x * channels + 1);
      data[out + 2] = sample(row, x * channels + 2);
      data[out + 3] = type === 6 ? sample(row, x * channels + 3) : 255;
    }
  }
  return { width, height, data };
}

// ── Ink extraction ───────────────────────────────────────────────────────────

/** The 99.5th and 99.9th percentiles of the darkness values (0..1) in 512 bins. */
function darkPercentiles(dark: Float32Array): { p995: number; p999: number } {
  const BINS = 512;
  const hist = new Uint32Array(BINS);
  for (let i = 0; i < dark.length; i++) {
    const bin = Math.min(BINS - 1, Math.max(0, Math.round((dark[i] as number) * (BINS - 1))));
    hist[bin] = (hist[bin] as number) + 1;
  }
  const pick = (share: number) => {
    const target = dark.length * share;
    let sum = 0;
    for (let b = BINS - 1; b >= 0; b--) {
      sum += hist[b] as number;
      if (sum >= target) return b / (BINS - 1);
    }
    return 0;
  };
  return { p995: pick(0.005), p999: pick(0.001) };
}

/**
 * Alpha (0..1) of the ink on a picture: transparent pictures keep their alpha, opaque ones lose their paper and
 * shadows by comparing each pixel with the paper's brightness around it.
 */
function inkAlpha(data: Uint8Array, width: number, height: number): Float32Array {
  const n = width * height;
  const lum = new Float32Array(n);
  let transparent = 0;
  for (let i = 0; i < n; i++) {
    const p = i * 4;
    const r = data[p] as number;
    const g = data[p + 1] as number;
    const b = data[p + 2] as number;
    const a = data[p + 3] as number;
    lum[i] = 0.299 * r + 0.587 * g + 0.114 * b;
    if (a < 128) transparent++;
  }
  const alpha = new Float32Array(n);
  if (transparent > n * 0.1) {
    for (let i = 0; i < n; i++) {
      const a = (data[i * 4 + 3] as number) / 255;
      if (a <= 0) continue;
      const darkness = clamp((240 - (lum[i] as number)) / 120, 0, 1);
      alpha[i] = a * darkness;
    }
    return alpha;
  }

  // Paper brightness per tile, dilated over its neighbours so a stroke never becomes its own background.
  const tile = clamp(Math.round(Math.min(width, height) / 18), 12, 48);
  const tx = Math.ceil(width / tile);
  const ty = Math.ceil(height / tile);
  const raw = new Float32Array(tx * ty);
  const hist = new Uint32Array(256);
  const allHist = new Uint32Array(256);
  for (let i = 0; i < n; i++) {
    if ((data[i * 4 + 3] as number) < 128) continue;
    const b = Math.min(255, Math.max(0, Math.round(lum[i] as number)));
    allHist[b] = (allHist[b] as number) + 1;
  }
  const percentile = (h: Uint32Array, share: number) => {
    let total = 0;
    for (let b = 0; b < 256; b++) total += h[b] as number;
    let sum = 0;
    for (let b = 0; b < 256; b++) {
      sum += h[b] as number;
      if (sum >= total * share) return b;
    }
    return 0;
  };
  const paper = percentile(allHist, 0.85);
  if (paper < 45) throw badImage("The picture is too dark to read a signature on paper");
  for (let y = 0; y < ty; y++) {
    for (let x = 0; x < tx; x++) {
      hist.fill(0);
      const x0 = x * tile;
      const x1 = Math.min(width, x0 + tile);
      const y0 = y * tile;
      const y1 = Math.min(height, y0 + tile);
      for (let py = y0; py < y1; py++) {
        for (let px = x0; px < x1; px++) {
          if ((data[(py * width + px) * 4 + 3] as number) < 128) continue;
          const b = Math.min(255, Math.max(0, Math.round(lum[py * width + px] as number)));
          hist[b] = (hist[b] as number) + 1;
        }
      }
      raw[y * tx + x] = Math.max(1, percentile(hist, 0.8));
    }
  }
  const dilated = new Float32Array(tx * ty);
  for (let y = 0; y < ty; y++) {
    for (let x = 0; x < tx; x++) {
      let m = 0;
      for (let dy = Math.max(0, y - 2); dy <= Math.min(ty - 1, y + 2); dy++) {
        for (let dx = Math.max(0, x - 2); dx <= Math.min(tx - 1, x + 2); dx++) {
          m = Math.max(m, raw[dy * tx + dx] as number);
        }
      }
      dilated[y * tx + x] = m;
    }
  }
  const tiles = new Float32Array(tx * ty);
  for (let y = 0; y < ty; y++) {
    for (let x = 0; x < tx; x++) {
      let sum = 0;
      let count = 0;
      for (let dy = Math.max(0, y - 1); dy <= Math.min(ty - 1, y + 1); dy++) {
        for (let dx = Math.max(0, x - 1); dx <= Math.min(tx - 1, x + 1); dx++) {
          sum += dilated[dy * tx + dx] as number;
          count++;
        }
      }
      tiles[y * tx + x] = sum / count;
    }
  }
  const dark = new Float32Array(n);
  for (let y = 0; y < height; y++) {
    const fy = clamp((y + 0.5) / tile - 0.5, 0, ty - 1);
    const y0 = Math.floor(fy);
    const y1 = Math.min(ty - 1, y0 + 1);
    const wy = fy - y0;
    for (let x = 0; x < width; x++) {
      if ((data[(y * width + x) * 4 + 3] as number) < 128) continue;
      const fx = clamp((x + 0.5) / tile - 0.5, 0, tx - 1);
      const x0 = Math.floor(fx);
      const x1 = Math.min(tx - 1, x0 + 1);
      const wx = fx - x0;
      const top = (tiles[y0 * tx + x0] as number) * (1 - wx) + (tiles[y0 * tx + x1] as number) * wx;
      const bottom = (tiles[y1 * tx + x0] as number) * (1 - wx) + (tiles[y1 * tx + x1] as number) * wx;
      const bg = top * (1 - wy) + bottom * wy;
      const d = bg > 0 ? (bg - (lum[y * width + x] as number)) / bg : 0;
      dark[y * width + x] = d > 0 ? d : 0;
    }
  }
  const { p995, p999 } = darkPercentiles(dark);
  const ink = Math.max(p995, p999);
  if (ink < 0.16) throw badImage("There isn't a clear signature in the picture");
  const high = clamp(ink * 0.55, 0.16, 0.55);
  const low = high * 0.28;
  const span = high - low;
  for (let i = 0; i < n; i++) {
    const d = dark[i] as number;
    if (d <= low) continue;
    if (d >= high) {
      alpha[i] = 1;
      continue;
    }
    const t = (d - low) / span;
    alpha[i] = t * t * (3 - 2 * t);
  }
  return alpha;
}

/** The processed signature as PNG: dark ink on transparent, cut to its bounds. */
export async function prepareSignatureImage(bytes: Uint8Array): Promise<Uint8Array> {
  if (bytes.byteLength === 0) throw badImage("The image is empty");
  if (bytes.byteLength > SIGNATURE_IMAGE_LIMITS.bytes) {
    throw new ValidationError("The picture can be at most 5 MB", "signature.image_too_big");
  }
  let png: Uint8Array;
  try {
    png = await new Bun.Image(bytes, { maxPixels: SIGNATURE_IMAGE_LIMITS.pixels })
      .resize(SIGNATURE_IMAGE_LIMITS.side, SIGNATURE_IMAGE_LIMITS.side, { fit: "inside", withoutEnlargement: true })
      .png({ compressionLevel: 6 })
      .bytes();
  } catch {
    throw badImage("The picture must be a PNG, JPEG or WebP image");
  }
  let decoded: { width: number; height: number; data: Uint8Array };
  try {
    decoded = decodePngRgba(png);
  } catch {
    throw badImage();
  }
  const { width, height, data } = decoded;
  const alpha = inkAlpha(data, width, height);
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;
  let solid = 0;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const a = alpha[y * width + x] as number;
      if (a < 0.06) continue;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      if (a >= 0.25) solid++;
    }
  }
  if (maxX < minX || maxX - minX + 1 < 20 || maxY - minY + 1 < 6 || solid < 60) {
    throw badImage("There isn't a clear signature in the picture");
  }
  const margin = Math.max(4, Math.round(Math.max(maxX - minX + 1, maxY - minY + 1) * 0.04));
  const x0 = Math.max(0, minX - margin);
  const y0 = Math.max(0, minY - margin);
  const x1 = Math.min(width - 1, maxX + margin);
  const y1 = Math.min(height - 1, maxY + margin);
  const outW = x1 - x0 + 1;
  const outH = y1 - y0 + 1;
  const rgba = new Uint8Array(outW * outH * 4);
  for (let y = 0; y < outH; y++) {
    for (let x = 0; x < outW; x++) {
      const a = alpha[(y + y0) * width + (x + x0)] as number;
      if (a <= 0) continue;
      const a8 = Math.min(255, Math.max(0, Math.round((a < 0.04 ? 0 : a) * 255)));
      if (a8 === 0) continue;
      const at = (y * outW + x) * 4;
      rgba[at] = INK[0];
      rgba[at + 1] = INK[1];
      rgba[at + 2] = INK[2];
      rgba[at + 3] = a8;
    }
  }
  return encodePngRgba(outW, outH, rgba);
}
