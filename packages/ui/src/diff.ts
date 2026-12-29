export type DiffKind = "same" | "add" | "del";
export interface DiffLine {
  kind: DiffKind;
  text: string;
}

/** Pin equal ends for callers that prefer stable edges. Pinning the tail can change ties in diffLines. */
export function diffBounds(a: string[], b: string[]) {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  return { start, endA, endB };
}

/**
 * A shortest line edit script. Keep an equal pair immediately and delete before inserting on ties.
 * These choices matter when a second proposal edits another copy of a repeated line.
 */
export function diffLines(before: string[], after: string[]): DiffLine[] {
  const out: DiffLine[] = [];
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start])
    out.push({ kind: "same", text: before[start++] as string });

  // If every old line that can match still fits in order, all must be kept. Use the first
  // available copy of each. A reorder or a missing duplicate needs the exact search below.
  const possible = new Set(after.slice(start));
  function walk(anchors?: number[]) {
    let j = start;
    for (let i = start; i < before.length; i++) {
      const text = before[i] as string;
      if (anchors ? text !== after[j] && anchors.at(-1) !== i : !possible.has(text)) {
        out.push({ kind: "del", text });
        continue;
      }
      while (j < after.length && after[j] !== text) out.push({ kind: "add", text: after[j++] as string });
      if (j === after.length) {
        out.length = start;
        return false;
      }
      out.push({ kind: "same", text });
      anchors?.pop();
      j++;
    }
    while (j < after.length) out.push({ kind: "add", text: after[j++] as string });
    return true;
  }
  if (walk()) return out;
  const end = after.length - 1;
  const columns = new Map<string, number[] | Uint32Array>();
  for (let col = end; col >= start; col--) {
    const text = after[col] as string;
    const positions = columns.get(text);
    if (Array.isArray(positions)) positions.push(end - col);
    else columns.set(text, [end - col]);
  }

  // Hunt–Szymanski. Process matching columns in descending order so each row contributes
  // at most once to an increasing subsequence. Replace equal tails to prefer later rows
  // on ties. The walk still takes an equal head immediately, consuming that anchor.
  type Match = { row: number; col: number; prev?: Match };
  const tails: Match[] = [];
  let budget = before.length + after.length - 2 * start;
  for (let row = start; row < before.length; row++) {
    const positions = columns.get(before[row] as string);
    if (!positions) continue;
    budget -= positions.length;
    if (budget < 0) break;
    for (const bit of positions) {
      const col = end - bit;
      let lo = 0;
      let hi = tails.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if ((tails[mid] as Match).col < col) lo = mid + 1;
        else hi = mid;
      }
      tails[lo] = { row, col, prev: tails[lo - 1] };
    }
  }
  if (budget >= 0) {
    const anchors: number[] = [];
    for (let m = tails.at(-1); m; m = m.prev) anchors.push(m.row);
    if (walk(anchors)) return out;
  }

  // Bit-parallel suffix LCS for dense matches. Columns go from right to left, starting at bit zero.
  // Each bit of s marks where including a column adds one match in the row below. Each bit of
  // vertical marks where including this row adds one. Delete on a mismatch unless it adds a match.
  const width = Math.ceil((after.length - start) / 32);
  const scratch = new Uint32Array(width);
  const block = 128;
  const vertical = new Uint32Array(Math.min(before.length - start, block) * width);
  let j = start;
  // Retain decisions for one block. For a larger interval compute just the row at its
  // midpoint and recurse with the corresponding bottom row for each half.
  function emit(lo: number, hi: number, bottom: Uint32Array): void {
    const small = hi - lo <= block;
    const mid = small ? lo : Math.floor((lo + hi) / 2);
    const s = bottom.slice();
    for (let i = hi - 1; i >= mid; i--) {
      const positions = columns.get(before[i] as string);
      let mask: Uint32Array = scratch;
      if (positions instanceof Uint32Array) mask = positions;
      else {
        mask.fill(0);
        if (positions) {
          for (const bit of positions) {
            const word = bit >>> 5;
            mask[word] = (mask[word] as number) | (1 << (bit & 31));
          }
          // Cache frequent tokens (spaces, blank lines) only when their mask fits in the list's space.
          if (positions.length >= width) columns.set(before[i] as string, mask.slice());
        }
      }
      // Subtract (s << 1 | 1) from (s | mask), propagating the high bit and the
      // subtraction borrow together. They cannot both be set at the same boundary.
      let carry = 1;
      for (let w = 0; w < width; w++) {
        const old = s[w] as number;
        const x = (old | (mask[w] as number)) >>> 0;
        const y = ((old << 1) | carry) >>> 0;
        const diff = x - y;
        const borrow = Number(diff < 0);
        carry = (old >>> 31) | borrow;
        s[w] = x & ~diff;
        if (small) {
          const borrowed = ((x ^ y ^ diff) >>> 1) | (borrow << 31);
          vertical[(i - lo) * width + w] = ~(old | borrowed);
        }
      }
    }
    if (!small) {
      emit(lo, mid, s);
      emit(mid, hi, bottom);
      return;
    }
    for (let i = lo; i < hi; i++) {
      const text = before[i] as string;
      while (j <= end && text !== after[j]) {
        const bit = end - j;
        if (!((vertical[(i - lo) * width + (bit >>> 5)] as number) & (1 << (bit & 31)))) break;
        out.push({ kind: "add", text: after[j++] as string });
      }
      if (j <= end && text === after[j]) {
        out.push({ kind: "same", text });
        j++;
      } else out.push({ kind: "del", text });
    }
  }
  emit(start, before.length, new Uint32Array(width));
  while (j <= end) out.push({ kind: "add", text: after[j++] as string });
  return out;
}

/** A run of one kind of line, joined, or a run of unchanged lines folded away (`count` of them). */
export type DiffBlock = { kind: DiffKind; text: string } | { kind: "fold"; count: number };

/**
 * A text diff the way a reader takes it in, as GitHub shows a rendered change: each run of lines of one kind joined
 * into one block, and a run of more than `fold` unchanged lines cut to the `context` lines beside each change, the
 * rest counted. A diff with no change keeps its text whole.
 */
export function diffBlocks(lines: DiffLine[], context = 1, fold = 3): DiffBlock[] {
  const runs: { kind: DiffKind; lines: string[] }[] = [];
  for (const l of lines) {
    const last = runs.at(-1);
    if (last?.kind === l.kind) last.lines.push(l.text);
    else runs.push({ kind: l.kind, lines: [l.text] });
  }
  const out: DiffBlock[] = [];
  const keep = Math.max(0, Math.trunc(context));
  runs.forEach(({ kind, lines }, i) => {
    const head = i > 0 ? keep : 0;
    const tail = i + 1 < runs.length ? keep : 0;
    const hidden = lines.length - head - tail;
    if (kind !== "same" || runs.length === 1 || lines.length <= fold || hidden <= 0) {
      out.push({ kind, text: lines.join("\n") });
      return;
    }
    if (head) out.push({ kind, text: lines.slice(0, head).join("\n") });
    out.push({ kind: "fold", count: hidden });
    if (tail) out.push({ kind, text: lines.slice(-tail).join("\n") });
  });
  return out;
}
