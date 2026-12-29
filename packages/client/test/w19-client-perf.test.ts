import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { notifyManager, QueryClient, QueryObserver } from "@tanstack/react-query";
import type { TFunction } from "i18next";
import { dropIssueFromLists, writeIssueIntoLists, writeIssueToOne } from "../src/api/issue-cache";
import { keys } from "../src/api/keys";
import { type DirectMessage, type DmTab, type DmTabSummary, type Issue, WORKSPACE_MODES } from "../src/api/types";
import { isWaitingHandoff } from "../src/browser";
import { drivesOnDesktop } from "../src/desktop";
import { entryState, liveSubLine, surfaceOf } from "../src/lib/agent-computer";
import { accountCardTitle } from "../src/lib/ai-panel";
import { createFinishTracker } from "../src/lib/bot-state";
import { channelOptions, channelRefsOf, splitChannelRefs } from "../src/lib/channel-refs";
import { firstUnreadId } from "../src/lib/chat-look";
import { frontOf, latestTab, unreadChannelsOf, unreadOf } from "../src/lib/dm-tabs";
import { workDuration } from "../src/lib/long-work";
import { MCP_APP_SHIM } from "../src/lib/mcp-app-shim";
import {
  catchUp,
  PLAN_BRAIN as NO_AI_PLAN_BRAIN,
  kindOf as noAiKindOf,
  planLabel as noAiPlanLabel,
  planOfAccount as noAiPlanOfAccount,
  planOfKind as noAiPlanOfKind,
} from "../src/lib/no-ai";
import { formatOpeningSeconds } from "../src/lib/opening-preview";
import { kindOf, PLAN_BRAIN, planLabel, planOfAccount, planOfKind } from "../src/lib/plans";
import { PREVIEW_WAIT_MAX_KEYS, previewGivesWay } from "../src/lib/preview-wait";
import { retryWords } from "../src/lib/provider-retry";
import { firstTaskOpen, welcomeOpen } from "../src/lib/right-hand";
import { findSearchAlternative, sleepAbortable } from "../src/lib/search-recovery";
import { addPoint, hasSignature, inkLength, type PadPoint } from "../src/lib/signature-pad";
import { brainAccount, calmChat } from "../src/lib/simple-mode";
import { landedAfter } from "../src/lib/timeline";
import { bySubject, matchTool, norm } from "../src/lib/tool-review";
import { showsActivity } from "../src/lib/work";
import { isWorkspaceMode, workspaceModeOf } from "../src/lib/workspace-mode";

const CLIENT_SRC = resolve(import.meta.dir, "..", "src");
const transpiler = new Bun.Transpiler({ loader: "ts" });

function resolveLocal(fromFile: string, spec: string): string | null {
  if (!spec.startsWith(".")) return null;
  const base = resolve(dirname(fromFile), spec);
  for (const cand of [base, `${base}.ts`, `${base}.tsx`, `${base}/index.ts`, `${base}/index.tsx`]) {
    if (existsSync(cand) && statSync(cand).isFile()) return cand;
  }
  return null;
}

function transitiveValueDeps(entryRel: string): Set<string> {
  const entry = resolve(CLIENT_SRC, entryRel);
  const visited = new Set<string>();
  const stack = [entry];
  while (stack.length) {
    const file = stack.pop() as string;
    if (visited.has(file)) continue;
    visited.add(file);
    const src = readFileSync(file, "utf8");
    for (const imp of transpiler.scanImports(src)) {
      const target = resolveLocal(file, imp.path);
      if (target && !visited.has(target)) stack.push(target);
    }
  }
  return new Set([...visited].map((f) => relative(CLIENT_SRC, f)));
}

const fakeT = ((key: string, opts?: Record<string, unknown>) =>
  opts && "defaultValue" in opts && typeof opts.defaultValue === "string" && !opts.count && !opts.h
    ? opts.defaultValue
    : opts
      ? `${key}(${Object.entries(opts)
          .map(([k, v]) => `${k}=${String(v)}`)
          .join(",")})`
      : key) as unknown as TFunction;

