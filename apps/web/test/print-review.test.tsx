import { afterEach, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import type { PrintMask } from "@dougbot/client/lib/print-privacy";
import { usePrintQueue, usePrintReview } from "@dougbot/client/lib/use-print-review";
import { act, cleanup, renderHook } from "@testing-library/react";

afterEach(cleanup);

test("only the chosen file resolves, in order, and changing chats cancels pending prints", async () => {
  const hook = renderHook((channel: string) => usePrintQueue<string>(channel), { initialProps: "room" });
  const uploaded: string[] = [];
  async function attach(source: string) {
    const checked = await hook.result.current.review(source);
    if (checked) uploaded.push(checked);
  }
  const jobs: Promise<void>[] = [];
  act(() => {
    jobs.push(attach("raw1"), attach("raw2"), attach("raw3"));
  });
  expect(uploaded).toEqual([]);
  const first = hook.result.current.current;
  expect(first?.source).toBe("raw1");
  await act(async () => {
    first?.finish("copy1");
    first?.finish("raw1");
  });
  expect(hook.result.current.current?.source).toBe("raw2");
  await act(async () => {
    hook.result.current.current?.finish(null);
  });
  expect(hook.result.current.current?.source).toBe("raw3");
  hook.rerender("elsewhere");
  await Promise.all(jobs);
  expect(uploaded).toEqual(["copy1"]);
  expect(hook.result.current.current).toBeUndefined();
});

test("a stale render, comparing, or failed blur cannot enable sending the original", async () => {
  const area: PrintMask = { kind: "address", left: 0.1, top: 0.1, right: 0.7, bottom: 0.2 };
  const scan = async () => ({ aspect: 0.7, masks: [area] });
  const jobs: { resolve: (value: string) => void; reject: (reason: Error) => void }[] = [];
  const render = async () => {
    return new Promise<string>((resolve, reject) => jobs.push({ resolve, reject }));
  };
  const hook = renderHook(() => usePrintReview("original", scan, render));
  await act(async () => {});
  expect(hook.result.current.ready).toBe(false);
  act(() => hook.result.current.mark(0.2, 0.6));
  await act(async () => jobs[0]?.resolve("stale"));
  expect(hook.result.current.ready).toBe(false);
  await act(async () => jobs[1]?.resolve("approved"));
  expect(hook.result.current.image).toBe("approved");
  expect(hook.result.current.ready).toBe(true);
  act(() => hook.result.current.setOriginal(true));
  expect(hook.result.current.ready).toBe(false);
  act(() => hook.result.current.toggle(1));
  await act(async () => jobs[2]?.reject(new Error()));
  expect(hook.result.current.failed).toBe(true);
  expect(hook.result.current.ready).toBe(false);
  act(() => hook.result.current.toggle(0));
  expect(hook.result.current.changed).toBe(false);
  expect(hook.result.current.ready).toBe(true);
});
