import { afterEach, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { useWikiAccess } from "@dougbot/client/lib/use-wiki-access";
import { OPEN_WIKI_ACCESS } from "@dougbot/client/lib/wiki";
import { act, cleanup, renderHook } from "@testing-library/react";

afterEach(cleanup);

// 228eb22009. Adding anyone limits only their side of the form.
test("adding a row while everyone edits starts a restricted list, and a viewer can only add editors", () => {
  for (const group of ["roles", "users", "agentRows"] as const) {
    const key = group === "agentRows" ? "agents" : "people";
    for (const base of ["edit", "view", "none"] as const) {
      const { result, unmount } = renderHook(() => useWikiAccess(OPEN_WIKI_ACCESS, null));
      act(() => result.current.base(key).onChange(base));
      const first = result.current.row(group, "a");
      expect(first.levels).toEqual(base === "view" ? ["edit"] : ["view", "edit"]);
      act(() => first.onChange("edit"));
      expect(result.current.base(key).level).toBe(base === "view" ? "view" : "none");
      expect(result.current.base(key === "people" ? "agents" : "people").level).toBe("edit");
      expect(result.current.row(group, "a").value).toBe("edit");
      act(() => result.current.row(group, "a").onChange(null));
      expect(result.current.row(group, "a").value).toBeUndefined();
      unmount();
    }
  }
});

test("view-only rows cannot cycle up to editing, and changing agents preserves role-based readers with named editors", () => {
  const initial = {
    ...OPEN_WIKI_ACCESS,
    audience: { roleIds: ["team"], userIds: [] },
    editors: { roleIds: [], userIds: ["member"] },
  };
  const above = { ...OPEN_WIKI_ACCESS, agentEditorIds: ["a"] };
  const { result } = renderHook(() => useWikiAccess({ ...initial, agentEditorIds: ["a"] }, above));
  expect(result.current.row("agentRows", "b").levels).toEqual([]);
  act(() => result.current.base("agents").onChange("none"));
  expect(result.current.row("agentRows", "b").levels).toEqual(["view"]);
  expect(result.current.access()).toEqual({ ...initial, agentIds: ["a"], agentEditorIds: ["a"] });
});
