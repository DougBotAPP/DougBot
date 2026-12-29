/**
 * Just enough TrueType for PDFs: metrics, the character map and a glyph
 * subset (only the glyphs a document uses keep their outlines; the tables a
 * PDF reader doesn't need are dropped). Pure TypeScript.
 */
export interface TrueTypeFont {
  name: string;
  unitsPerEm: number;
  ascent: number;
  descent: number;
  capHeight: number;
  bbox: [number, number, number, number];
  /** Glyph id of a character (0 = missing). */
  glyphOf(codePoint: number): number;
  /** Advance width of a glyph, in font units. */
  advance(gid: number): number;
  /** A font file with only these glyphs' outlines (plus .notdef and composite parts). */
  subset(gids: Iterable<number>): Uint8Array;
}

interface Table {
  offset: number;
  length: number;
}

export function parseTrueType(bytes: Uint8Array, name: string): TrueTypeFont {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u16 = (at: number) => view.getUint16(at);
  const i16 = (at: number) => view.getInt16(at);
  const u32 = (at: number) => view.getUint32(at);
  const tables = new Map<string, Table>();
  const count = u16(4);
  for (let i = 0; i < count; i++) {
    const rec = 12 + i * 16;
    const tag = String.fromCharCode(bytes[rec] ?? 0, bytes[rec + 1] ?? 0, bytes[rec + 2] ?? 0, bytes[rec + 3] ?? 0);
    tables.set(tag, { offset: u32(rec + 8), length: u32(rec + 12) });
  }
  const table = (tag: string) => {
    const t = tables.get(tag);
    if (!t) throw new Error(`font ${name}: no ${tag} table`);
    return t;
  };
  const head = table("head");
  const unitsPerEm = u16(head.offset + 18);
  const bbox: [number, number, number, number] = [
    i16(head.offset + 36),
    i16(head.offset + 38),
    i16(head.offset + 40),
    i16(head.offset + 42),
  ];
  const longLoca = i16(head.offset + 50) === 1;
  const hhea = table("hhea");
  const ascent = i16(hhea.offset + 4);
  const descent = i16(hhea.offset + 6);
  const numberOfHMetrics = u16(hhea.offset + 34);
  const numGlyphs = u16(table("maxp").offset + 4);
  const os2 = tables.get("OS/2");
  const capHeight = os2 && os2.length >= 90 ? i16(os2.offset + 88) : Math.round(ascent * 0.7);
  const hmtx = table("hmtx");
  const advance = (gid: number) => u16(hmtx.offset + Math.min(gid, numberOfHMetrics - 1) * 4);

  // cmap: format 12 (full Unicode) when present, else format 4 (BMP).
  // A subset we wrote has no cmap (PDFs map by glyph id): every character is then glyph 0.
  const cmap = tables.get("cmap") ?? { offset: 0, length: 0 };
  let format4 = -1;
  let format12 = -1;
  for (let i = 0; cmap.length > 0 && i < u16(cmap.offset + 2); i++) {
    const rec = cmap.offset + 4 + i * 8;
    const platform = u16(rec);
    const encoding = u16(rec + 2);
    const at = cmap.offset + u32(rec + 4);
    const format = u16(at);
    if (platform === 3 && encoding === 10 && format === 12) format12 = at;
    if (platform === 0 && format === 12 && format12 < 0) format12 = at;
    if (((platform === 3 && encoding === 1) || platform === 0) && format === 4 && format4 < 0) format4 = at;
  }
  const format12Groups = format12 >= 0 ? u32(format12 + 12) : 0;
  const format4SegX2 = format4 >= 0 ? u16(format4 + 6) : 0;
  const format4SegCount = format4SegX2 >>> 1;
  const format4Ends = format4 + 14;
  const format4Starts = format4Ends + format4SegX2 + 2;
  const format4Deltas = format4Starts + format4SegX2;
  const format4Ranges = format4Deltas + format4SegX2;
  const cache = new Map<number, number>();
  const glyphOf = (cp: number): number => {
    const hit = cache.get(cp);
    if (hit !== undefined) return hit;
    let gid = 0;
    if (format12 >= 0) {
      let lo = 0;
      let hi = format12Groups - 1;
      while (lo <= hi) {
        const mid = (lo + hi) >>> 1;
        const at = format12 + 16 + mid * 12;
        const start = u32(at);
        if (cp < start) {
          hi = mid - 1;
        } else {
          const end = u32(at + 4);
          if (cp > end) lo = mid + 1;
          else {
            gid = u32(at + 8) + (cp - start);
            break;
          }
        }
      }
    } else if (format4 >= 0 && cp <= 0xffff) {
      let lo = 0;
      let hi = format4SegCount;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (u16(format4Ends + mid * 2) < cp) lo = mid + 1;
        else hi = mid;
      }
      if (lo < format4SegCount) {
        const s = lo * 2;
        const start = u16(format4Starts + s);
        if (cp >= start) {
          const range = u16(format4Ranges + s);
          const delta = u16(format4Deltas + s);
          if (range === 0) gid = (cp + delta) & 0xffff;
          else {
            const g = u16(format4Ranges + s + range + (cp - start) * 2);
            gid = g === 0 ? 0 : (g + delta) & 0xffff;
          }
        }
      }
    }
    cache.set(cp, gid);
    return gid;
  };

  const loca = table("loca");
  const glyf = table("glyf");
  const glyphRange = (gid: number): [number, number] =>
    longLoca
      ? [u32(loca.offset + gid * 4), u32(loca.offset + gid * 4 + 4)]
      : [u16(loca.offset + gid * 2) * 2, u16(loca.offset + gid * 2 + 2) * 2];

  function subset(used: Iterable<number>): Uint8Array {
    const keep = new Set<number>([0]);
    const queue = [...used].filter((g) => g > 0 && g < numGlyphs);
    while (queue.length > 0) {
      const gid = queue.pop() as number;
      if (keep.has(gid)) continue;
      keep.add(gid);
      const [start, end] = glyphRange(gid);
      if (end <= start) continue;
      const at = glyf.offset + start;
      if (i16(at) >= 0) continue; // simple glyph
      // Composite: walk its components.
      let p = at + 10;
      for (;;) {
        const flags = u16(p);
        queue.push(u16(p + 2));
        p += 4 + (flags & 0x0001 ? 4 : 2);
        if (flags & 0x0008) p += 2;
        else if (flags & 0x0040) p += 4;
        else if (flags & 0x0080) p += 8;
        if (!(flags & 0x0020)) break;
      }
    }
    // New glyf (outlines only for kept glyphs, 4-byte aligned) and a long loca in two zero-copy passes.
    const offsets = new Uint32Array(numGlyphs + 1);
    let size = 0;
    for (let gid = 0; gid < numGlyphs; gid++) {
      offsets[gid] = size;
      if (!keep.has(gid)) continue;
      const start = longLoca ? u32(loca.offset + gid * 4) : u16(loca.offset + gid * 2) * 2;
      const end = longLoca ? u32(loca.offset + gid * 4 + 4) : u16(loca.offset + gid * 2 + 2) * 2;
      if (end <= start) continue;
      size += (end - start + 3) & ~3;
    }
    offsets[numGlyphs] = size;
    const newGlyf = new Uint8Array(size);
    for (let gid = 0; gid < numGlyphs; gid++) {
      const dest = offsets[gid]!;
      if (dest === offsets[gid + 1]!) continue;
      const start = longLoca ? u32(loca.offset + gid * 4) : u16(loca.offset + gid * 2) * 2;
      const end = longLoca ? u32(loca.offset + gid * 4 + 4) : u16(loca.offset + gid * 2 + 2) * 2;
      newGlyf.set(bytes.subarray(glyf.offset + start, glyf.offset + end), dest);
    }
    const newLoca = new Uint8Array((numGlyphs + 1) * 4);
    const lv = new DataView(newLoca.buffer);
    for (let i = 0; i <= numGlyphs; i++) lv.setUint32(i * 4, offsets[i] ?? 0);
    const newHead = bytes.slice(head.offset, head.offset + head.length);
    new DataView(newHead.buffer).setInt16(50, 1); // long loca
    new DataView(newHead.buffer).setUint32(8, 0); // checksum adjustment: not checked by PDF readers
    const raw = (tag: string) => {
      const t = tables.get(tag);
      return t ? bytes.subarray(t.offset, t.offset + t.length) : null;
    };
    const out: [string, Uint8Array][] = [];
    for (const tag of [
      "OS/2",
      "cvt ",
      "fpgm",
      "glyf",
      "head",
      "hhea",
      "hmtx",
      "loca",
      "maxp",
      "name",
      "post",
      "prep",
    ]) {
      const data = tag === "glyf" ? newGlyf : tag === "loca" ? newLoca : tag === "head" ? newHead : raw(tag);
      if (data) out.push([tag, data]);
    }
    return assemble(out);
  }

  return { name, unitsPerEm, ascent, descent, capHeight, bbox, glyphOf, advance, subset };
}

