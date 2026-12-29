import { afterAll, afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
// @ts-expect-error: @babel/core ships no types (brought by the React compiler build pipeline)
import { transformSync } from "@babel/core";
import { domWindow, setupDom } from "@dougbot/ui/testing/dom";

const requireFromWeb = createRequire(import.meta.url);
const reactCompilerPlugin = requireFromWeb("babel-plugin-react-compiler");

// Restore Bun's native Error.prepareStackTrace after Babel runs so subsequent test files stay unaffected.
const runtimeStack = { prepare: Error.prepareStackTrace, limit: Error.stackTraceLimit };
afterAll(() => {
  Error.prepareStackTrace = runtimeStack.prepare;
  Error.stackTraceLimit = runtimeStack.limit;
});

setupDom();

import type { LiveRun, PortalPipelineEntry, TeamPlan } from "@dougbot/client";
import { pipelineSteps } from "@dougbot/client/lib/portal";
import { watchSight } from "@dougbot/ui";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render } from "@testing-library/react";
import { createRef } from "react";
import { I18nextProvider } from "react-i18next";
import { ApiProvider } from "@/api/context";
import { DatePill, type DatePillHandle } from "@/components/DatePill";
import { WindowButtons } from "@/components/DesktopWindow";
import { groupOversightRows } from "@/components/governance/InventoryTab";
import { useStepText } from "@/components/LoadingPrimitives";
import { useElapsedNow } from "@/components/missions/MissionBits";
import { OrgProvider } from "@/components/org-context";
import { LabelsDialog } from "@/components/portal/PlanLegend";
import { clientChannelIcon, clientStageCounts, indexChannelIcons } from "@/components/portal/PortalHome";
import { TeamMapDialog } from "@/components/TeamPlan";
import { RunPeek } from "@/components/tasks/RunPeek";
import { createI18n } from "@/i18n";
import { dayAtTop } from "@/lib/date-pill";
import { leaveAnimated } from "@/lib/leave";
import { useRightPaneWidth } from "@/lib/right-pane-width";
import { useSidebarWidth } from "@/lib/sidebar-width";
import { RealtimeProvider } from "@/realtime/context";
import { createFakeApi, seedState } from "./fake-api";
import { fakeSockets } from "./fake-socket";

const WEB_ROOT = join(import.meta.dir, "..");

afterEach(() => {
  cleanup();
  document.documentElement.removeAttribute("data-maximized");
  for (const ghost of document.body.querySelectorAll("[data-leaving]")) ghost.remove();
});

describe("dayAtTop O(log D) binary search", () => {
  const buildList = (tops: [string | undefined, number][], listTop = 100) => {
    let rectCalls = 0;
    const list = document.createElement("section");
    list.getBoundingClientRect = () => {
      rectCalls += 1;
      return { top: listTop } as DOMRect;
    };
    for (const [day, top] of tops) {
      const divider = document.createElement("div");
      if (day !== undefined) divider.dataset.day = day;
      else divider.setAttribute("data-day", "");
      divider.getBoundingClientRect = () => {
        rectCalls += 1;
        return { top } as DOMRect;
      };
      list.append(divider);
    }
    return { list, getCalls: () => rectCalls };
  };

  test("matches linear semantics across all boundary positions and calls getBoundingClientRect in O(log D)", () => {
    const count = 512;
    const tops: [string, number][] = Array.from({ length: count }, (_, i) => [`day-${i}`, -2000 + i * 10]);
    // Edge at 100 (+1 => 101): last i with -2000 + 10*i <= 101 is i = 210 (top = 100).
    const { list, getCalls } = buildList(tops, 100);
    expect(dayAtTop(list)).toBe("day-210");
    // 1 call for list + at most ceil(log2(512)) + 1 = 10 calls for dividers => <= 12 total vs 213 linear.
    expect(getCalls()).toBeLessThanOrEqual(12);

    // Last divider at or above edge: linear would scan all 512 dividers; binary search takes <= 11 calls.
    const allAbove = buildList(
      Array.from({ length: count }, (_, i) => [`day-${i}`, -6000 + i * 10]),
      100,
    );
    expect(dayAtTop(allAbove.list)).toBe("day-511");
    expect(allAbove.getCalls()).toBeLessThanOrEqual(12);

    // Above first divider => null without scanning everything.
    const allBelow = buildList(
      Array.from({ length: count }, (_, i) => [`day-${i}`, 200 + i * 10]),
      100,
    );
    expect(dayAtTop(allBelow.list)).toBeNull();
    expect(allBelow.getCalls()).toBeLessThanOrEqual(12);

    // Empty list returns null with 0 getBoundingClientRect calls.
    const empty = buildList([], 100);
    expect(dayAtTop(empty.list)).toBeNull();
    expect(empty.getCalls()).toBe(0);
  });

  test("benchmarks O(log D) binary search vs O(D) linear scan on 1000 day dividers", () => {
    const count = 1000;
    const tops: [string, number][] = Array.from({ length: count }, (_, i) => [`day-${i}`, -10_000 + i * 10]);
    const { list, getCalls } = buildList(tops, 0);
    const linear = (el: HTMLElement) => {
      const edge = el.getBoundingClientRect().top;
      let day: string | null = null;
      for (const divider of el.querySelectorAll<HTMLElement>("[data-day]")) {
        if (divider.getBoundingClientRect().top > edge + 1) return day;
        day = divider.dataset.day ?? day;
      }
      return day;
    };

    const beforeCalls = getCalls();
    expect(dayAtTop(list)).toBe("day-999");
    const binaryReads = getCalls() - beforeCalls;

    const beforeLinear = getCalls();
    expect(linear(list)).toBe("day-999");
    const linearReads = getCalls() - beforeLinear;

    expect(binaryReads).toBeLessThanOrEqual(12);
    expect(linearReads).toBe(1001);
    expect(linearReads / binaryReads).toBeGreaterThan(80);
  });
});

