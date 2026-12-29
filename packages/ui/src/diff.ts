export type DiffKind = "same" | "add" | "del";
export interface DiffLine {
  kind: DiffKind;
  text: string;
}

const SMALL_DP_LIMIT = 4_096;
const DP_CELL_LIMIT = 250_000;
const MYERS_FAST_MAX_D = 128;

/** Flat Int32Array LCS for small middles, keeping exact `del`-before-`add` tie-breaking. */
function diffSmall(before: string[], after: string[], prefix: number, bn: number, am: number, out: DiffLine[]) {
  const cols = am + 1;
  const lcs = new Int32Array((bn + 1) * cols);
  for (let i = bn - 1; i >= 0; i--) {
    const bi = before[prefix + i];
    const row = i * cols;
    const nextRow = row + cols;
    for (let j = am - 1; j >= 0; j--) {
      if (bi === after[prefix + j]) {
        lcs[row + j] = (lcs[nextRow + j + 1] as number) + 1;
      } else {
        const down = lcs[nextRow + j] as number;
        const right = lcs[row + j + 1] as number;
        lcs[row + j] = down >= right ? down : right;
      }
    }
  }
  let i = 0;
  let j = 0;
  while (i < bn || j < am) {
    if (i < bn && j < am && before[prefix + i] === after[prefix + j]) {
      out.push({ kind: "same", text: before[prefix + i] as string });
      i++;
      j++;
    } else if (i < bn && (j >= am || (lcs[(i + 1) * cols + j] as number) >= (lcs[i * cols + j + 1] as number))) {
      out.push({ kind: "del", text: before[prefix + i] as string });
      i++;
    } else {
      out.push({ kind: "add", text: after[prefix + j] as string });
      j++;
    }
  }
}

/**
 * Myers O((N+M)D) shortest edit script, normalized so `del` precedes `add` in every change hunk.
 * Returns false if `maxD` is exceeded so medium-sized completely-rewritten middles can fall back to flat DP.
 */
function diffMyers(
  before: string[],
  after: string[],
  prefix: number,
  bn: number,
  am: number,
  out: DiffLine[],
  maxD: number,
): boolean {
  const limit = Math.min(maxD, bn + am);
  const offset = limit;
  const v = new Int32Array(2 * limit + 1);
  const trace: Int32Array[] = [];
  let found = false;

  for (let d = 0; d <= limit; d++) {
    // Save only the active [-d..+d] band needed to backtrack step d.
    trace.push(v.slice(offset - d, offset + d + 1));
    for (let k = -d; k <= d; k += 2) {
      let x: number;
      if (k === -d || (k !== d && (v[offset + k - 1] as number) < (v[offset + k + 1] as number))) {
        x = v[offset + k + 1] as number;
      } else {
        x = (v[offset + k - 1] as number) + 1;
      }
      let y = x - k;
      while (x < bn && y < am && before[prefix + x] === after[prefix + y]) {
        x++;
        y++;
      }
      v[offset + k] = x;
      if (x >= bn && y >= am) {
        found = true;
        break;
      }
    }
    if (found) break;
  }
  if (!found) return false;

  const rev: DiffLine[] = [];
  let x = bn;
  let y = am;
  for (let d = trace.length - 1; d > 0; d--) {
    const prevV = trace[d] as Int32Array;
    const k = x - y;
    let prevK: number;
    if (k === -d || (k !== d && (prevV[d + k - 1] as number) < (prevV[d + k + 1] as number))) {
      prevK = k + 1;
    } else {
      prevK = k - 1;
    }
    const prevX = prevV[d + prevK] as number;
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      x--;
      y--;
      rev.push({ kind: "same", text: before[prefix + x] as string });
    }
    if (x > prevX) {
      x--;
      rev.push({ kind: "del", text: before[prefix + x] as string });
    } else if (y > prevY) {
      y--;
      rev.push({ kind: "add", text: after[prefix + y] as string });
    }
  }
  while (x > 0 && y > 0) {
    x--;
    y--;
    rev.push({ kind: "same", text: before[prefix + x] as string });
  }

  // Emit in forward order, ordering all `del` before `add` within each contiguous change hunk.
  const adds: DiffLine[] = [];
  for (let idx = rev.length - 1; idx >= 0; idx--) {
    const line = rev[idx] as DiffLine;
    if (line.kind === "same") {
      for (let a = 0; a < adds.length; a++) out.push(adds[a] as DiffLine);
      adds.length = 0;
      out.push(line);
    } else if (line.kind === "del") {
      out.push(line);
    } else {
      adds.push(line);
    }
  }
  for (let a = 0; a < adds.length; a++) out.push(adds[a] as DiffLine);
  return true;
}

/**
 * Line diff of two texts (longest common subsequence), for before/after
 * proposals. Equal lines are kept, removed lines come before added ones.
 */
export function diffLines(before: string[], after: string[]): DiffLine[] {
  const n = before.length;
  const m = after.length;
  let prefix = 0;
  const minLen = Math.min(n, m);
  while (prefix < minLen && before[prefix] === after[prefix]) prefix++;

  let bEnd = n;
  let aEnd = m;
  while (bEnd > prefix && aEnd > prefix && before[bEnd - 1] === after[aEnd - 1]) {
    bEnd--;
    aEnd--;
  }

  const out: DiffLine[] = [];
  for (let i = 0; i < prefix; i++) out.push({ kind: "same", text: before[i] as string });

  const bn = bEnd - prefix;
  const am = aEnd - prefix;
  if (bn === 0) {
    for (let j = prefix; j < aEnd; j++) out.push({ kind: "add", text: after[j] as string });
  } else if (am === 0) {
    for (let i = prefix; i < bEnd; i++) out.push({ kind: "del", text: before[i] as string });
  } else if (bn * am <= SMALL_DP_LIMIT) {
    diffSmall(before, after, prefix, bn, am, out);
  } else if (bn * am <= DP_CELL_LIMIT) {
    if (!diffMyers(before, after, prefix, bn, am, out, MYERS_FAST_MAX_D)) {
      diffSmall(before, after, prefix, bn, am, out);
    }
  } else {
    diffMyers(before, after, prefix, bn, am, out, bn + am);
  }

  for (let i = bEnd; i < n; i++) out.push({ kind: "same", text: before[i] as string });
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
  if (runs.every((r) => r.kind === "same")) return runs.map((r) => ({ kind: r.kind, text: r.lines.join("\n") }));
  const out: DiffBlock[] = [];
  runs.forEach((r, i) => {
    if (r.kind !== "same" || r.lines.length <= fold) {
      out.push({ kind: r.kind, text: r.lines.join("\n") });
      return;
    }
    const head = i > 0 ? r.lines.slice(0, context) : [];
    const tail = i < runs.length - 1 ? r.lines.slice(-context) : [];
    if (head.length) out.push({ kind: "same", text: head.join("\n") });
    out.push({ kind: "fold", count: r.lines.length - head.length - tail.length });
    if (tail.length) out.push({ kind: "same", text: tail.join("\n") });
  });
  return out;
}
