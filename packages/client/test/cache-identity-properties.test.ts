import { expect, test } from "bun:test";
import { array, forAll, pick } from "@dougbot/ui/testing/property";
import { previewEdits } from "../src/api/api-hooks";
import { keys, queryEntry, refreshAgentBrain } from "../src/api/keys";
import { cacheMessage } from "../src/api/queries";
import type { Message } from "../src/api/types";
import { LiveQueryClient } from "../src/lib/live-query-client";
import { firstRow, revise } from "../src/lib/row-lookup";

test("the first occurrence and every duplicate survive index promotion and replacement", () => {
  const id = pick(["", "a", "b", "constructor", "__proto__", "á", "A", "🔎"]);
  forAll(array(id, { max: 200 }), (ids) => {
    const list = ids.map((id, i) => ({ id, i }));
    for (const rows of [list, list.toReversed()])
      for (const key of [...Array.from({ length: 9 }, (_, i) => String(i)), ...new Set(ids)]) {
        const i = rows.findIndex((r) => r.id === key);
        expect(firstRow(rows, key)).toBe(i === -1 ? rows.length : i);
        const kept = revise(rows, (r) => (r.id === key ? undefined : r), key);
        expect(kept).toEqual(rows.filter((r) => r.id !== key));
        if (i === -1) expect(kept).toBe(rows);
      }
  });
});

test("alternating misses on a stable history have a bounded number of row reads", () => {
  for (const n of [100, 1000, 5000]) {
    let reads = 0;
    const rows = Array.from({ length: n }, (_, i) => ({
      get id() {
        reads++;
        return String(i);
      },
    }));
    for (let i = 0; i < 100; i++) expect(firstRow(rows, `x${i}`)).toBe(n);
    expect(reads).toBeLessThanOrEqual(n * 10);
  }
});

test("brief bursts and repeated pairs avoid a full history index", () => {
  for (const n of [24, 500, 5000]) {
    let reads = 0;
    const rows = Array.from({ length: n }, (_, i) => ({
      get id() {
        reads++;
        return String(i);
      },
    }));
    for (let i = 0; i < 100; i++) expect(firstRow(rows, i % 2 ? "x" : "y")).toBe(n);
    expect(reads).toBe(2 * n);
    for (let i = 0; i < 6; i++) expect(firstRow(rows, String(-1 - i))).toBe(n);
    expect(reads).toBe(8 * n);
  }
});

test("0fff1c6e1b: the first reply removes only its author's optimistic channel copies and never seeds a closed thread", () => {
  const message = (id: string, author: string, local?: Message["local"]): Message => ({
    id,
    author: { type: "person", id: author },
    clientId: "same",
    threadId: "root",
    channelId: "c",
    body: id,
    mentionedAgentIds: [],
    agentRunId: null,
    createdAt: "2026-10-16T04:24:00.000Z",
    ...(local ? { local } : {}),
  });
  for (const n of [1, 2, 9])
    for (const opened of [true, false])
      for (const local of ["pending", "failed"] as const) {
        const qc = new LiveQueryClient();
        const channel = keys.messages("o", "c"),
          thread = keys.thread("o", "c", "root");
        const other = message("keep", "v", local);
        const copies = Array.from({ length: n }, (_, i) => message(`local${i}`, "u", local));
        const reply = message("real", "u");
        qc.setQueryData(channel, [...copies, other]);
        qc.setQueryData(keys.messages("other", "c"), copies);
        if (opened) qc.setQueryData(thread, copies);
        for (let i = 0; i < 3; i++) {
          cacheMessage(qc, "o", reply);
          expect(qc.getQueryData(channel)).toEqual([other]);
          expect(qc.getQueryData(keys.messages("other", "c"))).toEqual(copies);
          expect(qc.getQueryData(thread)).toEqual(opened ? [reply] : undefined);
        }
        qc.clear();
      }
});

test("reusing a preview function still gives each submission its own answer", () => {
  for (const mask of [0, 1, 2, 3])
    for (const reverse of [false, true]) {
      const qc = new LiveQueryClient();
      const key = keys.portalOverview("x");
      const add = previewEdits<number[]>([]);
      const plus = (rows: number[]) => [...rows, 1];
      const replies = [add(qc, key, plus), add(qc, key, plus)];
      expect(qc.getQueryData(key)).toEqual([1, 1]);
      for (const i of reverse ? [1, 0] : [0, 1]) {
        replies[i]?.(Boolean(mask & (1 << i)));
        replies[i]?.(false);
      }
      expect(qc.getQueryData(key)).toEqual([0, 1].filter((i) => mask & (1 << i)).map(() => 1));
      qc.clear();
    }
});

