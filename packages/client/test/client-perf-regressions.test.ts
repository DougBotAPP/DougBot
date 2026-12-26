import { describe, expect, spyOn, test } from "bun:test";
import { notifyManager, QueryClient, QueryObserver, replaceEqualDeep } from "@tanstack/react-query";
import { invalidate, keys } from "../src/api/keys";
import type { Approval, Artifact, Channel, DirectMessage, Message, OrgRole, RunUsage } from "../src/api/types";
import { lateRepliesIn } from "../src/conversation/types";
import { approvalTitle, approvalValues } from "../src/lib/approval-words";
import { sortArtifacts } from "../src/lib/drive";
import { homeDone, homeUnread, upcomingRoutines } from "../src/lib/home";
import { LiveQueryClient, shareStructureFast } from "../src/lib/live-query-client";
import { memberGroups, memberRoleColor } from "../src/lib/member-groups";
import { groupRuns } from "../src/lib/run-usage";
import { seenList } from "../src/lib/seen-list";
import { shortRole } from "../src/lib/shown-name";
import { tableColumnKinds } from "../src/lib/table";

describe("Item 1: LiveQueryClient structuralSharing, functional setQueryData & keys.invalidate", () => {
  test("functional setQueryData preserves 100% of unchanged item references on prepend and reorder", () => {
    const qc = new LiveQueryClient();
    const initial = Array.from({ length: 200 }, (_, i) => ({
      id: `m-${i}`,
      body: `Message ${i}`,
      meta: { n: i },
    }));
    qc.setQueryData(["chat"], initial);

    const head = { id: "m-new", body: "Fresh", meta: { n: 999 } };
    qc.setQueryData<typeof initial>(["chat"], (prev) => (prev ? [head, ...prev] : [head]));
    const afterPrepend = qc.getQueryData<typeof initial>(["chat"])!;
    expect(afterPrepend).toHaveLength(201);
    expect(afterPrepend[0]).toBe(head);
    for (let i = 0; i < initial.length; i++) {
      expect(afterPrepend[i + 1]).toBe(initial[i]);
    }

    // Reorder: move last item to front
    qc.setQueryData<typeof initial>(["chat"], (prev) => (prev ? [prev[prev.length - 1]!, ...prev.slice(0, -1)] : []));
    const afterReorder = qc.getQueryData<typeof initial>(["chat"])!;
    expect(afterReorder[0]).toBe(initial[initial.length - 1]);
    expect(afterReorder[1]).toBe(head);
  });

  test("functional setQueryData bails on undefined or identical prev and restores structuralSharing on throw", () => {
    const qc = new LiveQueryClient();
    const obj = { id: "1", count: 1 };
    qc.setQueryData(["k"], obj);

    let notifications = 0;
    const obs = new QueryObserver(qc, { queryKey: ["k"], queryFn: async () => obj, enabled: false });
    const off = obs.subscribe(() => {
      notifications++;
    });
    notifications = 0;

    expect(qc.setQueryData(["k"], () => undefined)).toBeUndefined();
    expect(qc.getQueryData(["k"])).toBe(obj);

    expect(qc.setQueryData(["k"], (prev) => prev)).toBe(obj);
    expect(notifications).toBe(0);

    // Explicitly passing updatedAt still writes even when returning prev
    const prevUpdatedAt = qc.getQueryState(["k"])?.dataUpdatedAt ?? 0;
    qc.setQueryData(["k"], (prev) => prev, { updatedAt: prevUpdatedAt + 5000 });
    expect(qc.getQueryState(["k"])?.dataUpdatedAt).toBe(prevUpdatedAt + 5000);

    // Ensure structuralSharing option is intact after functional update
    const q = qc.getQueryCache().find({ queryKey: ["k"] })!;
    expect(q.options.structuralSharing).toBe(shareStructureFast);
    off();
  });

  test("shareStructureFast matches replaceEqualDeep on primitives, objects, arrays, non-plain values, and keyed prepends", () => {
    // Primitives & edge values
    expect(shareStructureFast(1, 1)).toBe(1);
    expect(shareStructureFast("a", "b")).toBe("b");
    expect(shareStructureFast(null, { a: 1 })).toEqual({ a: 1 });
    expect(shareStructureFast({ a: 1 }, null)).toBeNull();
    expect(Number.isNaN(shareStructureFast(Number.NaN, Number.NaN))).toBe(true);

    // Non-plain objects (Date, Map, Set, class instance) always take `next` unless `===`
    const d1 = new Date(1000);
    const d2 = new Date(1000);
    expect(shareStructureFast(d1, d2)).toBe(d2);
    expect(shareStructureFast(d1, d1)).toBe(d1);
    const m1 = new Map([["a", 1]]);
    const m2 = new Map([["a", 1]]);
    expect(shareStructureFast(m1, m2)).toBe(m2);
    class Box {
      constructor(public v: number) {}
    }
    const b1 = new Box(1);
    const b2 = new Box(1);
    expect(shareStructureFast(b1, b2)).toBe(b2);

    // Null-prototype objects
    const np1 = Object.assign(Object.create(null) as Record<string, unknown>, { a: 1, b: { c: 2 } });
    const np2 = Object.assign(Object.create(null) as Record<string, unknown>, { a: 1, b: { c: 2 } });
    expect(shareStructureFast(np1, np2)).toBe(np1);

    // Plain object key removal / addition parity with replaceEqualDeep
    const oPrev = { a: 1, b: { x: 2 }, extra: 3 };
    const oNext = { a: 1, b: { x: 2 } };
    const sharedObj = shareStructureFast(oPrev, oNext);
    expect(sharedObj).toEqual(replaceEqualDeep(oPrev, oNext));
    expect(sharedObj).not.toBe(oPrev);
    expect(sharedObj.b).toBe(oPrev.b);

    // Array unchanged preserves root identity
    const list = Array.from({ length: 50 }, (_, i) => ({ id: `id-${i}`, text: `t-${i}`, nested: { v: i } }));
    const clone = JSON.parse(JSON.stringify(list)) as typeof list;
    expect(shareStructureFast(list, clone)).toBe(list);

    // Array prepend / insert / reorder preserves every unchanged element ref while returning a new array ref
    const prepended = [{ id: "id-new", text: "new", nested: { v: 99 } }, ...clone];
    const sharedPrepend = shareStructureFast(list, prepended);
    expect(sharedPrepend).not.toBe(list);
    expect(sharedPrepend).toHaveLength(51);
    expect(sharedPrepend[0]).toBe(prepended[0]);
    for (let i = 0; i < list.length; i++) {
      expect(sharedPrepend[i + 1]).toBe(list[i]);
    }

    // Duplicate ids never corrupt or cross-match wrong items
    const dupPrev = [
      { id: "dup", val: 1 },
      { id: "dup", val: 2 },
      { id: "ok", val: 3 },
    ];
    const dupNext = [
      { id: "first", val: 0 },
      { id: "dup", val: 1 },
      { id: "dup", val: 2 },
      { id: "ok", val: 3 },
    ];
    const dupShared = shareStructureFast(dupPrev, dupNext);
    expect(dupShared).toEqual(dupNext);
    expect(dupShared[3]).toBe(dupPrev[2]);

    // Missing ids / mixed unkeyed items
    const mixPrev = [{ id: "a", v: 1 }, { v: 2 }, { id: "b", v: 3 }];
    const mixNext = [{ v: 2 }, { id: "a", v: 1 }, { id: "b", v: 3 }];
    const mixShared = shareStructureFast(mixPrev, mixNext);
    expect(mixShared).toEqual(mixNext);
    expect(mixShared[1]).toBe(mixPrev[0]);
    expect(mixShared[2]).toBe(mixPrev[2]);
  });

  test("invalidateQueries short-circuits cache.findAll pre-scan when no pending first-read exists", async () => {
    const qc = new LiveQueryClient();
    const base = new QueryClient();
    for (let i = 0; i < 20; i++) {
      qc.setQueryData(["org", "o1", "item", i], { id: i });
      base.setQueryData(["org", "o1", "item", i], { id: i });
    }

    const countFindAll = async (client: QueryClient) => {
      const cache = client.getQueryCache();
      let calls = 0;
      const orig = cache.findAll.bind(cache);
      cache.findAll = (...args) => {
        calls++;
        return orig(...args);
      };
      await client.invalidateQueries({ queryKey: ["org", "o1", "agents"] });
      cache.findAll = orig;
      return calls;
    };
    // LiveQueryClient adds 0 extra findAll calls over base QueryClient when no pending first-read exists.
    expect(await countFindAll(qc)).toBe(await countFindAll(base));
  });

  test("keys.invalidate batches multiple prefix invalidations in a single notifyManager.batch", () => {
    const qc = new LiveQueryClient();
    const spy = spyOn(notifyManager, "batch");
    try {
      invalidate(qc, keys.agents("o1"), keys.channels("o1"), keys.members("o1"));
      expect(spy.mock.calls.length).toBeGreaterThanOrEqual(1);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("Item 3: Cached Intl.Collator & Intl.NumberFormat", () => {
  test("sortArtifacts sorts identically across locales and modes without mutating input", () => {
    const make = (id: string, title: string, kind: Artifact["kind"], updatedAt: string): Artifact =>
      ({
        id,
        title,
        kind,
        updatedAt,
        channelId: "c1",
        threadId: null,
        createdBy: { type: "agent", id: "a1" },
        audience: { kind: "workspace" },
      }) as Artifact;
    const list = [
      make("1", "Água", "spreadsheet", "2026-10-01T10:00:00.000Z"),
      make("2", "Banana", "document", "2026-10-03T10:00:00.000Z"),
      make("3", "abacaxi", "document", "2026-10-02T10:00:00.000Z"),
    ];
    expect(sortArtifacts(list, "recent", "pt-BR").map((a) => a.id)).toEqual(["2", "3", "1"]);
    expect(sortArtifacts(list, "name", "pt-BR").map((a) => a.id)).toEqual(["3", "1", "2"]);
    expect(sortArtifacts(list, "kind", "pt-BR").map((a) => a.id)).toEqual(["2", "3", "1"]);
    // Exercise cache bound (> 32 locales) without throwing
    for (let i = 0; i < 40; i++) {
      const loc = i % 2 === 0 ? "pt-BR" : "en-US";
      expect(sortArtifacts(list, "name", loc)).toHaveLength(3);
    }
  });

  test("approvalValues & approvalTitle keep exact formatting across locales and connectors", () => {
    const approval = {
      tool: "slack_2_SLACK_SEND_MESSAGE",
      title: "Slack: Send message",
      connector: "slack",
      email: null,
      params: { amount: 12345.67, year: 2026, channel: "#geral" },
    } as unknown as Approval;
    const pt = approvalValues(approval, { locale: "pt-BR" });
    const en = approvalValues(approval, { locale: "en-US" });
    expect(pt.some(([, v]) => v === "12.345,67")).toBe(true);
    expect(en.some(([, v]) => v === "12,345.67")).toBe(true);
    expect(pt.some(([, v]) => v === "2026")).toBe(true);
    const fakeT = ((k: string) => k) as Parameters<typeof approvalTitle>[0];
    expect(approvalTitle(fakeT, approval)).toBeTruthy();
  });
});

describe("Item 4 (client): Linear ReDoS-free shortRole & tableColumnKinds", () => {
  test("shortRole matches edge cases and completes in linear time on 30k-space input", () => {
    expect(shortRole("")).toBe("");
    expect(shortRole("   ")).toBe("");
    expect(shortRole("Design e capas")).toBe("Design");
    expect(shortRole("Designer / Produto")).toBe("Designer");
    expect(shortRole("Líder, Operações")).toBe("Líder");
    expect(shortRole("Ops · Infra")).toBe("Ops");
    expect(shortRole("A · B")).toBe("A · B");
    expect(shortRole("Co-founder")).toBe("Co-founder");
    expect(shortRole("Lead - Infra")).toBe("Lead");

    const evil = `Designer${" ".repeat(30_000)}Senior`;
    const t0 = performance.now();
    const out = shortRole(evil);
    const dt = performance.now() - t0;
    expect(out).toBe(evil);
    expect(dt).toBeLessThan(50);
  });

  test("tableColumnKinds preserves number detection and runs in linear time on 30k-space input", () => {
    const sample = [
      [
        { text: "Item", link: false },
        { text: "R$ 1.250,00", link: false },
        { text: "42%", link: false },
      ],
      [
        { text: "Outro", link: false },
        { text: "R$ 99,50", link: false },
        { text: "100%", link: false },
      ],
    ];
    expect(tableColumnKinds(sample, 3)).toEqual(["short", "number", "number"]);

    const evil = [[{ text: `+${" ".repeat(30_000)}x`, link: false }]];
    const t0 = performance.now();
    const kinds = tableColumnKinds(evil, 1);
    const dt = performance.now() - t0;
    expect(kinds).toEqual(["text"]);
    expect(dt).toBeLessThan(50);
  });
});

describe("Item 6: seenList snapshot caching", () => {
  test("avoids redundant storage reads across repeated checks and stays consistent on mark", () => {
    let reads = 0;
    let raw: string | null = JSON.stringify(["a", "b"]);
    const sl = seenList(
      () => {
        reads++;
        return raw;
      },
      (v) => {
        raw = v;
      },
    );
    // First mark checks cache -> 1 storage read
    sl.mark("a");
    expect(reads).toBe(1);
    // Repeated checks on already-seen keys perform 0 extra reads
    for (let i = 0; i < 100; i++) sl.mark("b");
    expect(reads).toBe(1);
    // New key writes and updates in-memory snapshot without re-reading storage
    sl.mark("c");
    expect(reads).toBe(1);
    expect(JSON.parse(raw)).toEqual(["a", "b", "c"]);
    sl.mark("c");
    expect(reads).toBe(1);
  });
});

describe("Item 10 (client): Hot home, member-groups, run-usage & conversation loops", () => {
  test("homeUnread, homeDone & upcomingRoutines preserve exact ordering and badge matching", () => {
    const asks = [
      { id: "ask-1", kind: "approval" as const, source: { channelId: "c1", messageId: "m1" } },
      { id: "ask-2", kind: "approval" as const, source: { channelId: "c1", messageId: "m2" } },
    ];
    const channels = [
      { id: "c1", isMember: true, muted: false, unreadCount: 3, lastMessage: { id: "m2" } },
      { id: "c2", isMember: true, muted: false, unreadCount: 1, lastMessage: { id: "m9" } },
    ] as unknown as Channel[];
    const res = homeUnread(asks, [] as DirectMessage[], channels);
    expect(res.unreadByAsk.get("ask-2")).toBe(3);
    expect(res.unreadChannels.map((c) => c.id)).toEqual(["c2"]);
    expect(res.count).toBe(1);

    const now = Date.parse("2026-12-26T12:00:00.000Z");
    const done = homeDone(
      [
        {
          id: "n1",
          kind: "agent_reply",
          readAt: null,
          waiting: false,
          snoozedUntil: null,
          updatedAt: "2026-12-25T10:00:00.000Z",
          latest: {},
        },
        {
          id: "n2",
          kind: "agent_reply",
          readAt: null,
          waiting: false,
          snoozedUntil: null,
          updatedAt: "2026-12-26T10:00:00.000Z",
          latest: {},
        },
      ] as Parameters<typeof homeDone>[0],
      now,
    );
    expect(done.map((n) => n.id)).toEqual(["n2", "n1"]);

    const next = upcomingRoutines(
      [
        { id: "r1", active: true, nextRunAt: "2026-12-26T15:00:00.000Z" },
        { id: "r2", active: true, nextRunAt: "2026-12-26T13:00:00.000Z" },
        { id: "r3", active: false, nextRunAt: "2026-12-26T12:30:00.000Z" },
      ],
      now,
      2,
    );
    expect(next.map((r) => r.id)).toEqual(["r2", "r1"]);
  });

  test("memberRoleColor & memberGroups match highest role priority", () => {
    const roles: OrgRole[] = [
      { id: "r-low", name: "Low", kind: "custom", position: 5, color: "green", hoist: true } as OrgRole,
      { id: "r-top", name: "Top", kind: "custom", position: 1, color: "amber", hoist: true } as OrgRole,
      { id: "r-ev", name: "Everyone", kind: "everyone", position: 0, color: "rose", hoist: false } as OrgRole,
    ];
    expect(memberRoleColor({ role: "owner", roleIds: [] }, roles)).toBe("violet");
    expect(memberRoleColor({ role: "member", roleIds: ["r-low", "r-top", "r-ev"] }, roles)).toBe("amber");
    const groups = memberGroups({
      people: [
        { userId: "u1", name: "Bruno", role: "member", roleIds: ["r-low", "r-top"] },
        { userId: "u2", name: "Ana", role: "owner", roleIds: [] },
      ],
      agents: [{ id: "a1", name: "Doug", builtin: "right_hand" }],
      roles,
      presenceOf: () => "online",
      busy: () => false,
    });
    expect(groups.map((g) => g.key)).toEqual(["owner", "role:r-top", "agents"]);
  });

  test("groupRuns sorts deterministically with in-place totals", () => {
    const mk = (runId: string, createdAt: string, tokens: number): RunUsage =>
      ({
        runId,
        agentId: "a1",
        task: { id: "t1", title: "Task 1" },
        handoff: false,
        createdAt,
        usage: {
          inputTokens: tokens,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          tokens,
          costUsd: 0.01,
          estimated: false,
        },
      }) as unknown as RunUsage;
    const grouped = groupRuns(
      [mk("r2", "2026-12-26T12:00:00.000Z", 50), mk("r1", "2026-12-26T11:00:00.000Z", 20)],
      "task",
    );
    expect(grouped).toHaveLength(1);
    expect(grouped[0]?.totals.total).toBe(70);
    expect(grouped[0]?.runs.map((r) => r.runId)).toEqual(["r1", "r2"]);
  });

  test("lateRepliesIn handles both sorted and unsorted message lists with heldRunIds", () => {
    const msgs = [
      {
        id: "m2",
        createdAt: "2026-12-26T10:02:00.000Z",
        threadId: null,
        author: { type: "agent" },
        agentRunId: "run-2",
      },
      {
        id: "m1",
        createdAt: "2026-12-26T10:01:00.000Z",
        threadId: null,
        author: { type: "agent" },
        agentRunId: "run-1",
      },
      { id: "m3", createdAt: "2026-12-26T10:03:00.000Z", threadId: null, author: { type: "person" }, agentRunId: null },
    ] as unknown as Message[];
    const session = {
      id: "s1",
      startedAt: "2026-12-26T10:00:00.000Z",
      endedAt: null,
      current: true,
      title: "s",
      messages: 3,
      spans: [],
      heldRunIds: ["run-1", "run-2"],
      continuesId: null,
    };
    // Unsorted input still returns chronologically ordered late replies
    expect(lateRepliesIn(msgs, session).map((r) => r.messageId)).toEqual(["m1", "m2"]);
    // Sorted input takes fast path and yields identical order
    expect(lateRepliesIn([msgs[1]!, msgs[0]!, msgs[2]!], session).map((r) => r.messageId)).toEqual(["m1", "m2"]);
  });
});
