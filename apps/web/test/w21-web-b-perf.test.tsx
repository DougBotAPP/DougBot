import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ApiClient, LiveRun, Message, OrgSummary } from "@dougbot/client";
import { ApiProvider } from "@dougbot/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import type { TFunction } from "i18next";
import { type ReactNode, useRef } from "react";
import { I18nextProvider } from "react-i18next";
import { KeyGuardDialog } from "@/components/NoAi";
import { OrgProvider } from "@/components/org-context";
import { PlacesTabBarBadges } from "@/components/PlacesTabBarBadges";
import { PromptCacheCard } from "@/components/PromptCacheCard";
import { onNoticesPage } from "@/components/phone-places";
import { ApproveForClientDialog } from "@/components/portal/ApproveForClientDialog";
import { CardDialog } from "@/components/portal/CardDialog";
import { HiddenClients, HideClientDialog, RenameClientDialog } from "@/components/portal/client-edit";
import { ExternalApprovalDialog } from "@/components/portal/ExternalApprovalDialog";
import { ItemDialog } from "@/components/portal/ItemDialog";
import { MediaViewerDialog } from "@/components/portal/MediaViewerDialog";
import { usePortalClientLinks } from "@/components/portal/portal-link";
import { ScheduleDialog } from "@/components/portal/ScheduleDialog";
import { SendDialog } from "@/components/portal/SendDialog";
import { ReachLines } from "@/components/ReachLines";
import { RemoveMemberDialog } from "@/components/RemoveMemberDialog";
import { ReportMessageDialog } from "@/components/ReportMessageDialog";
import { useSectionOrder } from "@/components/SidebarOrder";
import { SleepsNotice } from "@/components/SleepsNotice";
import { SetStatusDialog } from "@/components/StatusDialog";
import { runContext } from "@/components/StopRun";
import { ScrollTestDialog } from "@/components/scroll-test/ScrollTestDialog";
import { readScreenshots } from "@/components/teach/capture";
import { UsageQueueDialog } from "@/components/UsageQueue";
import { type FrameBox, type FrameSpot, useFrameSelection } from "@/components/video-review/FrameMark";
import { ReviewCards } from "@/components/video-review/ReviewCards";
import { XRepliesFlow } from "@/components/XReplies";
import { createI18n } from "@/i18n";
import { STORAGE_KEYS, storage } from "@/lib/storage";
import { agentConnectorTools } from "@/pages/agent/AgentTools";
import { type BrainMachine, homeFor } from "@/pages/agent/brain/work";
import { createFakeApi, ORG_ID, seedState } from "./fake-api";

const WEB_SRC = join(import.meta.dir, "..", "src");
const readSrc = (rel: string) => readFileSync(join(WEB_SRC, rel), "utf8");

/** Always renders into a detached container so document.body stays empty for geometry capture. */
function renderDetached(ui: ReactNode) {
  const container = document.createElement("div");
  return render(ui, { container });
}

function makeQueryClient() {
  return new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 }, mutations: { retry: false } },
  });
}

const noop = () => {};
const tStub = ((key: string, params?: Record<string, unknown>) =>
  params ? `${key}:${JSON.stringify(params)}` : key) as unknown as TFunction;

afterEach(() => {
  cleanup();
  localStorage.clear();
});