test("a reset can reuse a write count without reviving an obsolete preview", async () => {
  const qc = new LiveQueryClient();
  const key = keys.portalOverview("x");
  const add = previewEdits<number[]>();
  for (const reuse of [false, true])
    for (const count of [1, 3, 7]) {
      await qc.resetQueries({ queryKey: key });
      for (let i = 0; i < count; i++) qc.setQueryData(key, [i]);
      const finish = add(qc, key, (rows) => [...rows, -1]);
      const preview = qc.getQueryData<number[]>(key);
      await qc.resetQueries({ queryKey: key });
      for (let i = 0; i <= count; i++) qc.setQueryData(key, reuse ? preview : [i + 10]);
      finish?.(false);
      expect(qc.getQueryData(key)).toEqual(reuse ? preview : [count + 10]);
    }
  qc.clear();
});

test("the three model refreshes start in order and the caller waits for every answer", async () => {
  for (const order of [
    [0, 1, 2],
    [2, 1, 0],
    [1, 0, 2],
  ]) {
    const qc = new LiveQueryClient();
    const starts: unknown[] = [];
    const release: Array<() => void> = [];
    qc.invalidateQueries = (filters) => {
      starts.push(filters?.queryKey);
      return new Promise<void>((resolve) => release.push(resolve));
    };
    let done = false;
    const refresh = refreshAgentBrain(qc, "o", "a").then(() => {
      done = true;
    });
    expect(starts).toEqual([keys.agentBrain("o", "a"), keys.agents("o"), keys.aiStatus("o")]);
    for (const i of order) {
      await Promise.resolve();
      expect(done).toBe(false);
      release[i]?.();
    }
    await refresh;
    expect(done).toBe(true);
    qc.clear();
  }
});

test("preview listeners retire when a batch finishes, is superseded, or loses its entry", () => {
  for (const end of ["success", "failure", "replace", "remove", "reset"]) {
    const qc = new LiveQueryClient();
    const cache = qc.getQueryCache();
    const key = keys.portalOverview("x");
    const add = previewEdits<number[]>([]);
    let active = 0;
    const subscribe = cache.subscribe.bind(cache);
    cache.subscribe = (listener) => {
      active++;
      const off = subscribe(listener);
      return () => {
        active--;
        off();
      };
    };
    const plus = (rows: number[]) => [...rows, 1];
    const a = add(qc, key, plus),
      b = add(qc, key, plus);
    expect(active).toBe(1);
    if (end === "remove") qc.removeQueries({ queryKey: key });
    else if (end === "reset") queryEntry(qc, key)?.reset();
    else if (end === "replace") {
      qc.setQueryData(key, [9]);
      const c = add(qc, key, plus);
      expect(active).toBe(1);
      c?.(true);
    } else {
      b?.(end === "success");
      expect(active).toBe(1);
      a?.(end === "success");
    }
    expect(active).toBe(0);
    a?.(false);
    b?.(false);
    expect(active).toBe(0);
    if (end === "replace") expect(qc.getQueryData(key)).toEqual([9, 1]);
    qc.clear();
  }
});

test("exact filtering evaluates mutable hash functions while a direct read keeps its own identity", () => {
  for (const late of [false, true]) {
    const qc = new LiveQueryClient();
    const cache = qc.getQueryCache();
    const key = keys.portalOverview("x");
    qc.setQueryData(key, [1]);
    const entry = queryEntry(qc, key);
    const alias = cache.build(qc, { queryKey: ["alias"] });
    const change = () => alias.setOptions({ ...alias.options, queryKeyHashFn: () => alias.queryHash });
    if (!late) change();
    const matches = cache.findAll({
      queryKey: key,
      exact: true,
      predicate: (q) => {
        if (late && q === entry) change();
        return true;
      },
    });
    expect(matches).toHaveLength(2);
    expect(matches[0]).toBe(entry);
    expect(Object.is(matches[1], alias)).toBe(true);
    expect(queryEntry(qc, key)).toBe(entry);
    qc.clear();
  }
});

test("compact positions preserve the last slot at either side of the sixteen bit boundary", () => {
  for (const n of [24, 65534, 65535, 65536, 65537]) {
    const rows = Array.from({ length: n }, (_, i) => ({ id: String(i) }));
    for (let i = 0; i < 9; i++) expect(firstRow(rows, `x${i}`)).toBe(n);
    for (const at of [0, 1, n - 2, n - 1]) expect(firstRow(rows, String(at))).toBe(at);
  }
});

test("long collision chains fall back once and still keep the earliest duplicate", () => {
  const n = 5000;
  let reads = 0;
  const key = (i: number) => `${String(i % 2500).padStart(4, "0")}-common`;
  const rows = Array.from({ length: n }, (_, i) => ({
    get id() {
      reads++;
      return key(i);
    },
  }));
  for (let i = 0; i < 8; i++) expect(firstRow(rows, `miss${i}`)).toBe(n);
  for (let i = 0; i < 100; i++) {
    expect(firstRow(rows, "xxxx-common")).toBe(n);
    expect(firstRow(rows, key(i))).toBe(i);
  }
  expect(reads).toBeLessThanOrEqual(10 * n + 12);
});
