import { expect, jest, test } from "bun:test";
import { keys } from "../src/api/keys";
import { LiveQueryClient } from "../src/lib/live-query-client";
import {
  applyMembershipEvent,
  applyWorkspaceEvent,
  readUnknownMembers,
  setOrgDeletion,
} from "../src/realtime/machines";

const watches = (org: string) => [keys.people(org), keys.members(org), keys.agents(org)];

test("206c888d3e: presence, missing people and missing agents each request their own list in any order", () => {
  jest.useFakeTimers();
  try {
    for (const order of ["012", "021", "102", "120", "201", "210"]) {
      const qc = new LiveQueryClient();
      for (const key of [...watches("o"), ...watches("other")]) qc.setQueryData(key, []);
      const reads = [
        () => applyWorkspaceEvent(qc, "o", { type: "member.status" }),
        () => readUnknownMembers(qc, "o", [{ type: "person", id: "same" }]),
        () => readUnknownMembers(qc, "o", [{ type: "agent", id: "same" }]),
      ];
      for (const i of order) reads[Number(i)]?.();
      jest.advanceTimersByTime(1000);
      for (const org of ["o", "other"])
        expect(watches(org).map((key) => qc.getQueryState(key)?.isInvalidated)).toEqual(Array(3).fill(org === "o"));
      qc.clear();
    }
  } finally {
    jest.useRealTimers();
  }
});

test("unknown ids are remembered only for the lifetime of the loaded list, including across refetches", () => {
  jest.useFakeTimers();
  try {
    for (const type of ["person", "agent"] as const) {
      const qc = new LiveQueryClient();
      const key = type === "person" ? keys.members("o") : keys.agents("o");
      const check = () => {
        readUnknownMembers(qc, "o", [
          { type, id: "x" },
          { type, id: "x" },
        ]);
        jest.advanceTimersByTime(1000);
        return qc.getQueryState(key)?.isInvalidated;
      };
      for (let session = 0; session < 3; session++) {
        expect(check()).toBeUndefined();
        for (const expected of [true, false, false]) {
          qc.setQueryData(key, []);
          expect(check()).toBe(expected);
        }
        qc.clear();
      }
    }
  } finally {
    jest.useRealTimers();
  }
});

test("one channel, including a channel called all, never suppresses a workspace roster refresh", () => {
  for (const channelId of ["a", "all", "a:b"]) {
    const qc = new LiveQueryClient();
    const others = [keys.channelMembers("o", "b"), keys.roster("o", "b"), keys.channelCard("o", "b")];
    for (const key of others) qc.setQueryData(key, []);
    applyMembershipEvent(qc, "o", { type: "channel.member_added", channelId, member: { type: "agent", id: "x" } });
    for (const key of others) expect(qc.getQueryState(key)?.isInvalidated).toBe(false);
    applyWorkspaceEvent(qc, "o", { type: "channels.changed" });
    for (const key of others) expect(qc.getQueryState(key)?.isInvalidated).toBe(true);
    qc.clear();
  }
});

test("directory events use the workspace index and respect detail, channels and memory suffixes", () => {
  for (const [type, part] of [
    ["agents.changed", "detail"],
    ["channels.changed", "channels"],
    ["memory.changed", "memory"],
  ] as const) {
    const qc = new LiveQueryClient();
    const cache = qc.getQueryCache();
    const all = cache.getAll.bind(cache);
    let scans = 0;
    for (const org of ["o", "p"])
      for (const name of ["detail", "channels", "memory", "brain"])
        for (const suffix of [[], ["nested"]]) qc.setQueryData([...keys.agentPages(org), "a", name, ...suffix], []);
    cache.getAll = () => {
      scans++;
      return all();
    };
    applyWorkspaceEvent(qc, "o", { type });
    for (const { queryKey: k, state } of all())
      expect(state.isInvalidated).toBe(k[1] === "o" && k[4] === part && (k.length === 5 || part === "memory"));
    expect(scans).toBe(0);
    qc.clear();
  }
});

test("b481d9b4b9: after a departure only handed agents need their details and brain reread", () => {
  for (let mask = 0; mask < 8; mask++) {
    const qc = new LiveQueryClient();
    const ids = ["a", "b", "c"];
    const agents = ids.filter((_, i) => mask & (1 << i));
    for (const org of ["o", "p"])
      for (const id of ids)
        for (const key of [keys.agentBrain, keys.agentDetail, keys.agentChannels]) qc.setQueryData(key(org, id), []);
    const event = { type: "org.members", agents: [...agents, ...agents, null, 1] };
    applyWorkspaceEvent(qc, "o", event);
    for (const { queryKey: k, state } of qc.getQueryCache().getAll())
      expect(state.isInvalidated).toBe(k[1] === "o" && agents.includes(String(k[3])) && k[4] !== "channels");
    qc.clear();
  }
});

test("f691b43f8a: deleting a workspace drops its onboarding, restoration never brings it back", () => {
  for (const target of ["a", "b", "other"])
    for (const by of [null, {}, { id: "x", name: "X" }]) {
      const qc = new LiveQueryClient();
      const organizations = ["a", "b"].map((id) => ({ id, onboarding: { step: 2 } }));
      qc.setQueryData(keys.me, { organizations });
      const event = { type: "org.deleting", orgId: target, by };
      applyWorkspaceEvent(qc, "a", event);
      const current = () => qc.getQueryData<{ organizations: unknown[] }>(keys.me)?.organizations;
      expect(current()).toEqual(
        organizations.map((o) =>
          o.id === target
            ? {
                id: target,
                deletion: { dueAt: null, requestedBy: by && "id" in by ? by : null, requestedAt: expect.any(String) },
              }
            : o,
        ),
      );
      setOrgDeletion(qc, target, null);
      expect(current()).toEqual(organizations.map((o) => (o.id === target ? { id: target } : o)));
      qc.clear();
    }
});