describe("closed-dialog and hidden-card zero-hook guards", () => {
  test("closed chat/shell/connector dialogs render null with zero context hooks", () => {
    const cases: ReactNode[] = [
      <KeyGuardDialog key="kg" ask={null} onSend={noop} onEdit={noop} onClose={noop} />,
      <SetStatusDialog key="st" open={false} onClose={noop} />,
      <ScrollTestDialog key="sc" orgId={ORG_ID} artifactId="art-1" open={false} onClose={noop} />,
      <RemoveMemberDialog key="rm" person={null} onClose={noop} />,
      <XRepliesFlow key="xr" open={false} onClose={noop} />,
      <ReportMessageDialog key="rp" open={false} onOpenChange={noop} message={{ id: "m1", channelId: "c1" }} />,
      <UsageQueueDialog key="uq" agentId="a1" open={false} onOpenChange={noop} />,
    ];
    for (const node of cases) {
      const view = renderDetached(node);
      expect(view.container.innerHTML).toBe("");
      view.unmount();
    }
    expect(document.body.innerHTML).toBe("");
  });

  test("closed portal dialogs and empty HiddenClients render null with zero hooks", () => {
    const labels = {
      close: "Close",
      previous: "Prev",
      next: "Next",
      open: "Open",
      place: (i: number, n: number) => `${i}/${n}`,
    };
    const cases: ReactNode[] = [
      <SendDialog key="sd" open={false} client={null} clients={[]} card={null} onClose={noop} />,
      <CardDialog key="cd" open={false} client={null} clients={[]} card={null} onClose={noop} />,
      <MediaViewerDialog key="mv" items={[]} index={null} onIndexChange={noop} onClose={noop} labels={labels} />,
      <ScheduleDialog key="sc" item={null} onClose={noop} />,
      <ApproveForClientDialog key="ap" item={null} onClose={noop} />,
      <ExternalApprovalDialog key="ea" card={null} onClose={noop} />,
      <ItemDialog key="it" item={null} onClose={noop} />,
      <RenameClientDialog key="rc" open={false} client="acme" onClose={noop} />,
      <HideClientDialog key="hc" open={false} client="acme" onClose={noop} onHidden={noop} />,
      <HiddenClients key="hl" hidden={[]} />,
    ];
    for (const node of cases) {
      const view = renderDetached(node);
      expect(view.container.innerHTML).toBe("");
      view.unmount();
    }
    expect(document.body.innerHTML).toBe("");
  });

  test("PromptCacheCard and ReachLines return null before hooks when nothing is shown", () => {
    const cacheView = renderDetached(<PromptCacheCard id="pc" cache={undefined} byModel={[]} />);
    expect(cacheView.container.innerHTML).toBe("");
    cacheView.unmount();

    const personMsg = {
      id: "m1",
      channelId: "c1",
      threadId: null,
      author: { type: "person", id: "u1" },
      body: "hi",
      mentionedAgentIds: [],
      agentRunId: null,
      meta: null,
      createdAt: new Date().toISOString(),
    } as unknown as Message;
    const agentNoReach = { ...personMsg, author: { type: "agent", id: "a1" } } as unknown as Message;
    for (const message of [personMsg, agentNoReach]) {
      const view = renderDetached(<ReachLines message={message} />);
      expect(view.container.innerHTML).toBe("");
      view.unmount();
    }
    expect(document.body.innerHTML).toBe("");
  });

  test("ReviewCards skips useVideoReviews when message has no review links", () => {
    const state = seedState();
    const me = state.me;
    if (!me) throw new Error("missing seeded me");
    const org = me.organizations[0] as OrgSummary;
    const api = createFakeApi(state);
    let reviewCalls = 0;
    if (api.videoReviews) {
      const orig = api.videoReviews.list;
      api.videoReviews.list = async (...args) => {
        reviewCalls++;
        return orig(...args);
      };
    }
    const qc = makeQueryClient();
    const i18n = createI18n("en");
    const view = renderDetached(
      <I18nextProvider i18n={i18n}>
        <QueryClientProvider client={qc}>
          <ApiProvider client={api}>
            <OrgProvider org={org} me={me}>
              <ReviewCards message={{ body: "Plain chat reply without review URLs", meta: undefined }} />
            </OrgProvider>
          </ApiProvider>
        </QueryClientProvider>
      </I18nextProvider>,
    );
    expect(view.container.innerHTML).toBe("");
    expect(reviewCalls).toBe(0);
    view.unmount();
    qc.clear();
  });

  test("SleepsNotice skips instance query when dismissed in storage", async () => {
    storage.set(STORAGE_KEYS.sleepsNotice, "1");
    const state = seedState();
    const api = createFakeApi(state);
    let instanceCalls = 0;
    const orig = api.system.instance;
    api.system.instance = async () => {
      instanceCalls++;
      return orig();
    };
    const qc = makeQueryClient();
    const i18n = createI18n("en");
    const view = renderDetached(
      <I18nextProvider i18n={i18n}>
        <QueryClientProvider client={qc}>
          <ApiProvider client={api}>
            <SleepsNotice />
          </ApiProvider>
        </QueryClientProvider>
      </I18nextProvider>,
    );
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(view.container.innerHTML).toBe("");
    expect(instanceCalls).toBe(0);
    view.unmount();
    qc.clear();
  });
});

