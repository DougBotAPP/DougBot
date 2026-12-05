import { afterEach, expect, test } from "bun:test";
import { focusManager, QueryObserver } from "@tanstack/react-query";
import { type ApiClient, channelsQuery, dmsQuery, keys, rememberWorkspace, type WorkspaceBoot } from "../src/index";
import { LiveQueryClient } from "../src/lib/live-query-client";

/*
 * Back to the app after a while, the first-screen lists due a read are asked in one `GET …/boot`, not one request each:
 * the web's vitals saw 11 to 54 reads at every return. Measured here with the web's client options and a screen of the
 * lists every page shows.
 */

const ok = (body: unknown) => ({ status: 200, body });
const bootPayload = (): WorkspaceBoot => ({
  parts: {
    channels: ok({ channels: [{ id: "c1", name: "general", fresh: true }] }),
    dms: ok({ dms: [] }),
    agents: ok({ agents: [{ id: "a1", name: "Doug" }] }),
    formerAgents: ok({ agents: [] }),
    members: ok({ members: [{ userId: "u1", role: "owner" }] }),
    roles: ok({ roles: [], areas: [] }),
    agentStatus: ok({ agents: [] }),
    working: ok({ runs: [] }),
    approvals: ok({ approvals: [] }),
    notificationCount: ok({ unread: 0, waiting: 0 }),
    unreadThreads: ok({ count: 0 }),
    machineOutages: ok({ outages: [] }),
    sidebarView: ok({ view: { pinned: [] } }),
  },
});

function screen(options: { bootFails?: boolean } = {}) {
  const calls: string[] = [];
  const count =
    <T>(name: string, answer: () => T) =>
    async () => {
      calls.push(name);
      return answer();
    };
  const api = {
    orgs: {
      boot: async () => {
        calls.push("boot");
        if (options.bootFails) throw new Error("down");
        return bootPayload();
      },
    },
    chat: { channels: count("channels", () => [{ id: "c1", name: "general" }]) },
    dms: { list: count("dms", () => []) },
  } as unknown as ApiClient;
  // The web's options (`apps/web/src/app/query-client.ts`): a list reads back in front only when it asks to.
  const qc = new LiveQueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } });
  qc.mount();
  const old = Date.now() - 120_000;
  const backToTab = { staleTime: 30_000, refetchOnWindowFocus: true } as const;
  const observers = [
    new QueryObserver(qc, channelsQuery(api, "o1")),
    new QueryObserver(qc, dmsQuery(api, "o1")),
    new QueryObserver(qc, { queryKey: keys.members("o1"), queryFn: count("members", () => []), ...backToTab }),
    new QueryObserver(qc, { queryKey: keys.agents("o1"), queryFn: count("agents", () => []), ...backToTab }),
    new QueryObserver(qc, { queryKey: keys.agents("o1"), queryFn: count("agents", () => []), ...backToTab }),
    new QueryObserver(qc, {
      queryKey: keys.machineOutages("o1"),
      queryFn: count("machineOutages", () => ({ outages: [] })),
      ...backToTab,
    }),
    // Not a boot part: reads on its own, as before.
    new QueryObserver(qc, { queryKey: keys.me, queryFn: count("me", () => ({})), refetchOnWindowFocus: "always" }),
    // A list nothing asks to read back in front.
    new QueryObserver(qc, { queryKey: keys.limits("o1"), queryFn: count("limits", () => ({})) }),
  ];
  const offs = observers.map((o) => o.subscribe(() => {}));
  // What the screen holds was read two minutes ago, before the app went to the background.
  const age = () => {
    for (const key of [
      keys.channels("o1"),
      keys.dms("o1"),
      keys.members("o1"),
      keys.agents("o1"),
      keys.machineOutages("o1"),
      keys.me,
      keys.limits("o1"),
    ])
      qc.setQueryData(key, key === keys.machineOutages("o1") ? { outages: [] } : [], { updatedAt: old });
    calls.length = 0;
  };
  return {
    qc,
    api,
    calls,
    age,
    close: () => {
      for (const off of offs) off();
      qc.unmount();
    },
  };
}

const settle = async () => {
  for (let i = 0; i < 10; i++) await Bun.sleep(1);
};

/** The screen opened, read, then went to the background long enough for its lists to go stale. */
async function away(options: { bootFails?: boolean; remember?: boolean } = {}) {
  focusManager.setFocused(true);
  const s = screen(options);
  if (options.remember !== false) rememberWorkspace(s.qc, s.api, "o1");
  await settle();
  focusManager.setFocused(false);
  s.age();
  return s;
}

let opened: ReturnType<typeof screen> | null = null;
afterEach(() => {
  opened?.close();
  opened = null;
  focusManager.setFocused(undefined);
});

test("before: without a remembered workspace each list due a read asks on its own (6 reads)", async () => {
  opened = await away({ remember: false });
  focusManager.setFocused(true);
  await settle();
  expect(opened.calls.sort()).toEqual(["agents", "channels", "dms", "machineOutages", "me", "members"]);
});

test("after: back in front, the boot parts due a read come in one boot read; the rest read on their own (2 reads)", async () => {
  opened = await away();
  focusManager.setFocused(true);
  await settle();
  expect(opened.calls.sort()).toEqual(["boot", "me"]);
  // Nothing is lost: the lists hold the boot's answer.
  expect(opened.qc.getQueryData(keys.channels("o1"))).toEqual([{ id: "c1", name: "general", fresh: true }]);
});

test("a boot read that fails leaves each list to read on its own", async () => {
  opened = await away({ bootFails: true });
  focusManager.setFocused(true);
  await settle();
  for (const name of ["channels", "dms", "members", "agents", "machineOutages", "me"])
    expect(opened.calls).toContain(name);
  expect(opened.calls.filter((c) => c === "channels")).toHaveLength(1);
});

test("one list due alone reads on its own, cheaper than the whole boot", async () => {
  opened = await away();
  for (const key of [keys.dms("o1"), keys.members("o1"), keys.agents("o1"), keys.machineOutages("o1")])
    opened.qc.setQueryData(key, key === keys.machineOutages("o1") ? { outages: [] } : []);
  focusManager.setFocused(true);
  await settle();
  expect(opened.calls.sort()).toEqual(["channels", "me"]);
});
