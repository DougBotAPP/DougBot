import { expect, test } from "bun:test";
import { array, bool, forAll, int, pick, tuple } from "@dougbot/ui/testing/property";
import { inScene, joinScene, notesByScene, splitScene } from "../src/lib/film-review";
import { postAspect, tallPost } from "../src/lib/instagram-post";
import { orderAfterDrop, orderedRows } from "../src/lib/row-lookup";
import type { VideoReviewNote } from "../src/video-reviews/types";

test("b47f6c016f: changing resolution never crops a story to a feed ratio", () => {
  forAll(tuple(int(1, 32768), int(1, 32768), int(1, 100)), ([width, height, scale]) => {
    const shape = postAspect(width, height);
    expect(postAspect(width * scale, height * scale)).toBe(shape);
    expect(shape).toBeGreaterThanOrEqual(9 / 16);
    expect(shape).toBeLessThanOrEqual(1.91);
    if (width * 16 >= height * 9 && width * 100 <= 191 * height) expect(shape).toBe(width / height);
    expect(postAspect(9 * scale, 16 * scale)).toBe(9 / 16);
    expect(tallPost(postAspect(9 * scale, 16 * scale))).toBe(true);
  });
});

test("shot lookup preserves point and range membership, order and reference identity at every cut", () => {
  forAll(tuple(array(int(1, 50), { max: 40 }), bool), ([lengths, reverse]) => {
    let end = 0;
    const shots = lengths.map((length, i) => {
      const startMs = end;
      end += length;
      return {
        label: String(i),
        approved: true,
        startMs,
        endMs: end,
      };
    });
    const edges = [-1, 0, ...shots.flatMap((s) => [s.endMs - 1, s.endMs, s.endMs + 1]), null];
    const notes = edges.flatMap((atMs, i) =>
      [null, atMs, edges[i + 1] ?? null, end + 1].map((endMs) => ({ atMs, endMs }) as VideoReviewNote),
    );
    if (reverse) notes.reverse();
    const compare = (scenes: typeof shots) => {
      const groups = notesByScene(scenes, notes);
      expect(groups.length).toBe(scenes.length);
      scenes.forEach((s, i) => {
        const expected = notes.filter((n) => inScene(n, s, i === scenes.length - 1));
        expect(groups[i]?.length).toBe(expected.length);
        expect(groups[i]?.every((note, j) => note === expected[j])).toBe(true);
      });
    };
    compare(shots);
    if (shots.length > 1) compare(shots.toReversed());
    const at = Math.floor(end / 2);
    const split = splitScene(shots, at);
    if (split !== shots) {
      const i = split.findIndex((s) => s.startMs === at);
      const joined = joinScene(split, i);
      expect(joined).toEqual(shots.map((s, j) => (j === i - 1 ? { ...s, approved: false } : s)));
      compare(split);
    }
  });
});

test("partial orders retain each live row once, with stable omissions and no mutation", () => {
  const id = pick(["a", "b", "a,b", "c", "__proto__", "constructor", ""]);
  forAll(tuple(array(id), array(id), id, int(-3, 30)), ([base, order, moved, index]) => {
    const ids = [...new Set(base)];
    const items = ids.map((id) => ({ id }));
    const expected = [...new Set([...order, ...ids])].filter((key) => ids.includes(key));
    const result = orderedRows(Object.freeze(items), Object.freeze(order));
    expect(result.map((r) => r.id)).toEqual(expected);
    expect(result.every((row) => items.includes(row))).toBe(true);
    expect(orderedRows(result, order)).toEqual(result);
    const dropped = orderAfterDrop(ids, moved, index);
    expect(dropped.filter((x) => x !== moved)).toEqual(ids.filter((x) => x !== moved));
    expect(dropped.length).toBe(ids.length);
    if (ids.includes(moved)) expect(dropped.indexOf(moved)).toBe(Math.min(ids.length - 1, Math.max(0, index)));
    else expect(dropped).toEqual(ids);
  });
});
