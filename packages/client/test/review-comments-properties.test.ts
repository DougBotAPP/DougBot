import { expect, test } from "bun:test";
import { array, bool, forAll, int, pick, tuple } from "@dougbot/ui/testing/property";
import { designNotes } from "../src/lib/design-review";
import { commentSteps, markWindows, timedComments } from "../src/lib/review-comments";
import type { VideoReviewNote } from "../src/video-reviews/types";

const fields = tuple(
  int(1, 2),
  pick([0, 1, 700, 1400, 2100, null]),
  pick([null, 0, 700, 1400]),
  bool,
  bool,
  bool,
  pick([1, 2, 3, null]),
);
function notesOf(rows: [number, number | null, number | null, boolean, boolean, boolean, number | null][]) {
  return rows.map(
    ([version, atMs, length, x, y, sent, page], i) =>
      ({
        id: String(i),
        version,
        atMs,
        endMs: atMs === null || length === null ? null : atMs + length,
        x: x ? 0 : null,
        y: y ? 1 : null,
        sent,
        page,
      }) as VideoReviewNote,
  );
}

test("e87101a9f7 previous and next use only this version, including every tied point and range", () => {
  forAll(tuple(array(fields), int(1, 2)), ([rows, version]) => {
    const notes = notesOf(rows);
    const sorted = timedComments(notes, version);
    const expected = notes
      .filter((n): n is VideoReviewNote & { atMs: number } => n.version === version && n.atMs !== null)
      .sort((a, b) => Number(a.atMs) - Number(b.atMs));
    expect(sorted).toEqual(expected);
    for (const ms of [-1, 0, 0.49, 0.5, 699.5, 700, 1400, 2100, 2101]) {
      const t = Math.round(ms);
      const left = expected.filter((n) => Number(n.atMs) < t).length;
      const ties = expected.filter((n) => n.atMs === t);
      for (const picked of [null, "gone", ...ties.map((n) => n.id)]) {
        const chosen = ties.find((n) => n.id === picked) ?? ties[0];
        const i = chosen ? expected.indexOf(chosen) : -1;
        const actual = commentSteps(sorted, ms, picked);
        expect(actual.index).toBe(i);
        expect(actual.count).toBe(expected.length);
        expect(actual.current).toBe(chosen);
        expect(actual.previous).toBe(expected[(i < 0 ? left : i) - 1]);
        expect(actual.next).toBe(expected[i < 0 ? left : i + 1]);
      }
    }
  });
});

test("finding a late comment examines logarithmically many positions outside its tie", () => {
  let reads = 0;
  const notes = Array.from(
    { length: 8192 },
    (_, i) =>
      ({
        id: String(i),
        get atMs() {
          reads++;
          return i;
        },
      }) as VideoReviewNote & { atMs: number },
  );
  expect(commentSteps(notes, 8191, "gone").index).toBe(8191);
  expect(reads).toBeLessThan(20);
});

test("direct visibility agrees at both edges, on reverse seeks, simultaneous transitions and overlapping ranges", () => {
  forAll(array(fields), (rows) => {
    const notes = notesOf(rows);
    const times = new Set([0, -1, 1, 10000]);
    for (const n of notes) {
      if (n.atMs === null) continue;
      for (const t of [n.atMs - 700, n.atMs - 450, n.atMs, n.atMs + 700, n.endMs ?? n.atMs, (n.endMs ?? n.atMs) + 900])
        for (const offset of [-0.125, 0, 0.125]) times.add(t + offset);
    }
    for (const mode of ["web", "rings"] as const) {
      const index = markWindows(notes, mode);
      const ordered = [...times].sort((a, b) => b - a);
      for (const t of ordered) {
        const reference = notes.filter(
          (n) =>
            n.atMs !== null &&
            (mode === "rings"
              ? n.x !== null && n.y !== null && t >= n.atMs - 450 && t <= (n.endMs ?? n.atMs) + 900
              : n.endMs !== null
                ? t >= n.atMs && t <= n.endMs
                : Math.abs(t - n.atMs) < 700),
        );
        const actual = index(t);
        expect(actual.length).toBe(reference.length);
        expect(actual.every((n, i) => n === reference[i])).toBe(true);
      }
    }
  });
});

