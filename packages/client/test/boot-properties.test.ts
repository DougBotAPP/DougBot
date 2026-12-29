import { expect, test } from "bun:test";
import { hashKey, matchQuery, QueryClient } from "@tanstack/react-query";
import { BOOT_PART_NAMES, BOOT_SEEDS, markBoot, readBoot, seedBoot, unlessBooting } from "../src/api/boot-queries";
import type { ApiClient } from "../src/api/client";
import { keys } from "../src/api/keys";
import type { WorkspaceBoot } from "../src/api/types";
import { LiveQueryClient } from "../src/lib/live-query-client";

const response = (id: string) =>
  ({
    parts: { channels: { status: 200, body: { channels: [id] } }, dms: { status: 200, body: { dms: [id] } } },
  }) as unknown as WorkspaceBoot;
const service = (boot: () => Promise<WorkspaceBoot>) => ({ orgs: { boot } }) as unknown as ApiClient;
const clients = [QueryClient, LiveQueryClient];
const channels = keys.channels("org");

test("a boot mark distinguishes a replacement list with the same write count and timestamp", () => {
  for (const Client of clients)
    for (const writes of [1, 2, 5])
      for (const at of [0, 1, 100]) {
        const qc = new Client();
        for (let i = 0; i < writes; i++) qc.setQueryData(channels, ["old"], { updatedAt: at });
        const mark = markBoot(qc, "org");
        qc.removeQueries({ queryKey: channels, exact: true });
        for (let i = 0; i < writes; i++) qc.setQueryData(channels, ["live"], { updatedAt: at });
        seedBoot(qc, "org", response("boot"), mark, ["channels"]);
        expect(qc.getQueryData(channels)).toEqual(["live"]);
        qc.clear();
      }
});

test("only the cache reading a workspace holds off its stale lists", async () => {
  for (const A of clients)
    for (const B of clients) {
      const a = new A(),
        b = new B();
      const api = service(async () => response("one"));
      for (const qc of [a, b]) qc.setQueryData(channels, []);
      const pending = readBoot(a, api, "org");
      const held = [a, b].map((qc) => {
        const query = qc.getQueryCache().get(hashKey(channels));
        if (!query) throw new Error("Missing channels");
        return !unlessBooting(query);
      });
      await pending;
      a.clear();
      b.clear();
      expect(held).toEqual([true, false]);
    }
});

// 6b59e5611a. Removing me ends ownership of the old session, even before a new account has loaded.
test("signing back into the same workspace never joins the previous account's request", async () => {
  for (const Client of clients)
    for (const failed of [false, true])
      for (const oldFirst of [false, true]) {
        const qc = new Client();
        qc.setQueryData(keys.me, "old");
        const first = Promise.withResolvers<WorkspaceBoot>();
        const second = Promise.withResolvers<WorkspaceBoot>();
        const old = readBoot(
          qc,
          service(() => first.promise),
          "org",
        );
        qc.clear();
        qc.setQueryData(keys.me, "new");
        const api = service(() => second.promise);
        const fresh = readBoot(qc, api, "org");
        if (!oldFirst && fresh !== old) {
          second.resolve(response("new"));
          await fresh;
        }
        if (failed) first.reject(new Error("offline"));
        else first.resolve(response("old"));
        expect(await old).toBeFalse();
        expect(fresh === old).toBeFalse();
        if (oldFirst) {
          expect(readBoot(qc, api, "org") === fresh).toBeTrue();
          second.resolve(response("new"));
        }
        expect(await fresh).toBeTrue();
        expect(qc.getQueryData(channels)).toEqual(["new"]);
        expect(qc.getQueryState(channels)?.isInvalidated).toBeFalse();
        expect(qc.getQueryCache().hasListeners()).toBeFalse();
        qc.clear();
      }
});

test("a synchronous failure and a rejected promise both release the workspace and invalidate exactly the missing lists", async () => {
  for (const Client of clients)
    for (const sync of [false, true]) {
      const qc = new Client();
      const cache = qc.getQueryCache();
      const targets = BOOT_PART_NAMES.map((n) => BOOT_SEEDS[n].key("org"));
      for (const key of [...targets, keys.limits("org"), keys.channels("other"), keys.agentDetail("org", "one")])
        qc.setQueryData(key, []);
      const api = service(() => {
        if (sync) throw new Error("offline");
        return Promise.reject(new Error("offline"));
      });
      expect(await readBoot(qc, api, "org")).toBeFalse();
      for (const query of cache.getAll()) {
        expect(query.state.isInvalidated).toBe(
          targets.some((queryKey) => matchQuery({ queryKey, exact: true }, query)),
        );
      }
      expect(cache.hasListeners()).toBeFalse();
      expect(
        await readBoot(
          qc,
          service(async () => response("retry")),
          "org",
        ),
      ).toBeTrue();
      qc.clear();
    }
});

test("a sign-out triggered by a cache listener interrupts a partially seeded answer", async () => {
  for (const Client of clients)
    for (const key of [channels, keys.dms("org")]) {
      const qc = new Client();
      qc.setQueryData(keys.me, "old");
      const stop = qc.getQueryCache().subscribe(({ query, type }) => {
        if (type === "updated" && query.queryHash === hashKey(key)) qc.clear();
      });
      const read = await readBoot(
        qc,
        service(async () => response("old")),
        "org",
      );
      stop();
      expect(read).toBeFalse();
      expect(qc.getQueryCache().getAll().length).toBe(0);
    }
});

test("the pending read owns its slot before the service starts, including synchronous callbacks", async () => {
  for (const Client of clients)
    for (const clear of [false, true]) {
      const qc = new Client();
      qc.setQueryData(keys.me, "old");
      let other: Promise<boolean> | undefined;
      const api = service(async () => {
        if (clear) qc.clear();
        other = readBoot(
          qc,
          service(async () => response("other")),
          "org",
        );
        return response("first");
      });
      const first = readBoot(qc, api, "org");
      const result = await first;
      expect(await other).toBeTrue();
      expect(first === other).toBe(!clear);
      expect(result).toBe(!clear);
      expect(qc.getQueryData(channels)).toEqual([clear ? "other" : "first"]);
      expect(qc.getQueryCache().hasListeners()).toBeFalse();
      qc.clear();
    }
});

test("one fallback refresh covers each exact match, including custom hashes, and leaves descendants alone", () => {
  for (const Client of clients)
    for (const n of [1, 5, BOOT_PART_NAMES.length]) {
      const qc = new Client();
      const cache = qc.getQueryCache();
      const asked = BOOT_PART_NAMES.slice(0, n);
      const missing = asked.map((name) => BOOT_SEEDS[name].key("org"));
      for (const name of BOOT_PART_NAMES) {
        const key = BOOT_SEEDS[name].key("org");
        qc.setQueryData(key, []);
        qc.setQueryData([...key, "child"], []);
        cache.build(qc, { queryKey: key, queryKeyHashFn: (k) => `custom${hashKey(k)}` });
      }
      const expected = cache
        .getAll()
        .filter((q) => missing.some((queryKey) => matchQuery({ queryKey, exact: true }, q)));
      let scans = 0;
      const all = cache.getAll.bind(cache);
      cache.getAll = () => {
        scans++;
        return all();
      };
      seedBoot(qc, "org", { parts: {} } as WorkspaceBoot, undefined, asked);
      expect(
        all()
          .filter((q) => q.state.isInvalidated)
          .map((q) => q.queryHash),
      ).toEqual(expected.map((q) => q.queryHash));
      expect(scans).toBeLessThanOrEqual(3);
      qc.clear();
    }
});
