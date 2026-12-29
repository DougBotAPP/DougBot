import { expect, test } from "bun:test";
import { SNAPSHOT_MARK, snapshotStore } from "../src/lib/snapshot-store";

test("the saved marker follows the IndexedDB commit even when a successful request is rolled back", async () => {
  const original = ["indexedDB", "localStorage"].map(
    (name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const,
  );
  const markers = new Map<string, string>();
  let commit = true;
  const db = {
    transaction() {
      const tx = {
        objectStore: () => ({
          put(_value: string, key: string) {
            const request = { result: key, onsuccess: () => {} };
            queueMicrotask(() => {
              request.onsuccess();
              if (commit) tx.oncomplete();
              else tx.onabort();
            });
            return request;
          },
        }),
        oncomplete: () => {},
        onabort: () => {},
      };
      return tx;
    },
  };
  const indexedDB = {
    open() {
      const req = { result: db, onsuccess: () => {} };
      queueMicrotask(() => req.onsuccess());
      return req;
    },
  };
  try {
    Object.defineProperty(globalThis, "indexedDB", { configurable: true, value: indexedDB });
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: { setItem: (k: string, v: string) => markers.set(k, v), removeItem: (k: string) => markers.delete(k) },
    });
    for (const ok of [false, true, false, true]) {
      commit = ok;
      markers.clear();
      const saved = await snapshotStore.write("snapshot");
      expect(markers.has(SNAPSHOT_MARK)).toBe(ok);
      expect(saved !== false).toBe(ok);
    }
  } finally {
    for (const [name, descriptor] of original) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  }
});
