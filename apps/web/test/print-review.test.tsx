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

test("one control turns every area off and back on, and a mixed list all on", async () => {
  const area = (left: number): PrintMask => ({ kind: "address", left, top: 0.1, right: left + 0.1, bottom: 0.2 });
  const scan = async () => ({ aspect: 0.7, masks: [area(0.1), area(0.3), area(0.5)] });
  const rendered: number[] = [];
  const render = async (_source: string, areas: readonly PrintMask[]) => {
    rendered.push(areas.length);
    return `copy-${areas.length}`;
  };
  const hook = renderHook(() => usePrintReview("original", scan, render));
  await act(async () => {});
  expect(hook.result.current).toMatchObject({ allOn: true, changed: true, ready: true, image: "copy-3" });

  await act(async () => hook.result.current.toggleAll());
  expect(hook.result.current).toMatchObject({ allOn: false, changed: false, ready: true, excluded: [0, 1, 2] });
  expect(hook.result.current.image).toBeUndefined();

  // One marked by hand: the control now offers the rest.
  await act(async () => hook.result.current.toggle(1));
  expect(hook.result.current).toMatchObject({ allOn: false, image: "copy-1" });
  await act(async () => hook.result.current.toggleAll());
  expect(hook.result.current).toMatchObject({ allOn: true, excluded: [], image: "copy-3" });
  expect(rendered).toEqual([3, 1, 3]);
});

test("the web and the phone offer it over the list, once there is more than one area", async () => {
  for (const path of ["../src/components/PrintReview.tsx", "../../mobile/src/features/chat/PrintReview.tsx"]) {
    const source = await Bun.file(new URL(path, import.meta.url)).text();
    expect(source).toContain("review.masks.length > 1");
    expect(source).toContain('review.allOn ? "printPrivacy.none" : "printPrivacy.all"');
  }
});
