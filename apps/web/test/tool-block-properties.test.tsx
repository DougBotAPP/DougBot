import { afterEach, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import type { ScreenKind } from "@dougbot/client";
import { savedToolBlock, useSavedToolBlock } from "@dougbot/client/lib/reply-details";
import { cleanup, renderHook } from "@testing-library/react";

afterEach(cleanup);

test("reusing a saved block observes new results of the same length, settings, screens, platform and clocks", () => {
  const snapshot = (failed: boolean, ms: number) => ({
    run: { createdAt: new Date(0).toISOString(), finishedAt: new Date(ms).toISOString() },
    steps: ["browser_open", "desktop_do", "create_issue"].flatMap((name, i) => {
      const toolUseId = String(i);
      return [
        { seq: 2 * i, kind: "tool_call", data: { name, toolUseId }, createdAt: new Date(i).toISOString() },
        {
          seq: 2 * i + 1,
          kind: "tool_result",
          data: { toolUseId, isError: failed },
          createdAt: new Date(i + 1).toISOString(),
        },
      ];
    }),
  });
  const full = {
    work: {
      steps: 3,
      calls: [
        { name: "browser_open", n: 1 },
        { name: "desktop_do", n: 1 },
        { name: "create_issue", n: 1 },
      ],
    },
  };
  const initialProps: Parameters<typeof useSavedToolBlock> = [full, undefined, [], "web", true];
  const hook = renderHook((props: Parameters<typeof useSavedToolBlock>) => useSavedToolBlock(...props), {
    initialProps,
  });
  const screens: ScreenKind[][] = [[], ["browser"], ["desktop"], ["desktop", "browser"]];
  for (const data of [snapshot(false, 1000), snapshot(true, 1000), snapshot(true, 5000), undefined])
    for (const meta of [full, { work: { steps: 0 } }, undefined])
      for (const skip of screens)
        for (const platform of ["web", "mobile"] as const) {
          hook.rerender([meta, data, skip, platform, false]);
          expect(hook.result.current).toBeNull();
          hook.rerender([meta, data, skip, platform, true]);
          const previous = hook.result.current;
          expect(previous).toEqual(savedToolBlock(meta, data, skip, platform));
          hook.rerender([meta, data, [...skip, ...skip].reverse(), platform, true]);
          expect(hook.result.current).toBe(previous);
        }
  // With visibility unchanged, change just one dependency at a time.
  const [first, second] = [snapshot(false, 1000), snapshot(true, 1000)] as const;
  const cases: Parameters<typeof useSavedToolBlock>[] = [
    [full, first, [], "web", true],
    [full, second, [], "web", true],
    [full, { ...second, run: snapshot(true, 2000).run }, [], "web", true],
    [full, second, ["browser"], "web", true],
    [full, second, ["desktop"], "web", true],
    [undefined, second, ["desktop"], "web", true],
    [undefined, second, ["desktop"], "mobile", true],
  ];
  for (const props of cases) {
    hook.rerender(props);
    const [meta, data, skip, platform] = props;
    expect(hook.result.current).toEqual(savedToolBlock(meta, data, skip, platform));
  }
});
