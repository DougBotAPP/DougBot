import { crc32, deflateSync } from "node:zlib";

/**
 * Pictures for tests of live files (ADR 0196 §8): a small valid PNG in the aspect asked, the same for the same prompt
 * and index, a landscape whose colors come from the prompt. Kept from the original project's image fake; image
 * generation itself is Zim Mídia's here (ADR doug-0011), not a provider's.
 */
export type FakeAspect = "1:1" | "3:2" | "2:3" | "4:3" | "3:4" | "16:9" | "9:16";

const aspectRatio = (aspect: FakeAspect) => {
  const [w, h] = aspect.split(":").map(Number);
  return (w ?? 1) / (h ?? 1);
};

/** One PNG chunk: its length, type, data and CRC. */
function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}
function hashOf(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}
function hsl(h: number, s: number, l: number): [number, number, number] {
  const k = (n: number) => (n + h / 30) % 12;
  const a = s * Math.min(l, 1 - l);
  const f = (n: number) => l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
  return [Math.round(f(0) * 255), Math.round(f(8) * 255), Math.round(f(4) * 255)];
}

export function fakeImagePng(prompt: string, aspect: FakeAspect = "1:1", index = 0): Uint8Array {
  const ratio = aspectRatio(aspect);
  const long = 96;
  const w = ratio >= 1 ? long : Math.max(1, Math.round(long * ratio));
  const h = ratio >= 1 ? Math.max(1, Math.round(long / ratio)) : long;
  const seed = hashOf(`${prompt}#${index}`);
  const hue = seed % 360;
  const hue2 = (hue + 30 + ((seed >>> 9) % 90)) % 360;
  const [topR, topG, topB] = hsl(hue, 0.65, 0.82);
  const [botR, botG, botB] = hsl(hue2, 0.55, 0.6);
  const [sunRCol, sunGCol, sunBCol] = hsl((hue + 180) % 360, 0.85, 0.72);
  const [farR, farG, farB] = hsl(hue2, 0.35, 0.45);
  const [nearR, nearG, nearB] = hsl((hue2 + 20) % 360, 0.45, 0.3);
  const sunX = w * (0.25 + ((seed >>> 3) % 50) / 100);
  const sunY = h * (0.22 + ((seed >>> 5) % 20) / 100);
  const sunR = Math.min(w, h) * 0.14;
  const sunLimit = sunR + 1;
  const sunBoxSq = (sunLimit + 1e-6) * (sunLimit + 1e-6);
  const phase = ((seed >>> 13) % 628) / 100;
  const farLines = new Float64Array(w);
  const nearLines = new Float64Array(w);
  for (let x = 0; x < w; x++) {
    const xw = x / w;
    farLines[x] = h * (0.62 + 0.07 * Math.sin(xw * Math.PI * 2 + phase));
    nearLines[x] = h * (0.78 + 0.06 * Math.sin(xw * Math.PI * 3 + phase * 1.7));
  }
  const hDenom = Math.max(1, h - 1);
  const raw = new Uint8Array(h * (1 + w * 3));
  for (let y = 0; y < h; y++) {
    let p = y * (1 + w * 3);
    raw[p++] = 0;
    const ty = y / hDenom;
    const skyR = Math.round(topR + (botR - topR) * ty);
    const skyG = Math.round(topG + (botG - topG) * ty);
    const skyB = Math.round(topB + (botB - topB) * ty);
    const dy = y - sunY;
    const dy2 = dy * dy;
    const nearSunRow = dy2 <= sunBoxSq;
    for (let x = 0; x < w; x++) {
      const nearLine = nearLines[x] as number;
      if (y >= nearLine) {
        const t = (y - nearLine) / Math.max(1, h - nearLine) / 3;
        raw[p++] = Math.round(nearR + (botR - nearR) * t);
        raw[p++] = Math.round(nearG + (botG - nearG) * t);
        raw[p++] = Math.round(nearB + (botB - nearB) * t);
        continue;
      }
      if (y >= (farLines[x] as number)) {
        raw[p++] = farR;
        raw[p++] = farG;
        raw[p++] = farB;
        continue;
      }
      if (nearSunRow) {
        const dx = x - sunX;
        if (dx * dx + dy2 <= sunBoxSq) {
          const d = Math.hypot(dx, dy);
          if (d < sunLimit) {
            const t = Math.max(0, Math.min(1, sunLimit - d));
            raw[p++] = Math.round(skyR + (sunRCol - skyR) * t);
            raw[p++] = Math.round(skyG + (sunGCol - skyG) * t);
            raw[p++] = Math.round(skyB + (sunBCol - skyB) * t);
            continue;
          }
        }
      }
      raw[p++] = skyR;
      raw[p++] = skyG;
      raw[p++] = skyB;
    }
  }
  const header = new Uint8Array(13);
  const view = new DataView(header.buffer);
  view.setUint32(0, w);
  view.setUint32(4, h);
  header.set([8, 2, 0, 0, 0], 8);
  const parts = [
    new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", header),
    pngChunk("IDAT", new Uint8Array(deflateSync(raw))),
    pngChunk("IEND", new Uint8Array(0)),
  ];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}