describe("DatePill rAF coalescing and unmount cancellation", () => {
  test("coalesces 25 poke() calls in one frame into a single DOM read and cancels on unmount", () => {
    const i18n = createI18n("en");
    const queued: FrameRequestCallback[] = [];
    const canceled: number[] = [];
    const rafSpy = spyOn(globalThis, "requestAnimationFrame").mockImplementation((cb: FrameRequestCallback) => {
      queued.push(cb);
      return queued.length;
    });
    const cafSpy = spyOn(globalThis, "cancelAnimationFrame").mockImplementation((id: number) => {
      canceled.push(id);
    });
    try {
      const scrollerEl = document.createElement("section");
      let rectReads = 0;
      scrollerEl.getBoundingClientRect = () => {
        rectReads += 1;
        return { top: 100 } as DOMRect;
      };
      const div = document.createElement("div");
      div.dataset.day = "2026-12-20";
      div.getBoundingClientRect = () => {
        rectReads += 1;
        return { top: 20 } as DOMRect;
      };
      scrollerEl.append(div);

      const scroller = { current: scrollerEl };
      const pillRef = createRef<DatePillHandle>();
      const view = render(
        <I18nextProvider i18n={i18n}>
          <DatePill scroller={scroller} ref={pillRef} />
        </I18nextProvider>,
      );

      for (let i = 0; i < 25; i++) pillRef.current?.poke();
      expect(queued).toHaveLength(1);
      expect(rectReads).toBe(0);

      act(() => {
        queued[0]?.(16);
      });
      expect(rectReads).toBe(2);
      expect(view.container.querySelector(".channel__date")?.hasAttribute("data-shown")).toBe(true);

      // Queue another frame and unmount before it runs: must cancel the pending rAF.
      pillRef.current?.poke();
      expect(queued).toHaveLength(2);
      view.unmount();
      expect(canceled).toContain(2);
    } finally {
      rafSpy.mockRestore();
      cafSpy.mockRestore();
    }
  });
});