describe("bundle barrel detox static closure guards", () => {
  test("agent-computer drops ../browser and ../desktop barrels and api/queries", () => {
    const deps = transitiveValueDeps("lib/agent-computer.ts");
    expect(deps.has("browser/index.ts")).toBe(false);
    expect(deps.has("desktop/index.ts")).toBe(false);
    expect(deps.has("api/queries.ts")).toBe(false);
    expect(deps.has("api/types.ts")).toBe(false);
  });

  test("simple-mode drops ./work, ./no-ai, and ./ai-panel", () => {
    const deps = transitiveValueDeps("lib/simple-mode.ts");
    expect(deps.has("lib/work.ts")).toBe(false);
    expect(deps.has("lib/no-ai.ts")).toBe(false);
    expect(deps.has("lib/ai-panel.ts")).toBe(false);
  });

  test("chat-look, provider-retry, and workspace-mode are single-module value leaves", () => {
    expect([...transitiveValueDeps("lib/chat-look.ts")]).toEqual(["lib/chat-look.ts"]);
    expect([...transitiveValueDeps("lib/provider-retry.ts")]).toEqual(["lib/provider-retry.ts"]);
    expect([...transitiveValueDeps("lib/workspace-mode.ts")]).toEqual(["lib/workspace-mode.ts"]);
  });

  test("consultations and pins import direct leaves instead of ./work and ./consultations", () => {
    const consultDeps = transitiveValueDeps("lib/consultations.ts");
    expect(consultDeps.has("lib/work.ts")).toBe(false);
    expect(consultDeps.has("lib/format.ts")).toBe(true);

    const pinDeps = transitiveValueDeps("lib/pins.ts");
    expect(pinDeps.has("lib/consultations.ts")).toBe(false);
    expect(pinDeps.has("lib/work.ts")).toBe(false);
    expect(pinDeps.has("lib/markdown.ts")).toBe(true);
  });

  test("right-hand, no-ai, brain, and agent-setup break cycles and drop heavy barrels", () => {
    const rhDeps = transitiveValueDeps("lib/right-hand.ts");
    expect(rhDeps.has("lib/team-plan.ts")).toBe(false);
    expect(rhDeps.has("lib/errors.ts")).toBe(false);
    expect(rhDeps.has("lib/no-ai.ts")).toBe(false);

    const noAiDirect = transpiler
      .scanImports(readFileSync(resolve(CLIENT_SRC, "lib/no-ai.ts"), "utf8"))
      .map((i) => i.path);
    expect(noAiDirect).not.toContain("./right-hand");
    expect(noAiDirect).toContain("./right-hand-id");

    const brainDeps = transitiveValueDeps("lib/brain.ts");
    expect(brainDeps.has("lib/no-ai.ts")).toBe(false);
    expect(brainDeps.has("lib/plans.ts")).toBe(true);

    const setupDeps = transitiveValueDeps("lib/agent-setup.ts");
    expect(setupDeps.has("lib/no-ai.ts")).toBe(false);
    expect(setupDeps.has("lib/plans.ts")).toBe(true);
  });

  test("no-ai re-exports the exact same plan helpers moved into plans.ts", () => {
    expect(noAiPlanLabel).toBe(planLabel);
    expect(noAiPlanOfAccount).toBe(planOfAccount);
    expect(noAiKindOf).toBe(kindOf);
    expect(noAiPlanOfKind).toBe(planOfKind);
    expect(NO_AI_PLAN_BRAIN).toBe(PLAN_BRAIN);
  });
});

