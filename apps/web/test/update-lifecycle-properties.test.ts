import { afterEach, expect, jest, spyOn, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { createAppUpdateStore, isOfflineError, REOPENING_MS } from "@/lib/app-update";
import {
  createVersionWatch,
  onVersionReload,
  reloadIfStale,
  reloadingForNewVersion,
  resetVersionReload,
  startVersionWatch,
} from "@/lib/app-version";

afterEach(() => {
  resetVersionReload();
  startVersionWatch(createVersionWatch({ loaded: null, fetchHtml: async () => "", onStale: () => {} }));
  sessionStorage.clear();
  jest.useRealTimers();
});

const outcomes = ["install", "gone", "cancelled", "offline"] as const;
function begin(store: ReturnType<typeof createAppUpdateStore>) {
  const request = Promise.withResolvers<{ installing: boolean }>();
  const pending = store.install(() => request.promise);
  return (answer: (typeof outcomes)[number]) => {
    if (answer === "offline" || answer === "cancelled") request.reject(answer);
    else request.resolve({ installing: answer === "install" });
    return pending;
  };
}

test("an install answer cannot replace a newer offer, even when the version returns", async () => {
  for (const answer of outcomes)
    for (const versions of [["b"], ["b", "a"], ["b", "c"]]) {
      const store = createAppUpdateStore();
      store.found("a", "");
      const finish = begin(store);
      for (const version of versions) store.found(version, "new");
      const offer = store.get();
      await finish(answer);
      expect(store.get()).toBe(offer);
    }
});

test("53f141b2b2: reopening has one deadline from the first report, scoped to that offer", () => {
  jest.useFakeTimers();
  for (const delay of [0, 1, REOPENING_MS / 2, REOPENING_MS - 1])
    for (const replace of [false, true]) {
      const store = createAppUpdateStore();
      store.found("a", "");
      store.progress("reopening", null);
      if (delay) jest.advanceTimersByTime(delay);
      store.progress("reopening", null);
      store.found(replace ? "b" : "a", "");
      const expected = replace ? "offer" : "reopening";
      if (delay < REOPENING_MS - 1) jest.advanceTimersByTime(REOPENING_MS - delay - 1);
      expect(store.get()?.stage.kind).toBe(expected);
      jest.advanceTimersByTime(1);
      expect(store.get()?.stage.kind).toBe(replace ? "offer" : "failed");
    }
});

test("a timeout retires the pending install even if the same version is retried", async () => {
  jest.useFakeTimers();
  for (const answer of outcomes)
    for (const retry of [false, true]) {
      const store = createAppUpdateStore();
      store.found("a", "");
      const finish = begin(store);
      store.progress("reopening", null);
      jest.advanceTimersByTime(REOPENING_MS);
      const second = retry ? begin(store) : undefined;
      const before = store.get();
      expect(before?.stage.kind).toBe(retry ? "downloading" : "failed");
      await finish(answer);
      expect(store.get()).toBe(before);
      await second?.("cancelled");
      if (retry) expect(store.get()?.stage.kind).toBe("offer");
    }
});

test("e64a4fd248: failure classification uses the full text, including an error's name", () => {
  for (const token of ["ENOTFOUND", "err_network", "ECONNREFUSED", "Offline", "QuotaExceeded", "HTTP 404"]) {
    const error = new Error("install");
    error.name = token;
    for (const value of [error, String(error), { toString: () => String(error) }])
      expect(isOfflineError(value)).toBe(!["QuotaExceeded", "HTTP 404"].includes(token));
  }
});

test("7f13cf3d97 and 78adeaf1f4: concurrent crashes reload a stale tab once and a canceled reload restores the page", async () => {
  jest.useFakeTimers();
  const reload = spyOn(window.location, "reload").mockImplementation(() => {});
  const changes: boolean[] = [];
  const stop = onVersionReload(() => changes.push(reloadingForNewVersion()));
  try {
    for (const n of [1, 2, 23])
      for (const bundle of ["a", "b", null]) {
        resetVersionReload();
        changes.length = 0;
        sessionStorage.clear();
        let fetches = 0;
        startVersionWatch(
          createVersionWatch({
            loaded: "/assets/a.js",
            fetchHtml: async () => {
              fetches++;
              return bundle ? `<script type="module" src="/assets/${bundle}.js"></script>` : "";
            },
            onStale: () => {},
          }),
        );
        reload.mockClear();
        const results = await Promise.all(Array.from({ length: n }, () => reloadIfStale()));
        expect(fetches).toBe(1);
        const stale = bundle === "b";
        expect(results.filter(Boolean)).toHaveLength(Number(stale));
        expect(reload).toHaveBeenCalledTimes(Number(stale));
        jest.advanceTimersByTime(2999);
        expect(reloadingForNewVersion()).toBe(stale);
        jest.advanceTimersByTime(1);
        expect(changes).toEqual(stale ? [true, false] : []);
        expect(reloadingForNewVersion()).toBe(false);
      }
  } finally {
    stop();
    reload.mockRestore();
  }
});

test("replacing an offer during the first download signal cannot launch its retired install", async () => {
  for (const replace of [false, true]) {
    const store = createAppUpdateStore();
    store.found("a", "");
    const stop = store.subscribe(() => {
      if (store.get()?.stage.kind === "downloading") store.found(replace ? "b" : "a", "");
    });
    let calls = 0;
    await store.install(async () => {
      calls++;
      return { installing: false };
    });
    stop();
    expect(calls).toBe(Number(!replace));
    expect(store.get()?.version).toBe(replace ? "b" : undefined);
  }
});