describe("PortalHome & InventoryTab O(N) indexing", () => {
  test("indexChannelIcons + clientChannelIcon preserves first-match precedence in O(1)", () => {
    const channels = [
      { name: "Orla Cafe", icon: "icon-name-first" },
      { name: "orla-cafe", icon: "icon-slug-second" },
      { name: "acme", icon: "icon-acme" },
      { name: "no-icon", icon: null },
    ];
    const index = indexChannelIcons(channels);
    expect(clientChannelIcon(index, "orla-cafe", "Orla Cafe")).toBe("icon-name-first");
    expect(clientChannelIcon(index, "acme", "Acme")).toBe("icon-acme");
    expect(clientChannelIcon(index, "no-icon", "No Icon")).toBeUndefined();

    // Benchmark indexed vs naive O(C * K) across 400 clients x 400 channels.
    const bigChannels = Array.from({ length: 400 }, (_, i) => ({
      name: `client-${i}`,
      icon: `https://cdn.example/c-${i}.png`,
    }));
    const bigClients = Array.from({ length: 400 }, (_, i) => ({
      client: `client-${i}`,
      name: `Client ${i}`,
    }));

    const t0 = performance.now();
    const map = indexChannelIcons(bigChannels);
    let indexedHits = 0;
    for (const c of bigClients) if (clientChannelIcon(map, c.client, c.name)) indexedHits += 1;
    const indexedMs = performance.now() - t0;

    const t1 = performance.now();
    let naiveHits = 0;
    for (const c of bigClients) {
      const icon = bigChannels.find(
        (ch) => ch.icon && [c.client, c.name.toLowerCase()].includes(ch.name.toLowerCase()),
      )?.icon;
      if (icon) naiveHits += 1;
    }
    const naiveMs = performance.now() - t1;

    expect(indexedHits).toBe(400);
    expect(naiveHits).toBe(400);
    expect(indexedMs).toBeLessThan(naiveMs + 5);
  });

  test("clientStageCounts matches 6x pipelineSteps lookups in a single pass", () => {
    const stages: PortalPipelineEntry["stage"][] = ["approved", "scheduled", "approval", "adjusting", "todo", "doing"];
    const entries: PortalPipelineEntry[] = Array.from({ length: 120 }, (_, i) => ({
      id: `e-${i}`,
      kind: "card",
      client: "acme",
      title: `Post ${i}`,
      type: "reel",
      stage: stages[i % stages.length] ?? "todo",
      members: [],
      produceOn: null,
      postOn: null,
      late: false,
      note: null,
      noteAt: null,
      file: null,
      picture: null,
      link: null,
      updatedAt: 1000 + i,
    }));

    const fast = clientStageCounts(entries);
    const slowCount = (stage: PortalPipelineEntry["stage"]) =>
      pipelineSteps(entries).find((s) => s.stage === stage)?.count ?? 0;
    expect(fast).toEqual({
      approved: slowCount("approved") + slowCount("scheduled"),
      waiting: slowCount("approval"),
      adjusting: slowCount("adjusting"),
      making: slowCount("todo") + slowCount("doing"),
    });
  });

  test("groupOversightRows groups 2000 rows across 200 agents in O(A + R)", () => {
    const agents = Array.from({ length: 200 }, (_, i) => ({ agentId: `a-${i}` }));
    const rows = Array.from({ length: 2000 }, (_, i) => ({
      agentId: `a-${i % 200}`,
      sensitive: (i % 5) + 1,
      decidedByPerson: i % 3,
    }));

    const grouped = groupOversightRows(rows);
    expect(grouped.size).toBe(200);
    for (const a of agents) {
      const bucket = grouped.get(a.agentId) ?? [];
      const expected = rows.filter((r) => r.agentId === a.agentId);
      expect(bucket.length).toBe(expected.length);
    }
  });
});

describe("RunPeek closed popover guard", () => {
  test("does not invoke stepOf on 1 Hz now ticks while closed", () => {
    const i18n = createI18n("en");
    const state = seedState();
    const api = createFakeApi(state);
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const org = state.me?.organizations[0];
    if (!org || !state.me) throw new Error("missing seeded org");

    const runs: LiveRun[] = [
      {
        runId: "00000000-0000-4000-8000-000000000111",
        agentId: "a-1",
        channelId: "c-1",
        startedAt: Date.now() - 5000,
      } as LiveRun,
    ];
    const stepOf = mock(() => "Working...");
    const nameOf = mock(() => "Ada");

    const sockets = fakeSockets();
    const wrap = (now: number) => (
      <QueryClientProvider client={qc}>
        <ApiProvider client={api}>
          <OrgProvider org={org} me={state.me as NonNullable<typeof state.me>}>
            <RealtimeProvider orgId={org.id} createSocket={sockets.factory}>
              <I18nextProvider i18n={i18n}>
                <RunPeek runs={runs} nameOf={nameOf} stepOf={stepOf} now={now} />
              </I18nextProvider>
            </RealtimeProvider>
          </OrgProvider>
        </ApiProvider>
      </QueryClientProvider>
    );

    const view = render(wrap(10_000));
    view.rerender(wrap(11_000));
    view.rerender(wrap(12_000));
    view.rerender(wrap(13_000));

    expect(stepOf).not.toHaveBeenCalled();
    expect(nameOf).not.toHaveBeenCalled();
    qc.clear();
  });

  test("TeamMapDialog and LabelsDialog skip mounting inner body hooks/DOM while closed", () => {
    const i18n = createI18n("en");
    const state = seedState();
    const api = createFakeApi(state);
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const org = state.me?.organizations[0];
    if (!org || !state.me) throw new Error("missing seeded org");

    const plan: TeamPlan = {
      lead: "Team",
      agents: [],
      newChannels: [],
      skills: [],
      weekly: null,
      approvals: "",
      invite: [],
    };

    const wrap = (open: boolean) => (
      <QueryClientProvider client={qc}>
        <ApiProvider client={api}>
          <OrgProvider org={org} me={state.me as NonNullable<typeof state.me>}>
            <I18nextProvider i18n={i18n}>
              <TeamMapDialog plan={plan} open={open} onClose={() => {}} />
              <LabelsDialog open={open} labels={[{ id: "lbl-1", name: "Launch", color: "green" }]} onClose={() => {}} />
            </I18nextProvider>
          </OrgProvider>
        </ApiProvider>
      </QueryClientProvider>
    );

    const view = render(wrap(false));
    expect(document.querySelector(".tp-map")).toBeNull();
    expect(document.querySelector(".plan-labels")).toBeNull();

    view.rerender(wrap(true));
    expect(document.querySelector(".tp-map")).not.toBeNull();
    expect(document.querySelector(".plan-labels")).not.toBeNull();
    qc.clear();
  });
});