test("a2db05326a numbering, pending badges and visible pins use different subsets of one version", () => {
  forAll(tuple(array(fields), int(1, 2)), ([rows, version]) => {
    const source = notesOf(rows);
    const original = source.slice();
    const ours = source.filter((n) => n.version === version);
    const general = ours.filter((n) => n.page === null);
    const numbered = [1, 2, 3].flatMap((page) => ours.filter((n) => n.page === page));
    for (const order of ["first", "last"] as const) {
      const index = designNotes(source, version, order);
      expect(index.notes).toEqual(order === "first" ? [...general, ...numbered] : [...numbered, ...general]);
      expect(index.unsent).toBe(ours.some((n) => !n.sent));
      expect([...index.numbers]).toEqual(numbered.map((n, i) => [n.id, i + 1]));
      for (const page of [1, 2, 3, 4]) {
        const onPage = ours.filter((n) => n.page === page);
        expect(index.pending.get(page) ?? 0).toBe(onPage.filter((n) => !n.sent).length);
        expect(index.pins.get(page) ?? []).toEqual(onPage.filter((n) => n.x !== null && n.y !== null));
      }
    }
    expect(source).toEqual(original);
  });
});

test("thousands of tied comments are indexed once and a reordered cut gets its own ranks", () => {
  let reads = 0;
  const notes = Array.from(
    { length: 5000 },
    (_, i) =>
      ({
        atMs: 0,
        get id() {
          reads++;
          return String(i);
        },
      }) as VideoReviewNote & { atMs: number },
  );
  expect(commentSteps(notes, 0, "4999").index).toBe(4999);
  reads = 0;
  for (let i = 1; i <= 200; i++) expect(commentSteps(notes, 0, String(i)).index).toBe(i);
  expect(reads).toBeLessThan(401);
  expect(commentSteps(notes.toReversed(), 0, "1").index).toBe(4998);
});

test("every block preserves order across sparse, dense, shuffled and fully overlapping seeks", () => {
  forAll(tuple(int(0, 3), int(0, 1000), int(1, 8)), ([layout, seed, step]) => {
    const notes = Array.from({ length: 193 }, (_, i) => {
      const atMs = layout === 0 ? i * 500 : layout === 1 ? i * 2 : ((i * 97 + seed) % 193) * 50;
      return {
        id: String(i),
        atMs,
        endMs: layout === 3 ? 20000 : i % 5 === 0 ? atMs + step : null,
        x: i % 4 === 0 ? null : 0,
        y: 1,
      } as VideoReviewNote;
    });
    for (const mode of ["web", "rings"] as const) {
      const visible = markWindows(notes, mode);
      const n = notes[seed % notes.length] as VideoReviewNote;
      const t = Number(n.atMs);
      for (const clock of [
        t - 700,
        t - 699.5,
        t - 450,
        t,
        t + step,
        t + step + 0.125,
        t + 699.9,
        t + 700,
        t + 900,
        0,
        95500,
        t,
        t - 0.1,
      ]) {
        const rows = visible(clock);
        const expected = notes.filter((r) =>
          mode === "web"
            ? r.endMs === null
              ? Math.abs(Number(r.atMs) - clock) < 700
              : clock >= Number(r.atMs) && clock <= r.endMs
            : r.x !== null && clock >= Number(r.atMs) - 450 && clock <= (r.endMs ?? Number(r.atMs)) + 900,
        );
        expect(rows.length).toBe(expected.length);
        expect(rows.every((r, i) => r === expected[i])).toBe(true);
        expect(visible(clock)).toBe(rows);
      }
    }
  });
});