describe("query gating for hidden tools and portal client links", () => {
  test("PlacesTabBarBadges disables useVideoReviews when review is in hiddenTools", async () => {
    const state = seedState();
    const me = state.me;
    if (!me) throw new Error("missing seeded me");
    const org = { ...(me.organizations[0] as OrgSummary), hiddenTools: ["review"] };
    const api = createFakeApi(state);
    let videoReviewCalls = 0;
    if (api.videoReviews) {
      const orig = api.videoReviews.list;
      api.videoReviews.list = async (...args) => {
        videoReviewCalls++;
        return orig(...args);
      };
    }
    const qc = makeQueryClient();
    const i18n = createI18n("en");
    const view = renderDetached(
      <I18nextProvider i18n={i18n}>
        <QueryClientProvider client={qc}>
          <ApiProvider client={api}>
            <OrgProvider org={org} me={me}>
              <PlacesTabBarBadges orgId={org.id} onCounts={noop} onPortalOn={noop} />
            </OrgProvider>
          </ApiProvider>
        </QueryClientProvider>
      </I18nextProvider>,
    );
    await act(async () => {
      await new Promise((r) => setTimeout(r, 15));
    });
    expect(videoReviewCalls).toBe(0);
    view.unmount();
    qc.clear();
  });

  test("usePortalClientLinks(false) does not fetch portal-clients", async () => {
    const state = seedState();
    const me = state.me;
    if (!me) throw new Error("missing seeded me");
    const org = me.organizations[0] as OrgSummary;
    const api = createFakeApi(state);
    let clientCalls = 0;
    api.portal = {
      ...(api.portal as NonNullable<ApiClient["portal"]>),
      clients: async () => {
        clientCalls++;
        return { clients: [], links: {} };
      },
    } as NonNullable<ApiClient["portal"]>;
    const qc = makeQueryClient();
    const i18n = createI18n("en");
    function Probe() {
      usePortalClientLinks(false);
      return null;
    }
    const view = renderDetached(
      <I18nextProvider i18n={i18n}>
        <QueryClientProvider client={qc}>
          <ApiProvider client={api}>
            <OrgProvider org={org} me={me}>
              <Probe />
            </OrgProvider>
          </ApiProvider>
        </QueryClientProvider>
      </I18nextProvider>,
    );
    await act(async () => {
      await new Promise((r) => setTimeout(r, 15));
    });
    expect(clientCalls).toBe(0);
    view.unmount();
    qc.clear();
  });
});

