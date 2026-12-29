import { expect, test } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
import { keys } from "../src/api/keys";
import {
  createSnapshot,
  pickSnapshotQueries,
  readSnapshot,
  type SnapshotStorage,
  trimMessages,
} from "../src/api/snapshot";
import type { Message } from "../src/api/types";

function memory() {
  let data: string | null = null;
  return {
    read: async () => data,
    write: async (text: string) => {
      data = text;
    },
    remove: async () => {
      data = null;
    },
  } satisfies SnapshotStorage;
}

async function sample() {
  const qc = new QueryClient(),
    store = memory();
  qc.setQueryData(keys.me, { user: { id: "u" } });
  qc.setQueryData(keys.channels("o"), [{ id: "private" }]);
  await createSnapshot(qc, store).flush();
  qc.clear();
  return JSON.parse((await store.read()) ?? "");
}

// 036efaf816, 6b59e5611a, bd533ee4c7
test("a snapshot needs exactly one matching owner and cannot carry queued mutations", async () => {
  const saved = await sample();
  const [me, channels] = saved.state.queries;
  for (const owner of ["u", "v", ""])
    for (const mutations of [[], [{}]])
      for (const queries of [
        [me, channels],
        [me, me],
        [],
        [null],
        [{ ...me, state: { data: {} } }],
        [me, null],
        [{ ...me, queryKey: ["other"] }],
      ]) {
        const raw = JSON.stringify({ ...saved, owner, state: { mutations, queries } });
        expect(readSnapshot(raw) !== null).toBe(owner === "u" && !mutations.length && queries[1] === channels);
      }
});

// bc7cf538e5, 0a47930cd2
test("a delayed snapshot read cannot undo a wipe or a change of account", async () => {
  const raw = JSON.stringify(await sample());
  for (const stale of [false, true])
    for (const mode of ["wipe", "user", "logout", "clean"]) {
      const qc = new QueryClient();
      const snapshot = createSnapshot(
        qc,
        { ...memory(), read: async () => raw },
        { revalidate: stale ? "stale" : "all" },
      );
      const reading = snapshot.restore();
      if (mode === "wipe") await snapshot.wipe();
      if (mode === "user") qc.setQueryData(keys.me, { user: { id: "v" } });
      if (mode === "logout") qc.setQueryData(keys.me, null);
      expect(await reading).toBe(mode === "clean");
      expect(qc.getQueryData(keys.channels("o"))).toEqual(mode === "clean" ? [{ id: "private" }] : undefined);
      qc.clear();
    }
});

test("only cards referenced by a retained message in the same workspace are saved", () => {
  for (const local of [false, true])
    for (const reverse of [false, true]) {
      const qc = new QueryClient();
      const mine = keys.messages("o", "c");
      qc.setQueryData(mine, [{ meta: { artifacts: [{ id: "p", version: 1 }] }, local: local ? "pending" : undefined }]);
      for (const org of reverse ? ["o", "v"] : ["v", "o"]) {
        qc.setQueryData(keys.poll(org, "p"), { id: "p" });
        qc.setQueryData(keys.artifact(org, "p"), { id: "p", kind: "poll" });
      }
      const selected = pickSnapshotQueries(qc.getQueryCache().getAll()).map((q) => q.queryKey);
      expect(selected).toEqual(local ? [mine] : [mine, keys.poll("o", "p"), keys.artifact("o", "p")]);
      qc.clear();
    }
});

// 3ca3d134e0
test("every written suffix up to eight messages survives local gaps without scanning the rest", () => {
  for (let bits = 0; bits < 256; bits++) {
    const list = Array.from(
      { length: 8 },
      (_, i) => ({ id: String(i), local: bits & (1 << i) ? "pending" : undefined }) as Message,
    );
    const written = list.filter((m) => !m.local);
    for (let max = 0; max <= 9; max++)
      expect(trimMessages(list, max)).toEqual(written.slice(Math.max(0, written.length - max)));
  }
  const large = Array.from({ length: 5000 }, (_, i) => ({ id: String(i) }) as Message);
  let visited = 0;
  const tracked = new Proxy(large, {
    get(t, k, r) {
      if (typeof k === "string" && /^\d+$/.test(k)) visited++;
      return Reflect.get(t, k, r);
    },
  });
  expect(trimMessages(tracked)).toEqual(large.slice(-50));
  expect(visited).toBeLessThanOrEqual(50);
});

test("a failed write is retried and an older one cannot replace the last flush", async () => {
  for (const fail of ["throw", "return", null]) {
    const qc = new QueryClient(),
      store = memory();
    let resolve!: () => void;
    let attempt = 0;
    const snapshot = createSnapshot(qc, {
      ...store,
      write: async (text) => {
        if (!attempt++) {
          if (fail === "throw") throw new Error("storage unavailable");
          if (fail === "return") return false as const;
          await new Promise<void>((r) => {
            resolve = r;
          });
        }
        await store.write(text);
      },
    });
    const stop = snapshot.start();
    try {
      qc.setQueryData(keys.me, { user: { id: "u" } });
      const first = snapshot.flush();
      if (fail) await first;
      else qc.setQueryData(keys.channels("o"), [{ id: "latest" }]);
      const second = snapshot.flush();
      if (!fail) resolve();
      await Promise.all([first, second]);
      expect(attempt).toBe(2);
      const raw = await store.read();
      expect(readSnapshot(raw)).not.toBeNull();
      if (!fail) expect(raw).toContain("latest");
    } finally {
      stop();
      qc.clear();
    }
  }
});

// 6b59e5611a, 0a47930cd2
test("switching accounts before the first save never relabels the previous account's channels", async () => {
  for (const late of [false, true]) {
    const qc = new QueryClient(),
      store = memory();
    const snapshot = createSnapshot(qc, store);
    const signIn = () => qc.setQueryData(keys.me, { user: { id: "u" } });
    if (!late) signIn();
    const stop = snapshot.start();
    try {
      if (late) signIn();
      qc.setQueryData(keys.channels("o"), [{ id: "private" }]);
      qc.setQueryData(keys.me, { user: { id: "v" } });
      await snapshot.flush();
      expect(qc.getQueryData(keys.channels("o"))).toBeUndefined();
      expect(await store.read()).not.toContain("private");
    } finally {
      stop();
      qc.clear();
    }
  }
});

test("the next owner's save waits for the previous removal, even when disk deletion is slow", async () => {
  const qc = new QueryClient(),
    store = memory();
  let release!: () => void;
  const snapshot = createSnapshot(qc, {
    ...store,
    remove: async () => {
      await new Promise<void>((r) => {
        release = r;
      });
      await store.remove();
    },
  });
  const stop = snapshot.start();
  try {
    qc.setQueryData(keys.me, { user: { id: "old" } });
    await snapshot.flush();
    qc.setQueryData(keys.me, { user: { id: "next" } });
    const saving = snapshot.flush();
    release();
    await saving;
    expect(readSnapshot(await store.read())?.owner).toBe("next");
  } finally {
    stop();
    qc.clear();
  }
});