describe("inlined helper parity", () => {
  test("workspace-mode matches WORKSPACE_MODES exactly", () => {
    for (const mode of WORKSPACE_MODES) {
      expect(isWorkspaceMode(mode)).toBe(true);
      expect(workspaceModeOf({ mode })).toBe(mode);
    }
    for (const bad of ["", "enterprise", null, undefined, 42, {}]) {
      expect(isWorkspaceMode(bad)).toBe(false);
    }
    expect(workspaceModeOf({ mode: "unknown" as never })).toBe("team");
  });

  test("agent-computer handoff expiry and desktop surface match browser/desktop predicates", () => {
    const now = Date.parse("2026-12-27T12:00:00.000Z");
    const pendingLive = {
      id: "h1",
      runId: "r1",
      machineId: "m1",
      agentId: "a1",
      kind: "ask" as const,
      status: "pending" as const,
      instructions: "Log in",
      note: null,
      requestedForUserId: "u1",
      controllerUserId: null,
      createdAt: "2026-12-27T11:55:00.000Z",
      expiresAt: "2026-12-27T12:05:00.000Z",
      resolvedAt: null,
      screen: "browser" as const,
    };
    const pendingExpired = { ...pendingLive, expiresAt: "2026-12-27T11:59:00.000Z" };
    const activeBrowser = {
      ...pendingLive,
      status: "active" as const,
      controllerUserId: "u1",
    };
    const baseFacts = {
      edition: "selfhost" as const,
      held: false,
      setup: null,
      machine: { name: "Mac", online: true, standby: false, lastSeenAt: null, paused: null, desktopUse: undefined },
      desktop: { available: true, reason: null, canControl: true, handoff: activeBrowser },
      browser: true,
      browserGranted: true,
      handoff: null,
      userId: "u1",
      working: false,
    };

    expect(isWaitingHandoff(pendingLive, now)).toBe(true);
    expect(entryState({ ...baseFacts, handoff: pendingLive }, now).kind).toBe("needsYou");
    expect(
      liveSubLine(fakeT, { ...baseFacts, handoff: pendingLive }, { name: "Ada", person: () => "U", nowMs: now }),
    ).toBe("browser.watch.live");

    expect(isWaitingHandoff(pendingExpired, now)).toBe(false);
    expect(entryState({ ...baseFacts, handoff: pendingExpired }, now).kind).toBe("available");

    expect(drivesOnDesktop(activeBrowser, baseFacts.desktop)).toBe(true);
    expect(surfaceOf({ ...baseFacts, handoff: activeBrowser })).toBe("screen");

    const cannotDrive = { ...baseFacts.desktop, canControl: false };
    expect(drivesOnDesktop(activeBrowser, cannotDrive)).toBe(false);
    expect(surfaceOf({ ...baseFacts, desktop: cannotDrive, handoff: activeBrowser })).toBe("page");
  });

  test("chat-look firstUnreadId matches timeline landedAfter including UUIDv7 posted-after-placed", () => {
    const lastRead = "2026-12-27T12:00:00.000Z";
    const lastReadMs = Date.parse(lastRead);
    // UUIDv7 timestamp encoded in first 48 bits (12 hex chars: 8 + 4) for lastReadMs + 5000
    const postedHex = (lastReadMs + 5000).toString(16).padStart(12, "0");
    const latePostedId = `${postedHex.slice(0, 8)}-${postedHex.slice(8, 12)}-7000-8000-000000000001`;
    const placedEarlier = new Date(lastReadMs - 60_000).toISOString();
    const msg = {
      id: latePostedId,
      author: { type: "agent" as const, id: "a1", name: "Ada" },
      createdAt: placedEarlier,
    };
    expect(landedAfter(msg, lastReadMs)).toBe(true);
    expect(firstUnreadId([msg], lastRead, "u1")).toBe(latePostedId);
  });

  test("right-hand welcomeOpen and firstTaskOpen respect chronological order and failed sends", () => {
    const greet = {
      id: "m1",
      createdAt: "2026-12-27T10:00:00.000Z",
      author: { type: "agent" as const, id: "rh", name: "Doug" },
      body: "Welcome",
      meta: { bodyCode: "welcome_member" },
    };
    const failedReply = {
      id: "m2",
      createdAt: "2026-12-27T10:01:00.000Z",
      author: { type: "person" as const, id: "u1", name: "Ana" },
      body: "Hi",
      local: "failed" as const,
    };
    const realReply = {
      id: "m3",
      createdAt: "2026-12-27T10:02:00.000Z",
      author: { type: "person" as const, id: "u1", name: "Ana" },
      body: "Hi again",
    };
    expect(welcomeOpen([greet, failedReply], true)).toBe(true);
    expect(welcomeOpen([realReply, greet], true)).toBe(false);

    const ask = {
      id: "a1",
      createdAt: "2026-12-27T10:00:00.000Z",
      author: { type: "agent" as const, id: "rh", name: "Doug" },
      body: "First task?",
      meta: { bodyCode: "first_task_ask", replyChips: { choices: ["A"] } },
    };
    expect(firstTaskOpen([ask, failedReply])).toBe(true);
    expect(firstTaskOpen([realReply, ask])).toBe(false);
  });

  test("provider-retry matches long-work workDuration and simple-mode matches work/ai-panel", () => {
    const now = 10_000_000;
    for (const mins of [1, 5, 60, 80, 120]) {
      const retry = { attempt: 2, since: now - mins * 60_000, at: now, delayMs: null };
      expect(retryWords(fakeT, retry, now)).toContain(workDuration(fakeT, mins * 60_000));
    }

    for (const org of [{ showActivity: true }, { showActivity: false }, {}, null, undefined]) {
      expect(calmChat(org)).toBe(!showsActivity(org));
    }

    const acc = { id: "a1", kind: "claude_code" as const, provider: null, label: "Claude", plan: "max", email: null };
    expect(brainAccount({ brain: "claude_code", account: "a1", accounts: [acc as never] }, fakeT)?.name).toBe(
      accountCardTitle(acc),
    );
  });
});