test("a late pair needs no index and repeated picks on different ties cannot cross their timestamp", () => {
  let reads = 0;
  const notes = Array.from(
    { length: 5000 },
    (_, i) =>
      ({
        get id() {
          reads++;
          return String(i);
        },
        atMs: i < 4998 ? Math.floor(i / 3) : 5000,
      }) as VideoReviewNote & { atMs: number },
  );
  expect(commentSteps(notes, 5000, "4999").index).toBe(4999);
  expect(reads).toBeLessThan(4);
  expect(commentSteps(notes, 0, "4997").index).toBe(0);
  expect(commentSteps(notes, 1665, "4997").index).toBe(4997);
  for (const id of ["1", "4997", "4998", "gone", "2", "4997"]) {
    for (const t of [0, 1665, 5000]) {
      const first = t === 5000 ? 4998 : 3 * t;
      expect(commentSteps(notes, t, id).index).toBe(notes[Number(id)]?.atMs === t ? Number(id) : first);
    }
  }
  expect(reads).toBeLessThan(5040);
});

test("a long pause, reverse and forward steps inside the same open interval share the snapshot", () => {
  const n = { atMs: 1000, endMs: null, x: 0, y: 0 } as VideoReviewNote;
  const visible = markWindows([n], "web");
  const before = visible(299);
  expect(visible(1)).toBe(before);
  const active = visible(380);
  expect(visible(1699.999)).toBe(active);
  expect(visible(300.01)).toBe(active);
  expect(visible(300)).toEqual([]);
  expect(visible(1700)).toEqual([]);
  expect(active).toEqual([n]);
});

test("an unavailable clock shows no marks and leaves the previous interval intact", () => {
  const note = { atMs: 1000, endMs: null, x: 0, y: 0 } as VideoReviewNote;
  for (const display of ["web", "rings"] as const) {
    const visible = markWindows([note], display);
    const active = visible(1000);
    for (const ms of [Number.NaN, Infinity, -Infinity]) {
      expect(visible(ms)).toEqual([]);
      expect(visible(1001)).toBe(active);
    }
  }
});

test("many scattered seeks keep source order and reuse unchanged highlights across time buckets", () => {
  for (const mode of ["web", "rings"] as const) {
    for (const wide of [false, true]) {
      const notes = Array.from({ length: 512 }, (_, i) => {
        const atMs = ((i * 193) % 512) * 256;
        return {
          id: String(i),
          atMs,
          endMs: wide && i % 5 === 0 ? 500000 : i % 3 === 0 ? atMs + 4096 : null,
          x: 0,
          y: 0,
        } as VideoReviewNote;
      });
      const visible = markWindows(notes, mode);
      const clocks = Array.from({ length: 48 }, (_, i) => 20000 + ((i * 997) % 81000));
      for (const edge of [-4096, 0, 4096, 8192, 16384, 131072, 499712]) {
        for (const offset of [-0.125, 0, 0.125, -700, 700, 900, -450, 0]) clocks.push(edge + offset);
      }
      for (const clock of [...clocks, ...clocks.toReversed()]) {
        const expected = notes.filter(
          ({ atMs, endMs }) =>
            atMs !== null &&
            (mode === "rings"
              ? clock >= atMs - 450 && clock <= (endMs ?? atMs) + 900
              : endMs === null
                ? Math.abs(clock - atMs) < 700
                : clock >= atMs && clock <= endMs),
        );
        const active = visible(clock);
        expect(active.length).toBe(expected.length);
        expect(active.every((n, i) => n === expected[i])).toBe(true);
      }
    }
    const marks = Array.from(
      { length: 512 },
      (_, i) =>
        ({
          id: String(i),
          atMs: i % 4 === 0 ? 4000 : i % 4 === 1 ? 0 : (i + 1) * 1000 + 10000,
          endMs: null,
          x: 0,
          y: 0,
        }) as VideoReviewNote,
    );
    const lookup = markWindows(marks, mode);
    for (let i = 0; i < 32; i++) lookup(20000 + i * 4000);
    const left = lookup(4095);
    expect(left).toHaveLength(128);
    expect(lookup(4096)).toBe(left);
    expect(lookup(4097)).toBe(left);
    expect(lookup(4095)).toBe(left);
    expect(lookup(1000000000)).toEqual([]);
  }
});