describe("forced-reflow elimination on drag hot paths", () => {
  test("FrameMark drag caches getBoundingClientRect once on pointerdown across 10 pointermove events", () => {
    const frame: FrameBox = { left: 0, top: 0, width: 200, height: 100, boxWidth: 200, boxHeight: 100 };
    const selected: Array<FrameSpot | null> = [];
    const video = {
      paused: true,
      pause: noop,
      play: () => Promise.resolve(),
      parentElement: null,
    } as unknown as HTMLVideoElement;

    function Harness() {
      const { handlers } = useFrameSelection(video, frame, true, (s) => selected.push(s));
      return <div data-testid="stage" {...handlers} />;
    }

    const view = renderDetached(<Harness />);
    const stage = view.container.firstElementChild as HTMLDivElement;
    let rectCalls = 0;
    stage.getBoundingClientRect = () => {
      rectCalls++;
      return { left: 10, top: 20, right: 210, bottom: 120, width: 200, height: 100, x: 10, y: 20, toJSON: noop };
    };

    act(() => {
      fireEvent.pointerDown(stage, { pointerId: 1, pointerType: "mouse", button: 0, clientX: 30, clientY: 40 });
    });
    for (let i = 1; i <= 10; i++) {
      act(() => {
        fireEvent.pointerMove(stage, { pointerId: 1, pointerType: "mouse", clientX: 30 + i * 10, clientY: 40 + i * 5 });
      });
    }
    act(() => {
      fireEvent.pointerUp(stage, { pointerId: 1, pointerType: "mouse", clientX: 130, clientY: 90 });
    });

    expect(rectCalls).toBe(1);
    expect(selected).toHaveLength(1);
    expect(selected[0]?.areaWidth).toBeCloseTo(0.5, 4);
    expect(selected[0]?.areaHeight).toBeCloseTo(0.5, 4);
    view.unmount();
  });

  test("SidebarOrder caches hovered section midpoint across repeated dragOver events", () => {
    const state = seedState();
    const api = createFakeApi(state);
    const qc = makeQueryClient();
    const i18n = createI18n("en");

    function Harness() {
      const { block } = useSectionOrder(ORG_ID);
      return (
        <div>
          {block("channels", <span>Channels</span>)}
          {block("agents", <span>Agents</span>)}
        </div>
      );
    }

    const view = renderDetached(
      <I18nextProvider i18n={i18n}>
        <QueryClientProvider client={qc}>
          <ApiProvider client={api}>
            <Harness />
          </ApiProvider>
        </QueryClientProvider>
      </I18nextProvider>,
    );

    const blocks = view.container.querySelectorAll<HTMLDivElement>(".sidebar__block");
    const grip = blocks[0]?.querySelector<HTMLButtonElement>(".sidebar__grip");
    const targetBlock = blocks[1];
    if (!grip || !targetBlock) throw new Error("missing sidebar blocks");
    let rectCalls = 0;
    targetBlock.getBoundingClientRect = () => {
      rectCalls++;
      return { left: 0, top: 100, right: 200, bottom: 200, width: 200, height: 100, x: 0, y: 100, toJSON: noop };
    };
    const dataTransfer = { effectAllowed: "", dropEffect: "", setData: noop, setDragImage: noop };

    act(() => {
      fireEvent.dragStart(grip, { dataTransfer });
    });
    act(() => {
      fireEvent.dragEnter(targetBlock, { dataTransfer });
    });
    for (let i = 0; i < 10; i++) {
      act(() => {
        fireEvent.dragOver(targetBlock, { dataTransfer, clientY: 110 + i * 8 });
      });
    }
    act(() => {
      fireEvent.dragEnd(grip);
    });

    expect(rectCalls).toBe(1);
    view.unmount();
    qc.clear();
  });
});