describe("runtime hot paths, queries, timers & leak guards", () => {
  test("mcp-app-shim compiles cleanly, filters layout attributes, debounces mutations, and guards getAnimations", () => {
    const body = MCP_APP_SHIM.replace(/^<script>/, "").replace(/<\/script>$/, "");
    expect(() => new Function(body)).not.toThrow();
    expect(MCP_APP_SHIM).toContain('attributeFilter:["style","class","hidden","open"]');
    expect(MCP_APP_SHIM).toContain('typeof document.getAnimations!=="function"');
    expect(MCP_APP_SHIM).toContain('was!=="max-content"');
    expect(MCP_APP_SHIM).toContain("mutTimer");
  });

  test("bot-state subscribeAgent wakes only listeners for the finished agent while keeping subscribe compatible", () => {
    const tracker = createFinishTracker(4000);
    const hits = new Map<string, number>();
    let globalHits = 0;
    const unsubs: (() => void)[] = [];
    for (let i = 0; i < 50; i++) {
      const id = `agent-${i}`;
      hits.set(id, 0);
      unsubs.push(
        tracker.subscribeAgent(id, () => {
          hits.set(id, (hits.get(id) ?? 0) + 1);
        }),
      );
    }
    const stopGlobal = tracker.subscribe(() => {
      globalHits++;
    });

    tracker.markFinished("agent-7", 1000);
    expect(hits.get("agent-7")).toBe(1);
    expect(globalHits).toBe(1);
    let otherHits = 0;
    for (const [id, count] of hits) {
      if (id !== "agent-7") otherHits += count;
    }
    expect(otherHits).toBe(0);

    // Unsubscribe cleans up and stops future notifications
    unsubs[7]?.();
    tracker.markFinished("agent-7", 2000);
    expect(hits.get("agent-7")).toBe(1);
    expect(globalHits).toBe(2);

    // reset notifies remaining subscribers
    tracker.reset();
    expect(hits.get("agent-0")).toBe(1);
    expect(globalHits).toBe(3);

    for (const u of unsubs) u();
    stopGlobal();
  });

  test("opening-preview cached Intl.NumberFormat matches locale output", () => {
    for (const locale of ["pt-BR", "en", "de"]) {
      const expectedFmt = new Intl.NumberFormat(locale, { maximumFractionDigits: 2 });
      for (const ms of [0, -0, 500, 1250, 2345, 10_000, 123_456]) {
        expect(formatOpeningSeconds(ms, locale)).toBe(`${expectedFmt.format(ms / 1000 || 0)} s`);
      }
    }
  });

  test("issue-cache batches multi-list updates and updates single-issue cache in O(1) without phantom entries", () => {
    const mk = (n: number, over: Partial<Issue> = {}): Issue =>
      ({
        id: `i-${n}`,
        number: n,
        title: `Task ${n}`,
        description: "",
        status: "todo",
        columnId: "c1",
        boardRank: n,
        priority: "normal",
        project: { id: "p1", name: "P1", color: "sky", archived: false },
        assignees: [],
        labels: [],
        dueDate: null,
        criteria: [],
        createdBy: { type: "person", id: "u1" },
        source: { type: "manual" },
        channelId: null,
        audience: { mode: "everyone", userIds: [], channelId: null },
        parentIssueId: null,
        pullRequests: [],
        githubUrl: null,
        artifacts: [],
        work: null,
        blocked: null,
        backgroundWork: null,
        conversation: null,
        createdAt: "2026-12-10T10:00:00.000Z",
        updatedAt: "2026-12-10T10:00:00.000Z",
        ...over,
      }) as Issue;

    const qc = new QueryClient();
    const issue1 = mk(1, { subIssues: [{ id: "sub-1" } as never] });
    qc.setQueryData(keys.issueList("o1", ""), [issue1]);
    qc.setQueryData(keys.issueList("o1", "", "p1"), [issue1]);
    qc.setQueryData(keys.issue("o1", 1), issue1);

    let batchFlushes = 0;
    let observerHits = 0;
    notifyManager.setScheduler((cb) => cb());
    notifyManager.setBatchNotifyFunction((cb) => {
      batchFlushes++;
      cb();
    });
    const obsA = new QueryObserver(qc, { queryKey: keys.issueList("o1", ""), enabled: false });
    const obsB = new QueryObserver(qc, { queryKey: keys.issueList("o1", "", "p1"), enabled: false });
    const unsubA = obsA.subscribe(
      notifyManager.batchCalls(() => {
        observerHits++;
      }),
    );
    const unsubB = obsB.subscribe(
      notifyManager.batchCalls(() => {
        observerHits++;
      }),
    );
    try {
      batchFlushes = 0;
      observerHits = 0;
      writeIssueIntoLists(qc, "o1", mk(1, { title: "Updated" }));
      // Both list observers flush together inside a single notifyManager.batch call.
      expect(batchFlushes).toBe(1);
      expect(observerHits).toBe(2);
      expect(qc.getQueryData<Issue[]>(keys.issueList("o1", ""))?.[0]?.title).toBe("Updated");
      expect(qc.getQueryData<Issue[]>(keys.issueList("o1", "", "p1"))?.[0]?.title).toBe("Updated");

      batchFlushes = 0;
      observerHits = 0;
      dropIssueFromLists(qc, "o1", "i-1");
      expect(batchFlushes).toBe(1);
      expect(observerHits).toBe(2);
      expect(qc.getQueryData<Issue[]>(keys.issueList("o1", ""))).toEqual([]);
      expect(qc.getQueryData<Issue[]>(keys.issueList("o1", "", "p1"))).toEqual([]);
    } finally {
      notifyManager.setScheduler((cb) => setTimeout(cb, 0));
      notifyManager.setBatchNotifyFunction((cb) => cb());
      unsubA();
      unsubB();
    }

    // writeIssueToOne merges fields onto cached detail and skips uncached/mismatched entries without creating them.
    writeIssueToOne(qc, "o1", mk(1, { title: "Merged" }));
    const detail = qc.getQueryData<Issue>(keys.issue("o1", 1));
    expect(detail?.title).toBe("Merged");
    expect(detail?.subIssues).toEqual([{ id: "sub-1" } as never]);

    // Mismatched id leaves cache untouched
    writeIssueToOne(qc, "o1", mk(1, { id: "other-id", title: "Wrong" }));
    expect(qc.getQueryData<Issue>(keys.issue("o1", 1))?.title).toBe("Merged");

    // Uncached issue number creates no phantom cache query
    writeIssueToOne(qc, "o1", mk(999, { title: "Uncached" }));
    expect(qc.getQueryCache().find({ queryKey: keys.issue("o1", 999) })).toBeUndefined();
  });

  test("search-recovery sleepAbortable clears timer immediately on abort and never fires after pre-abort", async () => {
    const preAborted = new AbortController();
    preAborted.abort();
    await sleepAbortable(60_000, preAborted.signal);

    const ctrl = new AbortController();
    let cleared = 0;
    const origClear = globalThis.clearTimeout;
    globalThis.clearTimeout = ((id: ReturnType<typeof setTimeout>) => {
      cleared++;
      return origClear(id);
    }) as typeof clearTimeout;
    try {
      const p = sleepAbortable(60_000, ctrl.signal);
      ctrl.abort();
      await p;
      expect(cleared).toBeGreaterThanOrEqual(1);
    } finally {
      globalThis.clearTimeout = origClear;
    }

    // Pre-aborted findSearchAlternative makes 0 RPC calls
    let calls = 0;
    const res = await findSearchAlternative(
      {
        query: async () => {
          calls++;
          return [];
        },
      },
      "org",
      "hello",
      [{ op: "has", value: "file" }],
      "relevance",
      preAborted.signal,
    );
    expect(calls).toBe(0);
    expect(res).toBeNull();
  });

  test("no-ai catchUp clears its timeout timer when reads settle before the deadline", async () => {
    let cleared = 0;
    const origClear = globalThis.clearTimeout;
    globalThis.clearTimeout = ((id: ReturnType<typeof setTimeout>) => {
      cleared++;
      return origClear(id);
    }) as typeof clearTimeout;
    try {
      await catchUp([Promise.resolve("ok")], 60_000);
      expect(cleared).toBeGreaterThanOrEqual(1);
    } finally {
      globalThis.clearTimeout = origClear;
    }
  });

  test("channel-refs fast paths and 4-bucket channelOptions match exact sorting rules", () => {
    expect(splitChannelRefs("")).toEqual([]);
    expect(splitChannelRefs("plain message without refs")).toEqual([{ text: "plain message without refs" }]);
    expect(splitChannelRefs("see #Eng and #ops!")).toEqual([
      { text: "see " },
      { text: "#Eng", name: "eng" },
      { text: " and " },
      { text: "#ops", name: "ops" },
      { text: "!" },
    ]);

    const refs = { eng: "c1", ops: "c2" };
    expect(channelRefsOf({ channelRefs: refs })).toBe(refs);
    expect(channelRefsOf({ channelRefs: { eng: 123 } })).toEqual({});
    expect(channelRefsOf({ channelRefs: ["a"] })).toEqual({});
    expect(channelRefsOf(null)).toEqual({});

    const list = [
      { name: "12345", isMember: true },
      { name: "z-dev", isMember: false },
      { name: "a-dev", isMember: true },
      { name: "dev-z", isMember: false },
      { name: "dev-b", isMember: true },
      { name: "dev-a", isMember: true },
      { name: "dev-c", isMember: false },
    ];
    expect(channelOptions("dev", list, 10).map((c) => c.name)).toEqual([
      "dev-a",
      "dev-b",
      "dev-c",
      "dev-z",
      "a-dev",
      "z-dev",
    ]);
    expect(channelOptions("dev", list, 3).map((c) => c.name)).toEqual(["dev-a", "dev-b", "dev-c"]);
  });

  test("dm-tabs fast paths and single-pass numeric scan handle all tab combinations", () => {
    const at = (m: number) => new Date(Date.UTC(2026, 11, 27, 10, m)).toISOString();
    const talk = (channelId: string, m: number | null, unread = 0): DmTabSummary => ({
      channelId,
      unread,
      lastMessage: m === null ? null : { id: channelId, body: "hi", createdAt: at(m), authorType: "agent" },
    });
    const mkDm = (own: DmTabSummary, tabs?: DmTabSummary[]): DirectMessage => ({
      ...own,
      with: { type: "agent", id: "a1", name: "Ada", handle: "ada" },
      ...(tabs ? { tabs } : {}),
    });

    const single = mkDm(talk("main", 5, 1));
    expect(frontOf(single)).toBe(single);
    expect(unreadOf(single)).toBe(1);
    expect(unreadChannelsOf(single)).toEqual(["main"]);

    const multi = mkDm(talk("main", 9, 0), [talk("t1", 2, 1), talk("t2", 7, 3), talk("t3", 12, 0)]);
    expect(frontOf(multi).channelId).toBe("t2");
    expect(unreadOf(multi)).toBe(4);
    expect(unreadChannelsOf(multi)).toEqual(["t1", "t2"]);

    const allRead = mkDm(talk("main", 3, 0), [talk("t1", 8, 0), talk("t2", 5, 0)]);
    expect(frontOf(allRead).channelId).toBe("t1");
    expect(unreadChannelsOf(allRead)).toEqual([]);

    const tabs: DmTab[] = [
      { id: "a", startedAt: at(0), name: null, title: null, used: true, lastAt: at(3) },
      { id: "b", startedAt: at(0), name: null, title: null, used: true, lastAt: null },
      { id: "c", startedAt: at(0), name: null, title: null, used: true, lastAt: at(9) },
      { id: "d", startedAt: at(0), name: null, title: null, used: true, lastAt: at(5) },
    ];
    expect(latestTab(tabs)?.id).toBe("c");
    expect(latestTab([])).toBeUndefined();
  });

  test("preview-wait exports bounded key cap and preserves timeout predicate", () => {
    expect(PREVIEW_WAIT_MAX_KEYS).toBe(256);
    expect(previewGivesWay({ failed: false, waiting: true, waitedMs: 6999 })).toBe(false);
    expect(previewGivesWay({ failed: false, waiting: true, waitedMs: 7000 })).toBe(true);
  });

  test("tool-review norm fast-path, matchTool query cache, and bySubject ordering", () => {
    expect(norm("Orçamento ÁÉÍÓÚ")).toBe("orcamento aeiou");
    expect(norm("Plain_ASCII-123")).toBe("plain_ascii-123");

    const tool = { label: "Ver orçamento da campanha", name: "campaign_budget_get" };
    expect(matchTool(tool, "")).toEqual({ ok: true, tech: false });
    expect(matchTool(tool, "orcamento")).toEqual({ ok: true, tech: false });
    expect(matchTool(tool, "orcamento")).toEqual({ ok: true, tech: false });
    expect(matchTool(tool, "budget get")).toEqual({ ok: true, tech: true });
    expect(matchTool(tool, "not-here")).toEqual({ ok: false, tech: false });

    const groups = bySubject(fakeT, [
      { subject: "other", id: 1 },
      { subject: "zeta", id: 2 },
      { subject: "alpha", id: 3 },
      { subject: "alpha", id: 4 },
    ]);
    expect(groups.map((g) => g.subject)).toEqual(["alpha", "zeta", "other"]);
    expect(groups[0]?.tools.map((x) => x.id)).toEqual([3, 4]);
  });

  test("signature-pad addPoint squared distance and hasSignature early-exit match inkLength exactly", () => {
    const stroke: PadPoint[] = [{ x: 0, y: 0 }];
    expect(addPoint(stroke, { x: 0.5, y: 0.5 })).toBe(false); // hypot = 0.707 < 0.8
    expect(addPoint(stroke, { x: 0.8, y: 0 })).toBe(true); // hypot = 0.8 >= 0.8

    const cases: PadPoint[][][] = [
      [],
      [[{ x: 1, y: 1 }]],
      [
        [
          { x: 0, y: 0 },
          { x: 23.9, y: 0 },
        ],
      ],
      [
        [
          { x: 0, y: 0 },
          { x: 24, y: 0 },
        ],
      ],
      [
        [
          { x: 0, y: 0 },
          { x: 12, y: 0 },
        ],
        [
          { x: 0, y: 0 },
          { x: 0, y: 12 },
        ],
      ],
      [Array.from({ length: 1500 }, (_, i) => ({ x: i * 1.5, y: Math.sin(i * 0.1) * 20 }))],
    ];
    for (const strokes of cases) {
      expect(hasSignature(strokes)).toBe(inkLength(strokes) >= 24);
    }
  });
});