describe("rAF-throttled window.resize listeners", () => {
  test("coalesces burst resize events for sidebar-width, right-pane-width, and DesktopWindow", () => {
    const i18n = createI18n("en");
    const queued: FrameRequestCallback[] = [];
    const canceled: number[] = [];
    const rafSpy = spyOn(globalThis, "requestAnimationFrame").mockImplementation((cb: FrameRequestCallback) => {
      queued.push(cb);
      return queued.length;
    });
    const cafSpy = spyOn(globalThis, "cancelAnimationFrame").mockImplementation((id: number) => {
      canceled.push(id);
    });

    function Probe() {
      const side = useSidebarWidth("lab");
      const right = useRightPaneWidth("side");
      return (
        <div>
          <span data-testid="widths">
            {side}:{String(right)}
          </span>
          <WindowButtons />
        </div>
      );
    }

    try {
      const view = render(
        <I18nextProvider i18n={i18n}>
          <Probe />
        </I18nextProvider>,
      );

      for (let i = 0; i < 20; i++) window.dispatchEvent(new Event("resize"));
      // 3 distinct subscribers (sidebar, right pane, WindowButtons) => 3 rAFs total instead of 60 sync callbacks.
      expect(queued.length).toBe(3);

      // Unmounting cancels all pending resize rAFs cleanly.
      view.unmount();
      expect(canceled.length).toBe(3);
    } finally {
      rafSpy.mockRestore();
      cafSpy.mockRestore();
    }
  });
});

describe("ADR 0228 visibility-aware timers", () => {
  test("useElapsedNow and useStepText pause intervals when document becomes hidden and resume on visible", () => {
    const activeTimers = new Set<number>();
    let nextId = 1;
    const setSpy = spyOn(globalThis, "setInterval").mockImplementation((() => {
      const id = nextId++;
      activeTimers.add(id);
      return id;
    }) as unknown as typeof setInterval);
    const clearSpy = spyOn(globalThis, "clearInterval").mockImplementation(((id: number) => {
      activeTimers.delete(id);
    }) as unknown as typeof clearInterval);

    let hidden = false;
    const hiddenDesc = Object.getOwnPropertyDescriptor(document, "hidden");
    Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
    const stopSight = watchSight(60_000);

    function TimerProbe() {
      const elapsed = useElapsedNow(new Date(Date.now() - 5000).toISOString(), true);
      const step = useStepText(true, ["Step 1", "Step 2"]);
      return (
        <div>
          {elapsed}:{step}
        </div>
      );
    }

    try {
      render(<TimerProbe />);
      expect(activeTimers.size).toBe(2);

      // Hide tab => both intervals must clear cleanly.
      act(() => {
        hidden = true;
        document.dispatchEvent(new Event("visibilitychange"));
      });
      expect(activeTimers.size).toBe(0);

      // Show tab again => both intervals resume cleanly.
      act(() => {
        hidden = false;
        document.dispatchEvent(new Event("visibilitychange"));
      });
      expect(activeTimers.size).toBe(2);
    } finally {
      stopSight();
      if (hiddenDesc) Object.defineProperty(document, "hidden", hiddenDesc);
      else Reflect.deleteProperty(document, "hidden");
      setSpy.mockRestore();
      clearSpy.mockRestore();
    }
  });
});

