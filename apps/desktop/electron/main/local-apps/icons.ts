import { createHash } from "node:crypto";
import { deflateSync } from "node:zlib";

/**
 * Pure Node/zlib PNG icon generator for installed OS Mini-App launchers (zero native dependencies).
 * Adapted from OpenMausBot (`electron/app-install/icons.mjs`, Apache-2.0).
 */

const PALETTE: ReadonlyArray<readonly [number, number, number]> = [
  [37, 99, 235],
  [124, 58, 237],
  [13, 148, 136],
  [217, 119, 6],
  [225, 29, 72],
  [79, 70, 229],
  [22, 163, 74],
  [2, 132, 199],
];

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = (CRC_TABLE[(c ^ (buf[i] ?? 0)) & 0xff] ?? 0) ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Uint8Array): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, "ascii");
  const body = Buffer.concat([typeBuf, data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crc]);
}

function encodeRgbaPng(width: number, height: number, rgba: Uint8Array): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4 + 1;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    raw[y * stride] = 0;
    const srcStart = y * width * 4;
    raw.set(rgba.subarray(srcStart, srcStart + width * 4), y * stride + 1);
  }

  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

const iconPngCache = new Map<string, Buffer>();
const MAX_ICON_CACHE = 64;

/** Deterministic rounded squircle PNG icon for a Mini-App. */
export function generateAppIconPng(appId: string, size = 128): Buffer {
  const digest = createHash("sha256").update(appId).digest();
  const colorIndex = (digest[0] ?? 0) % PALETTE.length;
  const cacheKey = `${colorIndex}:${size}`;
  const cached = iconPngCache.get(cacheKey);
  if (cached) return cached;

  const [r, g, b] = PALETTE[colorIndex] ?? [37, 99, 235];
  const rgba = new Uint8Array(size * size * 4);
  const radius = size * 0.22;
  const half = size / 2;
  const inner = half - radius;

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dx = Math.max(0, Math.abs(x + 0.5 - half) - inner);
      const dy = Math.max(0, Math.abs(y + 0.5 - half) - inner);
      const dist = Math.hypot(dx, dy) - radius;
      const alpha = dist <= -0.5 ? 255 : dist >= 0.5 ? 0 : Math.round((0.5 - dist) * 255);
      if (alpha === 0) continue;

      const idx = (y * size + x) * 4;
      const shade = 1 - (y / size) * 0.16;
      const inGlyph = Math.abs(x + 0.5 - half) < size * 0.2 && Math.abs(y + 0.5 - half) < size * 0.2;
      if (inGlyph) {
        rgba[idx] = 250;
        rgba[idx + 1] = 250;
        rgba[idx + 2] = 249;
      } else {
        rgba[idx] = Math.min(255, Math.round(r * shade));
        rgba[idx + 1] = Math.min(255, Math.round(g * shade));
        rgba[idx + 2] = Math.min(255, Math.round(b * shade));
      }
      rgba[idx + 3] = alpha;
    }
  }
  const png = encodeRgbaPng(size, size, rgba);
  if (iconPngCache.size >= MAX_ICON_CACHE) iconPngCache.clear();
  iconPngCache.set(cacheKey, png);
  return png;
}