function checksum(data: Uint8Array) {
  let sum = 0;
  const len = data.length;
  const full = len & ~3;
  const v = new DataView(data.buffer, data.byteOffset, full);
  for (let i = 0; i < full; i += 4) sum = (sum + v.getUint32(i)) >>> 0;
  if (full < len) {
    const b0 = data[full] ?? 0;
    const b1 = full + 1 < len ? (data[full + 1] ?? 0) : 0;
    const b2 = full + 2 < len ? (data[full + 2] ?? 0) : 0;
    sum = (sum + (((b0 << 24) | (b1 << 16) | (b2 << 8)) >>> 0)) >>> 0;
  }
  return sum;
}

/** A TrueType file from tables (sorted by tag, 4-byte aligned). */
function assemble(tables: [string, Uint8Array][]): Uint8Array {
  tables.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const n = tables.length;
  let pow = 1;
  let log = 0;
  while (pow * 2 <= n) {
    pow *= 2;
    log++;
  }
  const headerSize = 12 + n * 16;
  let size = headerSize;
  for (const [, data] of tables) size += (data.length + 3) & ~3;
  const out = new Uint8Array(size);
  const v = new DataView(out.buffer);
  v.setUint32(0, 0x00010000);
  v.setUint16(4, n);
  v.setUint16(6, pow * 16);
  v.setUint16(8, log);
  v.setUint16(10, n * 16 - pow * 16);
  let offset = headerSize;
  tables.forEach(([tag, data], i) => {
    const rec = 12 + i * 16;
    for (let k = 0; k < 4; k++) out[rec + k] = tag.charCodeAt(k);
    v.setUint32(rec + 4, checksum(data));
    v.setUint32(rec + 8, offset);
    v.setUint32(rec + 12, data.length);
    out.set(data, offset);
    offset += (data.length + 3) & ~3;
  });
  return out;
}
