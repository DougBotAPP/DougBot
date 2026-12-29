import { expect, test } from "bun:test";
import { onlineManager, QueryClient } from "@tanstack/react-query";
import type { ApiClient } from "../src/api/client";
import { keys } from "../src/api/keys";
import { observeDirectory } from "../src/lib/directory-store";

const api = {} as ApiClient;

test("one observer per directory list across repeated mounts, evictions and duplicate callbacks", () => {
  for (const platform of ["web", "mobile"] as const)
    for (const count of [1, 2, 10, 500]) {
      const qc = new QueryClient();
      const store = observeDirectory(qc, api, "o", (i) => i, platform);
      const lists = [keys.members, keys.agents, keys.formerAgents, ...(platform === "web" ? [keys.roles] : [])];
      for (let epoch = 0; epoch < 3; epoch++) {
        qc.clear();
        for (const key of lists) qc.setQueryData(key("o"), []);
        qc.setQueryData(keys.members("o"), [{ userId: String(epoch) }]);
        const first = store.getSnapshot();
        expect(first.members?.[0]?.userId).toBe(String(epoch));
        let calls = 0;
        const read = () => {
          calls++;
          expect(store.getSnapshot().members?.[0]?.userId).toBe("new");
        };
        const stops = Array.from({ length: count }, () => store.subscribe(read));
        const observers = () =>
          qc
            .getQueryCache()
            .getAll()
            .map((q) => q.getObserversCount());
        expect(observers()).toEqual(lists.map(() => 1));
        expect(store.getSnapshot()).toBe(first);
        qc.setQueryData(keys.members("o"), [{ userId: String(epoch) }]);
        expect(calls).toBe(0);
        const removed = stops.splice(0, Math.floor(count / 2));
        for (const stop of removed) {
          stop();
          stop();
        }
        qc.setQueryData(keys.members("o"), [{ userId: "new" }]);
        expect(calls).toBe(stops.length);
        expect(store.getSnapshot()).not.toBe(first);
        for (const stop of stops.reverse()) stop();
        expect(observers()).toEqual(lists.map(() => 0));
      }
      qc.clear();
    }
});

test("mobile loading requires a fetch, web pending also covers an offline first read", () => {
  const online = onlineManager.isOnline();
  try {
    for (const connected of [false, true])
      for (const platform of ["web", "mobile"] as const) {
        onlineManager.setOnline(connected);
        const qc = new QueryClient();
        const store = observeDirectory(qc, api, "o", (i) => i, platform);
        const expected = platform === "web" || connected;
        expect(store.getSnapshot().agentsPending).toBe(expected);
        expect(store.getSnapshot().membersPending).toBe(expected);
        qc.clear();
      }
  } finally {
    onlineManager.setOnline(online);
  }
});

test("clearing an active directory drops old identities without triggering a read on logout", () => {
  for (const platform of ["web", "mobile"] as const) {
    const qc = new QueryClient();
    const store = observeDirectory(qc, api, "o", (i) => i, platform);
    for (const key of [keys.members, keys.agents, keys.formerAgents, keys.roles]) qc.setQueryData(key("o"), []);
    const stop = store.subscribe(() => store.getSnapshot());
    for (const id of ["old", "new", "again"]) {
      qc.setQueryData(keys.members("o"), [{ userId: id }]);
      expect(store.getSnapshot().members?.[0]?.userId).toBe(id);
      qc.clear();
      expect(store.getSnapshot().members).toBeUndefined();
      expect(qc.getQueryCache().getAll()).toHaveLength(0);
    }
    stop();
  }
});
