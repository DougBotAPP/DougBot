import { afterEach, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import {
  type ApiClient,
  ApiProvider,
  type ChannelOverride,
  type IssuesView,
  keys,
  useSetChannelPermission,
  useSetIssuesView,
  useSetPortalClientColor,
} from "@dougbot/client";
import { ISSUES_VIEW_DEFAULT } from "@dougbot/client/lib/issues-view";
import { LiveQueryClient } from "@dougbot/client/lib/live-query-client";
import { QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";

afterEach(cleanup);

function setup(api: ApiClient) {
  const qc = new LiveQueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={qc}>
      <ApiProvider client={api}>{children}</ApiProvider>
    </QueryClientProvider>
  );
  return { qc, wrapper };
}

test("a deferred view edit waits for the entry used by getQueryData even when another query matches every key", async () => {
  for (const size of [0, 20, 500]) {
    const writes: IssuesView[] = [];
    const { qc, wrapper } = setup({
      orgs: {
        async setIssuesView(_org: string, v: IssuesView) {
          writes.push(v);
          return v;
        },
      },
    } as unknown as ApiClient);
    const cache = qc.getQueryCache();
    const alias = cache.build(qc, { queryKey: ["unrelated"], queryKeyHashFn: () => "custom" });
    alias.setData("other");
    for (let i = 0; i < size; i++) qc.setQueryData(keys.messages("org", String(i)), []);
    const queryKey = keys.issuesView("org");
    const saved = { ...ISSUES_VIEW_DEFAULT, labels: ["kept"] };
    let resolve!: (data: IssuesView) => void;
    const incoming = new Promise<IssuesView>((r) => {
      resolve = r;
    });
    const loading = qc.fetchQuery({ queryKey, queryFn: () => incoming }).catch(() => undefined);
    const hook = renderHook(() => useSetIssuesView("org"), { wrapper });
    try {
      await act(async () => hook.result.current({ hideEmpty: true }));
      expect(writes).toEqual([]);
      await act(async () => {
        resolve(saved);
        await loading;
      });
      await waitFor(() => expect(writes).toEqual([{ ...saved, hideEmpty: true }]));
      expect(alias.state.data).toBe("other");
    } finally {
      resolve(saved);
      hook.unmount();
      qc.clear();
    }
  }
});

for (const timing of ["alias", "nested", "ordinary", "replaced"]) {
  test(`a refused portal edit preserves the newer board version (${timing})`, async () => {
    const key = keys.portalOverview("org");
    const board = (color: string) => ({ clients: [{ client: "x", color }] });
    let publish = () => {};
    const { qc, wrapper } = setup({
      portal: {
        async setClientColor() {
          publish();
          throw new Error("refused");
        },
      },
    } as unknown as ApiClient);
    const cache = qc.getQueryCache();
    if (timing === "alias")
      cache.build(qc, { queryKey: ["unrelated"], queryKeyHashFn: () => "custom" }).setData("other");
    qc.setQueryData(key, board("blue"));
    const hook = renderHook(() => useSetPortalClientColor("org"), { wrapper });
    const stop = cache.subscribe((e) => {
      if (
        timing === "nested" &&
        e.type === "updated" &&
        e.action.type === "success" &&
        qc.getQueryData<ReturnType<typeof board>>(key)?.clients[0]?.color === "green"
      )
        qc.setQueryData(key, board("navy"));
    });
    if (timing !== "nested")
      publish = () => {
        if (timing === "replaced") qc.removeQueries({ queryKey: key });
        qc.setQueryData(key, board("navy"));
      };
    try {
      await act(async () => {
        await expect(hook.result.current.mutateAsync({ client: "x", color: "green" })).rejects.toThrow("refused");
      });
      expect(qc.getQueryData(key)).toEqual(board("navy"));
    } finally {
      stop();
      hook.unmount();
      qc.clear();
    }
  });
}

test("a view change without an initial read never enumerates unrelated entries", async () => {
  const { qc, wrapper } = setup({
    orgs: {
      async setIssuesView(_org: string, v: IssuesView) {
        return v;
      },
    },
  } as unknown as ApiClient);
  const cache = qc.getQueryCache();
  for (let i = 0; i < 200; i++) qc.setQueryData(keys.messages("org", String(i)), []);
  const hook = renderHook(() => useSetIssuesView("org"), { wrapper });
  let scans = 0;
  const read = cache.getAll.bind(cache);
  cache.getAll = () => {
    scans++;
    return read();
  };
  try {
    await act(async () => hook.result.current({ hideEmpty: true }));
    expect(qc.getQueryData(keys.issuesView("org"))).toMatchObject({ hideEmpty: true });
    expect(scans).toBe(0);
  } finally {
    hook.unmount();
    qc.clear();
  }
});

test("2ed9844517: serial channel edits stay visible when an earlier write fails and only rejected edits roll back", async () => {
  for (const same of [true, false])
    for (const mask of [0, 1, 2, 3]) {
      const calls: ChannelOverride[] = [];
      const release: Array<() => void> = [];
      const { qc, wrapper } = setup({
        chat: {
          setPermission: async (_org: string, _channel: string, input: ChannelOverride) => {
            const i = calls.push(input) - 1;
            await new Promise<void>((r) => release.push(r));
            if (!(mask & (1 << i))) throw Error("refused");
          },
        },
      } as unknown as ApiClient);
      const a: ChannelOverride = { target: { type: "role", id: "a" }, allow: ["post"], deny: [] };
      const b: ChannelOverride = { target: { type: same ? "role" : "person", id: "a" }, allow: [], deny: ["post"] };
      const key = keys.channelPermissions("org", "room");
      qc.setQueryData(key, []);
      qc.setQueryData(keys.channelPermissions("other", "room"), [a]);
      const hook = renderHook(() => useSetChannelPermission("org", "room"), { wrapper });
      try {
        await act(async () => {
          const send = (change: ChannelOverride) =>
            hook.result.current.mutateAsync(change).then(
              () => true,
              () => false,
            );
          const first = send(a),
            second = send(b);
          await Bun.sleep(0);
          const pending = qc.getQueryData(key);
          const firstOnly = calls.slice();
          release[0]?.();
          const one = await first;
          await Bun.sleep(0);
          const after = qc.getQueryData(key);
          release[1]?.();
          const two = await second;
          expect([one, two]).toEqual([Boolean(mask & 1), Boolean(mask & 2)]);
          expect(firstOnly).toEqual([a]);
          expect(calls).toEqual([a, b]);
          expect(pending).toEqual(same ? [b] : [a, b]);
          expect(after).toEqual(same || !one ? [b] : [a, b]);
          expect(qc.getQueryData(key)).toEqual([...(one && (!same || !two) ? [a] : []), ...(two ? [b] : [])]);
          expect(qc.getQueryData(keys.channelPermissions("other", "room"))).toEqual([a]);
          expect(qc.getQueryState(key)?.isInvalidated).toBe(true);
        });
      } finally {
        hook.unmount();
        qc.clear();
      }
    }
});
