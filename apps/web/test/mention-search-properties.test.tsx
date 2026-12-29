import { afterEach, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { type ChannelMember, keys } from "@dougbot/client";
import { act, cleanup } from "@testing-library/react";
import { useState } from "react";
import { useMentionSearch } from "@/hooks/useMentionSearch";
import { createFakeApi, ORG_ID, seedState } from "./fake-api";
import { renderPage, settle } from "./render";

afterEach(cleanup);

function team(n: number) {
  const state = seedState();
  const agent = state.agents[0];
  const person = state.members[1];
  if (!agent || !person) throw new Error("Missing team");
  state.agents = Array.from({ length: n }, (_, i) => ({
    ...agent,
    id: String(i),
    name: `ÁGATA ${(n - i) % 39}`,
    handle: `a${i}`,
  }));
  state.members = Array.from({ length: n }, (_, i) => ({
    ...person,
    userId: String(i),
    name: `João ${i % 29}`,
    handle: `j${i}`,
    email: `p${i}@example.test`,
  }));
  return state;
}

test("4008e7f78b matching entries past eight remain reachable up to the web limit", async () => {
  for (const n of [4, 5, 50, 51, 121]) {
    const state = team(n);
    let search!: ReturnType<typeof useMentionSearch>;
    function Probe() {
      search = useMentionSearch();
      return null;
    }
    const { unmount } = await renderPage(<Probe />, { api: createFakeApi(state), org: true });
    await settle(5);
    for (const [q, count] of [
      ["", 2 * n],
      ["AGATA", n],
      ["joão", n],
      ["example", n],
      ["missing", 0],
    ] as const) {
      expect(new Set(search(q).map((r) => r.key)).size).toBe(Math.min(100, count));
    }
    unmount();
  }
});

test("521742593d a DM never inherits channel sections or warnings after a directory change", async () => {
  const state = team(12);
  let search!: ReturnType<typeof useMentionSearch>;
  let change!: (next: { members: ChannelMember[]; kind: "dm" | "channel" }) => void;
  function Probe() {
    const [context, setContext] = useState<{ members: ChannelMember[]; kind: "dm" | "channel" }>({
      members: [],
      kind: "channel",
    });
    change = setContext;
    search = useMentionSearch(context.members, context.kind, true);
    return null;
  }
  const { services } = await renderPage(<Probe />, { api: createFakeApi(state), org: true });
  await settle(5);
  for (const size of [0, 5, 12]) {
    const members: ChannelMember[] = state.agents.slice(0, size).map((a) => ({ type: "agent", id: a.id }));
    for (const kind of ["channel", "dm"] as const) {
      await act(async () => change({ members, kind }));
      const rows = search("");
      expect(rows[0]?.key).toBe("everyone");
      expect(rows.filter((r) => r.group)).toHaveLength(kind === "dm" ? 0 : 25);
      expect(rows.filter((r) => r.note)).toHaveLength(kind === "dm" ? 0 : 12 - size);
      expect(
        search("agata")
          .slice(0, size)
          .every((r) => members.some((m) => r.key === `agent:${m.id}`)),
      ).toBe(true);
    }
    await act(async () => {
      services.queryClient.setQueryData(
        keys.members(ORG_ID),
        state.members.map((p) => ({ ...p, name: `New${size}` })),
      );
    });
    await settle();
    expect(search(`new${size}`)).toHaveLength(12);
    expect(search("joao")).toHaveLength(0);
  }
});
