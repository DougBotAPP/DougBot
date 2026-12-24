import { describe, expect, test } from "bun:test";
import { CONSOLIDATE_SPREAD_MS, consolidateRunAt, duplicatePairs, SAME_ITEM_SIMILARITY, similarity } from "../src";

describe("periodic consolidation", () => {
  test("e32666e57f: duplicate pairs match the plain pairwise scan", async () => {
    const vocab = ["deploy", "tuesday", "invoice", "client", "report", "budget", "office", "review", "server", "plan"];
    let seed = 7;
    const pick = () => {
      seed = (seed * 48271) % 2147483647;
      return vocab[seed % vocab.length];
    };
    const texts = Array.from({ length: 200 }, (_, i) =>
      Array.from({ length: 2 + (i % 4) }, pick).join(i % 3 ? " " : ", "),
    );
    const items = texts.map((content, i) => ({ id: `n${i}`, content }));
    const archived = new Set<number>();
    const expected: [string, string][] = [];
    texts.forEach((keep, i) => {
      if (archived.has(i)) return;
      texts.forEach((dup, j) => {
        if (j <= i || archived.has(j) || similarity(keep, dup) < SAME_ITEM_SIMILARITY) return;
        expected.push([`n${i}`, `n${j}`]);
        archived.add(j);
      });
    });
    expect(expected.length).toBeGreaterThan(10);
    expect((await duplicatePairs(items)).map(([a, b]) => [a.id, b.id])).toEqual(expected);
  });

  test("e32666e57f: every order keeps the earliest surviving match at the exact Jaccard cutoff", async () => {
    // Both four-word subsets match the full set but not one another. A
    // discarded middle item cannot bridge them. Empty sets match only each other.
    const samples = ["um dois três quatro cinco", "um dois três quatro", "um dois TRÊS cinco", "!!!", " ", "東京 🌙"];
    const scores = samples.map((a) => samples.map((b) => similarity(a, b)));
    async function check(order: number[], rest: number[]): Promise<void> {
      if (rest.length) {
        for (const v of rest)
          await check(
            [...order, v],
            rest.filter((x) => x !== v),
          );
        return;
      }
      const inputs = [...order, ...order.slice().reverse()];
      const rows = inputs.map((k, i) => ({ id: String(i), content: samples[k] ?? "" }));
      const dropped = new Set<number>();
      const expected: string[][] = [];
      for (const [i, a] of inputs.entries()) {
        if (dropped.has(i)) continue;
        for (const [j, b] of inputs.entries()) {
          if (j <= i || dropped.has(j) || (scores[a]?.[b] ?? 0) < SAME_ITEM_SIMILARITY) continue;
          dropped.add(j);
          expected.push([String(i), String(j)]);
        }
      }
      // Unrelated notes move the group across the indexing threshold without changing the order or the matches.
      for (const count of [rows.length, 48, 49]) {
        const extra = Array.from({ length: count - rows.length }, (_, i) => ({
          id: `n${i}`,
          content: `unrelated${i}`,
        }));
        expect((await duplicatePairs([...rows, ...extra])).map(([a, b]) => [a.id, b.id])).toEqual(expected);
      }
    }
    await check(
      [],
      samples.map((_, i) => i),
    );
  });

  test("e32666e57f: the size and prefix filters agree with exact 4/5 arithmetic for every subject length", async () => {
    // normalizeSubject caps the whole key at 200 code units, including spaces.
    for (let n = 0; n <= 200; n++) {
      const required = Math.floor((4 * n + 4) / 5);
      expect(Math.ceil(n * SAME_ITEM_SIMILARITY)).toBe(required);
      expect(required >= n * SAME_ITEM_SIMILARITY).toBe(true);
      expect(required - 1 < n * SAME_ITEM_SIMILARITY).toBe(true);
    }
    // At the cutoff all the rarer words of the larger set can precede
    // the first common word. Removing just one more word must miss.
    const words = Array.from({ length: 60 }, (_, i) => String(i + 10));
    for (let size = 5; size <= words.length; size += 5) {
      const rows = [0, size / 5, size / 5 + 1].map((start) => ({
        id: String(start),
        content: words.slice(start, size).join(" "),
      }));
      const extra = Array.from({ length: 48 }, (_, i) => ({ id: `n${i}`, content: `unrelated${i}` }));
      for (const group of [rows, [...rows, ...extra]]) {
        expect((await duplicatePairs(group)).map(([a, b]) => [a.id, b.id])).toEqual([["0", String(size / 5)]]);
      }
    }
  });

  test("a workspace with thousands of notes finds its duplicates without holding the event loop", async () => {
    const items = Array.from({ length: 1500 }, (_, i) => ({
      id: `n${i}`,
      content:
        i % 6 === 5 ? `NOTE ${i - 5} about topic t${i - 5} w${(i - 5) * 7}!` : `note ${i} about topic t${i} w${i * 7}`,
    }));
    // One loop turn per yield: a scan that never yields leaves this at 0.
    let turns = 0;
    let scanning = true;
    const count = () => {
      if (!scanning) return;
      turns++;
      setImmediate(count);
    };
    setImmediate(count);
    const pairs = await duplicatePairs(items);
    scanning = false;
    expect(pairs.map(([a, b]) => [a.id, b.id])).toEqual(
      items.filter((_, i) => i % 6 === 5).map((dup) => [`n${Number(dup.id.slice(1)) - 5}`, dup.id]),
    );
    expect(turns).toBeGreaterThan(100);
  });

  test("daily consolidation jobs spread over the window, the same offset for a workspace every day", () => {
    const tick = new Date("2026-03-02T00:00:00Z");
    const offsets = Array.from({ length: 200 }, (_, i) => {
      const orgId = `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
      const at = consolidateRunAt(orgId, tick).getTime() - tick.getTime();
      expect(consolidateRunAt(orgId, new Date(tick.getTime() + 86_400_000)).getTime() - tick.getTime()).toBe(
        at + 86_400_000,
      );
      return at;
    });
    expect(Math.min(...offsets)).toBeGreaterThanOrEqual(0);
    expect(Math.max(...offsets)).toBeLessThan(CONSOLIDATE_SPREAD_MS);
    expect(Math.min(...offsets)).toBeLessThan(CONSOLIDATE_SPREAD_MS / 10);
    expect(Math.max(...offsets)).toBeGreaterThan(CONSOLIDATE_SPREAD_MS * 0.9);
  });
});