describe("leaveAnimated fast paths", () => {
  test("skips cloning under prefers-reduced-motion: reduce", () => {
    const device = domWindow().happyDOM.settings.device;
    const prev = device.prefersReducedMotion;
    device.prefersReducedMotion = "reduce";
    const panel = document.createElement("div");
    const cloneSpy = spyOn(panel, "cloneNode");
    document.body.append(panel);
    try {
      leaveAnimated([panel]);
      expect(cloneSpy).not.toHaveBeenCalled();
      expect(document.body.querySelector("[data-leaving]")).toBeNull();
    } finally {
      cloneSpy.mockRestore();
      panel.remove();
      device.prefersReducedMotion = prev;
    }
  });

  test("skips copy.querySelectorAll('*') when no descendant is scrollable", () => {
    const device = domWindow().happyDOM.settings.device;
    const prev = device.prefersReducedMotion;
    device.prefersReducedMotion = "no-preference";
    const panel = document.createElement("div");
    const child = document.createElement("div");
    panel.append(child);
    document.body.append(panel);

    let starQueriesOnCopy = 0;
    const origClone = panel.cloneNode.bind(panel);
    const cloneSpy = spyOn(panel, "cloneNode").mockImplementation((deep?: boolean) => {
      const cloned = origClone(deep) as HTMLElement;
      const origQsa = cloned.querySelectorAll.bind(cloned);
      cloned.querySelectorAll = ((sel: string) => {
        if (sel === "*") starQueriesOnCopy += 1;
        return origQsa(sel);
      }) as typeof cloned.querySelectorAll;
      return cloned;
    });
    try {
      leaveAnimated([panel]);
      expect(starQueriesOnCopy).toBe(0);
    } finally {
      cloneSpy.mockRestore();
      panel.remove();
      device.prefersReducedMotion = prev;
    }
  });
});

describe("React Compiler 0 CompileError verification", () => {
  const FIXED_FILES = [
    "src/components/UsagePauseCard.tsx",
    "src/components/TeamWeekCard.tsx",
    "src/components/AnswerField.tsx",
    "src/components/missions/MissionDialogs.tsx",
    "src/components/ai/AccountSlotsCard.tsx",
    "src/components/browser/BrowserProfiles.tsx",
    "src/components/local-apps/AppDataInspector.tsx",
    "src/components/local-apps/AppShareDialog.tsx",
    "src/pages/agent/FallbackCard.tsx",
    "src/components/invite/InviteDialogModal.tsx",
    "src/components/dev/DevHome.tsx",
    "src/components/roles/RolePermissions.tsx",
    "src/components/roles/RolePeople.tsx",
    "src/components/ai/EndpointForm.tsx",
    "src/components/ai/ChangeAiDialog.tsx",
    "src/components/governance/DataFoundationTab.tsx",
    "src/components/local-apps/LocalAppFrame.tsx",
    "src/components/DatePill.tsx",
    "src/components/portal/PortalHome.tsx",
    "src/components/governance/InventoryTab.tsx",
    "src/components/tasks/RunPeek.tsx",
    "src/components/TeamPlan.tsx",
    "src/components/portal/PlanLegend.tsx",
    "src/components/DesktopWindow.tsx",
    "src/components/missions/MissionBits.tsx",
    "src/components/WorkspaceComputer.tsx",
    "src/components/LoadingPrimitives.tsx",
  ];

  test("compiles all 27 touched TSX components with 0 CompileError/PipelineError events", () => {
    const errors: string[] = [];
    let compiled = 0;

    for (const rel of FIXED_FILES) {
      const fullPath = join(WEB_ROOT, rel);
      const code = readFileSync(fullPath, "utf8");
      let fileSuccess = 0;
      transformSync(code, {
        filename: fullPath,
        parserOpts: { plugins: ["typescript", "jsx"] },
        plugins: [
          [
            reactCompilerPlugin,
            {
              logger: {
                logEvent(_fn: string, ev: { kind: string; detail?: { reason?: string } }) {
                  if (ev.kind === "CompileSuccess") fileSuccess += 1;
                  if (ev.kind === "CompileError" || ev.kind === "PipelineError") {
                    errors.push(`${rel}: ${ev.detail?.reason ?? ev.kind}`);
                  }
                },
              },
            },
          ],
        ],
        configFile: false,
        babelrc: false,
      });
      expect(fileSuccess).toBeGreaterThan(0);
      compiled += fileSuccess;
    }

    expect(errors).toEqual([]);
    expect(compiled).toBeGreaterThanOrEqual(116);
  });
});