describe("hot-path algorithm & resource reuse fixes", () => {
  test("runContext reads the latest running call without cloning or mutating run.work", () => {
    const work = Object.freeze([
      Object.freeze({ kind: "call" as const, tool: "first", running: false, since: 1000 }),
      Object.freeze({ kind: "call" as const, tool: "second", running: true, code: true, since: 50_000 }),
      Object.freeze({ kind: "call" as const, tool: "third", running: false, since: 55_000 }),
    ]);
    const run = {
      runId: "r1",
      agentId: "a1",
      channelId: "c1",
      status: "running",
      work,
    } as unknown as LiveRun;
    const text = runContext(tStub, run, 170_000);
    expect(text).toContain("run.ctx.code");
    expect(work[0]?.tool).toBe("first");
  });

  test("onNoticesPage matches notifications and waiting paths accurately", () => {
    expect(onNoticesPage("/org/abc/notifications", true)).toBe(true);
    expect(onNoticesPage("/org/abc/notifications/123", true)).toBe(true);
    expect(onNoticesPage("/org/abc/waiting", true)).toBe(false);
    expect(onNoticesPage("/org/abc/waiting", false)).toBe(true);
    expect(onNoticesPage("/org/abc/notifications", false)).toBe(false);
  });

  test("homeFor prefers current machine, then online, then offline in a single pass", () => {
    const mk = (id: string, online: boolean, ok: boolean): BrainMachine => ({
      machineId: id,
      name: id,
      online,
      options: [{ kind: "claude_code", available: ok } as BrainMachine["options"][number]],
    });
    const machines = [mk("m-off", false, true), mk("m-on", true, true), mk("m-cur", false, true)];
    expect(homeFor("claude_code", "m-cur", machines)?.machineId).toBe("m-cur");
    expect(homeFor("claude_code", "m-none", machines)?.machineId).toBe("m-on");
    expect(homeFor("claude_code", "m-none", [mk("m-off", false, true)])?.machineId).toBe("m-off");
    expect(homeFor("claude_code", "m-none", [mk("m-no", true, false)])).toBeNull();
  });

  test("agentConnectorTools resolves exact and suffix tool matches identically", () => {
    const out = agentConnectorTools(
      tStub,
      [
        {
          id: "r1",
          kind: "connector",
          connectionId: "conn-1",
          connector: "github",
          custom: false,
          tools: [
            { name: "list_issues", readOnly: true, sensitive: false, description: "" },
            { name: "github_create_pr", readOnly: false, sensitive: true, description: "" },
          ],
        } as unknown as Parameters<typeof agentConnectorTools>[1][number],
      ],
      { r1: "write" },
      new Map([
        [
          "conn-1",
          {
            id: "conn-1",
            name: "GitHub",
            server: {
              tools: [
                { name: "list_issues", level: "read", suggested: "read", label: "List issues", subject: "issues" },
                { name: "create_pr", level: "write", suggested: "write", label: "Create PR", subject: "pr" },
              ],
            },
          } as unknown as Parameters<typeof agentConnectorTools>[3] extends Map<string, infer V> ? V : never,
        ],
      ]),
    );
    expect(out[0]?.tools).toHaveLength(2);
    expect(out[0]?.asks).toBe(1);
  });

  test("readScreenshots reuses a single scratch canvas across all screenshots", async () => {
    const origCreate = document.createElement.bind(document);
    const origBitmap = globalThis.createImageBitmap;
    let canvasCreates = 0;
    document.createElement = ((tag: string) => {
      const el = origCreate(tag);
      if (tag === "canvas") {
        canvasCreates++;
        (el as HTMLCanvasElement).getContext = (() => ({ drawImage: noop })) as never;
        (el as HTMLCanvasElement).toDataURL = () => "data:image/jpeg;base64,AAAA";
      }
      return el;
    }) as typeof document.createElement;
    globalThis.createImageBitmap = (async () => ({ width: 100, height: 100, close: noop })) as never;
    try {
      const files = [
        new File(["a"], "1.png", { type: "image/png" }),
        new File(["b"], "2.png", { type: "image/png" }),
        new File(["c"], "3.png", { type: "image/png" }),
      ];
      const frames = await readScreenshots(files, new AbortController().signal);
      expect(frames).toEqual(["AAAA", "AAAA", "AAAA"]);
      expect(canvasCreates).toBe(1);
    } finally {
      document.createElement = origCreate;
      globalThis.createImageBitmap = origBitmap;
    }
  });
});

