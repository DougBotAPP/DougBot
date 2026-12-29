import { describe, expect, test } from "bun:test";
import { LiveQueryClient } from "@dougbot/client/lib/live-query-client";
import { QueryObserver } from "@tanstack/react-query";
import { createQueryClient } from "../src/app/query-client";

const settle = async () => {
  for (let i = 0; i < 6; i++) await Bun.sleep(2);
};

describe("web createQueryClient defaults", () => {
  test("sets default staleTime to 30s while honoring explicit staleTime: 0 overrides", async () => {
    const qc = createQueryClient({
      onUnauthorized: () => {},
      onMutationError: () => {},
      describeError: () => "",
    });
    expect(qc).toBeInstanceOf(LiveQueryClient);
    expect(qc.getDefaultOptions().queries?.staleTime).toBe(30_000);
    expect(qc.getDefaultOptions().queries?.refetchOnWindowFocus).toBe(false);

    let defaultFetches = 0;
    let freshFetches = 0;
    const mountBoth = async () => {
      const a = new QueryObserver(qc, {
        queryKey: ["org", "o1", "default-stale"],
        queryFn: async () => ++defaultFetches,
      });
      const b = new QueryObserver(qc, {
        queryKey: ["org", "o1", "always-fresh"],
        queryFn: async () => ++freshFetches,
        staleTime: 0,
      });
      const offA = a.subscribe(() => {});
      const offB = b.subscribe(() => {});
      await settle();
      offA();
      offB();
    };

    await mountBoth();
    await mountBoth();
    await mountBoth();
    expect(defaultFetches).toBe(1);
    expect(freshFetches).toBe(3);

    qc.clear();
  });
});
