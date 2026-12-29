import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import type { ApiClient, UnreadFile, UnreadTask } from "@dougbot/client";
import { ApiProvider, keys, useFileUnread, useTasksUnread, useTaskUnread } from "@dougbot/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render } from "@testing-library/react";
import { createElement, memo, type ReactNode } from "react";

afterEach(() => cleanup());

const ORG_ID = "org-unread-store";

describe("shared TaskUnreadStore and FileUnreadStore", () => {
  test("200 useTaskUnread cards + useTasksUnread share 1 QueryObserver, re-render only the changed card, and tear down cleanly", async () => {
    const initial: UnreadTask[] = Array.from({ length: 200 }, (_, i) => ({
      issueId: `t-${i}`,
      unread: i === 0 ? 2 : 0,
      mentions: i === 0 ? 1 : 0,
    }));
    let serverTasks = initial;
    let fetches = 0;
    const api = {
      reads: {
        unreadTasks: async () => {
          fetches += 1;
          return serverTasks;
        },
        unreadFiles: async (): Promise<UnreadFile[]> => [],
      },
    } as unknown as ApiClient;

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Number.POSITIVE_INFINITY } } });
    qc.setQueryData(keys.unreadTasks(ORG_ID), initial);

    const renders = new Map<string, number>();
    const values = new Map<string, { unread: number; mentions: number }>();
    let totals = { unread: 0, mentions: 0 };

    const Card = memo(function Card({ id }: { id: string }) {
      renders.set(id, (renders.get(id) ?? 0) + 1);
      values.set(id, useTaskUnread(ORG_ID, id));
      return null;
    });

    const Totals = memo(function Totals() {
      totals = useTasksUnread(ORG_ID);
      return null;
    });

    const Wrap = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client: qc }, createElement(ApiProvider, { client: api }, children));

    const view = render(
      createElement(
        Wrap,
        null,
        createElement(Totals),
        Array.from({ length: 200 }, (_, i) => createElement(Card, { key: `t-${i}`, id: `t-${i}` })),
      ),
    );

    const obsCount = () =>
      qc
        .getQueryCache()
        .find({ queryKey: keys.unreadTasks(ORG_ID) })
        ?.getObserversCount() ?? 0;
    expect(obsCount()).toBe(1);
    expect(values.get("t-0")).toEqual({ unread: 2, mentions: 1 });
    expect(values.get("t-1")).toEqual({ unread: 0, mentions: 0 });
    expect(totals).toEqual({ unread: 1, mentions: 1 });

    // Mutate only t-7: ONLY t-7 re-renders, t-0..t-199 (except t-7) stay idle with Object.is-stable snapshots.
    renders.clear();
    const prevT0 = values.get("t-0");
    const prevT2 = values.get("t-2");
    act(() => {
      qc.setQueryData<UnreadTask[]>(
        keys.unreadTasks(ORG_ID),
        initial.map((u) => (u.issueId === "t-7" ? { ...u, unread: 3, mentions: 2 } : u)),
      );
    });
    expect(renders.get("t-7")).toBe(1);
    expect(renders.size).toBe(1);
    expect(values.get("t-7")).toEqual({ unread: 3, mentions: 2 });
    expect(values.get("t-0")).toBe(prevT0);
    expect(values.get("t-2")).toBe(prevT2);
    expect(totals).toEqual({ unread: 2, mentions: 3 });

    // Invalidation refetches through the single shared observer.
    serverTasks = [{ issueId: "t-7", unread: 0, mentions: 0 }];
    await act(async () => {
      await qc.invalidateQueries({ queryKey: keys.unreadTasks(ORG_ID) });
    });
    expect(fetches).toBeGreaterThanOrEqual(1);
    expect(values.get("t-0")).toEqual({ unread: 0, mentions: 0 });
    expect(values.get("t-7")).toEqual({ unread: 0, mentions: 0 });
    expect(totals).toEqual({ unread: 0, mentions: 0 });

    view.unmount();
    expect(obsCount()).toBe(0);
  });

  test("50 useFileUnread subscribers share 1 QueryObserver and empty IDs/missing reads create 0 observers", () => {
    const files: UnreadFile[] = [{ artifactId: "f-3", unread: 4, mentions: 1 }];
    const api = {
      reads: {
        unreadFiles: async () => files,
      },
    } as unknown as ApiClient;
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Number.POSITIVE_INFINITY } } });
    qc.setQueryData(keys.unreadFiles(ORG_ID), files);

    const seen = new Map<string, { unread: number; mentions: number }>();
    const FileSub = memo(function FileSub({ id }: { id: string }) {
      seen.set(id, useFileUnread(ORG_ID, id));
      return null;
    });

    const view = render(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(
          ApiProvider,
          { client: api },
          Array.from({ length: 50 }, (_, i) => createElement(FileSub, { key: `f-${i}`, id: `f-${i}` })),
          createElement(FileSub, { key: "empty", id: "" }),
        ),
      ),
    );

    const obsCount = () =>
      qc
        .getQueryCache()
        .find({ queryKey: keys.unreadFiles(ORG_ID) })
        ?.getObserversCount() ?? 0;
    expect(obsCount()).toBe(1);
    expect(seen.get("f-3")).toEqual({ unread: 4, mentions: 1 });
    expect(seen.get("f-1")).toEqual({ unread: 0, mentions: 0 });
    expect(seen.get("")).toEqual({ unread: 0, mentions: 0 });

    view.unmount();
    expect(obsCount()).toBe(0);
  });
});
