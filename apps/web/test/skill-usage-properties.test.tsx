import { afterEach, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { type ApiClient, ApiProvider, keys, useSkillUsage } from "@dougbot/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";

afterEach(cleanup);

for (const mode of ["missing", "404", "403", "500", "empty", "batch"] as const) {
  test(`skill usage in directory order, only old servers need per-agent requests (${mode})`, async () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
    });
    const agents = Array.from({ length: 13 }, (_, i) => ({
      id: String(i),
      name: `Person ${i % 5}`,
      listed: i % 4 !== 0,
    }));
    const enabled = (id: string) => Number(id) % 3 !== 0;
    qc.setQueryData(keys.agents("org"), agents);
    let requests = 0;
    const calls: string[] = [];
    const api = {
      skills: {
        usage:
          mode === "missing"
            ? undefined
            : async () => {
                requests++;
                await Promise.resolve();
                if (mode === "404") return null;
                if (mode === "403" || mode === "500") throw Error(mode);
                if (mode === "empty") return [];
                return [...agents, { id: "unknown" }]
                  .reverse()
                  .map(({ id }) => ({ agentId: id, skillIds: enabled(id) ? ["a", "b"] : ["a"] }));
              },
        async forAgent(_: string, id: string) {
          calls.push(id);
          return [
            { id: "a", enabled: true },
            { id: "b", enabled: enabled(id) },
          ];
        },
      },
    } as unknown as ApiClient;
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={qc}>
        <ApiProvider client={api}>{children}</ApiProvider>
      </QueryClientProvider>
    );
    const hook = renderHook((on: boolean) => useSkillUsage("org", on), { wrapper, initialProps: false });
    expect(requests).toBe(0);
    expect(calls).toEqual([]);
    hook.rerender(true);
    const listed = agents.filter((a) => a.listed).map(({ id, name }) => ({ id, name }));
    const legacy = mode === "missing" || mode === "404";
    if (legacy || mode === "batch") {
      await waitFor(() => expect(hook.result.current.get("a")).toEqual(listed));
      expect(hook.result.current.get("b")).toEqual(listed.filter((a) => enabled(a.id)));
    } else {
      await waitFor(() =>
        expect(qc.getQueryState(keys.skillUsage("org"))?.status).toBe(mode === "empty" ? "success" : "error"),
      );
      expect(hook.result.current.size).toBe(0);
    }
    expect(requests).toBe(mode === "missing" ? 0 : 1);
    expect(calls).toEqual(legacy ? listed.map((a) => a.id) : []);
    hook.rerender(false);
    expect(hook.result.current.size).toBe(0);
    hook.unmount();
    qc.clear();
  });
}