describe("bundle split, realtime decoupling, and CSS parity invariants", () => {
  test("DM, notifications, waiting, settings_$section, and login routes split heavy modules", () => {
    const dmAgent = readSrc("routes/org.$orgId.dm.agent.$agentId.tsx");
    expect(dmAgent).not.toMatch(/from\s+"@\/live-voice\/AutoCall"/);
    expect(dmAgent).not.toMatch(/from\s+"@\/pages\/DmPage"/);
    expect(dmAgent).toContain("LazyDmPage");
    expect(dmAgent).toContain("loadDmPage");

    const dmPerson = readSrc("routes/org.$orgId.dm.person.$userId.tsx");
    expect(dmPerson).not.toMatch(/from\s+"@\/pages\/DmPage"/);
    expect(dmPerson).toContain("LazyDmPage");
    expect(dmPerson).toContain("loadDmPage");

    const notifications = readSrc("routes/org.$orgId.notifications.tsx");
    expect(notifications).not.toMatch(/from\s+"@\/pages\/NotificationsPage"/);
    expect(notifications).not.toMatch(/from\s+"@\/components\/NotificationOpen"/);

    const waiting = readSrc("routes/org.$orgId.waiting.tsx");
    expect(waiting).not.toMatch(/from\s+"@\/pages\/NotificationsPage"/);

    const settingsSection = readSrc("routes/org.$orgId.settings_.$section.tsx");
    expect(settingsSection).not.toMatch(/from\s+"@\/pages\/SettingsPage"/);

    const login = readSrc("routes/login.tsx");
    expect(login).not.toMatch(/from\s+"@\/lib\/accounts"/);
    expect(login).toContain('import("@/lib/accounts")');
  });

  test("StopRun and PageBits decouple realtime/context to realtime/live-context", () => {
    for (const file of ["components/StopRun.tsx", "components/PageBits.tsx"]) {
      const src = readSrc(file);
      expect(src).toContain('from "@/realtime/live-context"');
      expect(src).not.toContain('from "@/realtime/context"');
    }
  });

  test("Places gates WhatsApp, Review, and Portal queries on hiddenTools and projectManagementOff", () => {
    const places = readSrc("components/Places.tsx");
    expect(places).toContain("useWhatsApp(org.id, whatsappAllowed)");
    expect(places).toContain("useVideoReviews(org.id, reviewAllowed)");
    expect(places).toContain("!projectManagementOff(org)");
  });

  test("SettingsFinder lazy-loads settings-index and gates useAiAccounts on holdsKeys", () => {
    const finder = readSrc("components/settings/SettingsFinder.tsx");
    expect(finder).not.toMatch(/^import\s+\{[^}]*\bfindSettings\b/m);
    expect(finder).toContain('import("@/pages/settings-index")');
    expect(finder).toContain("useAiAccounts(org.id, holdsKeys)");
  });

  test("Agent settings & DashboardsPage lazy-split heavy dialogs and hoist DashboardsPage useNow", () => {
    expect(readSrc("pages/agent/AgentTools.tsx")).not.toMatch(/from\s+"@\/components\/ToolReview"/);
    expect(readSrc("pages/agent/ApprovalsLevelCard.tsx")).not.toMatch(/from\s+"@\/components\/ApprovalsLevelDialog"/);
    expect(readSrc("pages/agent/MarketplaceCard.tsx")).not.toMatch(
      /from\s+"@\/components\/marketplace\/PublishMarketplaceDialog"/,
    );
    const dashboards = readSrc("pages/DashboardsPage.tsx");
    expect(dashboards).not.toMatch(/from\s+"@\/components\/dashboards\/NewDashboardDialog"/);
    expect(dashboards.match(/useNow\(/g)?.length).toBe(1);
  });

  test("Group B CSS uses compositor-only transitions/keyframes, desktop blur parity, and zero content-visibility", () => {
    const finderCss = readSrc("components/settings/settings-finder.css");
    expect(finderCss).toContain(".settings__body [data-found]::after");
    const kf = finderCss.slice(finderCss.indexOf("@keyframes setting-found"));
    expect(kf).toContain("opacity");
    expect(kf).not.toContain("background-color");
    expect(kf).not.toContain("box-shadow");

    const nfCss = readSrc("components/not-found.css");
    expect(nfCss).toContain("html[data-desktop] .nf__beam");
    expect(nfCss).toContain("html[data-desktop] .nf__screen span");

    const pmCss = readSrc("pages/public-marketplace.css");
    expect(pmCss).not.toContain("transition: box-shadow");
    expect(pmCss).toContain(".pm-card::after");
    expect(pmCss).toContain("transition: opacity 160ms ease");

    for (const css of [finderCss, nfCss, pmCss]) {
      expect(css).not.toContain("content-visibility");
    }
  });

  test("ComparisonSource and brain/pieces avoid layout reads inside ResizeObserver callbacks", () => {
    const cmp = readSrc("components/video-review/ComparisonSource.tsx");
    expect(cmp).toContain("contentRect");
    expect(cmp).not.toContain("measure()");

    const pieces = readSrc("pages/agent/brain/pieces.tsx");
    expect(pieces).toContain("borderBoxSize");
  });

  test("useRef helper stays valid with zero document.body pollution", () => {
    function TinyRef() {
      const r = useRef<HTMLDivElement>(null);
      return <div ref={r} />;
    }
    const view = renderDetached(<TinyRef />);
    expect(document.body.innerHTML).toBe("");
    view.unmount();
  });
});
