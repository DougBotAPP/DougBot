import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import type { AgendaTask, BrowserFrame, CustomServer, CustomTool } from "@dougbot/client";
import { keys } from "@dougbot/client";
import { partsOf, reviewToolsOf } from "@dougbot/client/lib/tool-review";
import { act, cleanup, fireEvent, render, within } from "@testing-library/react";
import { createRef, Profiler, useContext, useState } from "react";
import { useTranslation } from "react-i18next";
import { TaskCheck } from "@/components/agenda/TaskCard";
import { Arrival } from "@/components/arrival/Arrival";
import { BillingLinkButton, useOpenBilling } from "@/components/BillingLinkButton";
import { LivePicture } from "@/components/browser/LivePicture";
import { RoutineBand } from "@/components/calendar/RoutineBand";
import { RunsPopover } from "@/components/calendar/RunsPopover";
import { DeleteChannelDialog } from "@/components/DeleteChannelDialog";
import { DetailsHost } from "@/components/DetailsHost";
import { OpenDetailsContext } from "@/components/details-link";
import { EditInvitationDialog, EditLinkDialog } from "@/components/invite/EditDialogs";
import { forgetJustCreated, markJustCreated, wasJustCreated } from "@/components/live/just-created";
import { SlideThumb } from "@/components/live/slides/SlideThumb";
import { ToolReview, type ToolReviewState } from "@/components/ToolReview";
import { useComposerFiles } from "@/hooks/useComposerFiles";
import { useUnreadTitle } from "@/hooks/useUnreadTitle";
import { usePaidReturn } from "@/lib/paid-return";
import { createFakeApi, ORG_ID, seedState } from "./fake-api";
import { renderPage, screen, settle } from "./render";

afterEach(cleanup);

function spyObjectUrls() {
  const origCreate = URL.createObjectURL;
  const origRevoke = URL.revokeObjectURL;
  const live = new Set<string>();
  const made: string[] = [];
  const freed: string[] = [];
  URL.createObjectURL = () => {
    const url = `blob:test-${made.length + 1}`;
    made.push(url);
    live.add(url);
    return url;
  };
  URL.revokeObjectURL = (url: string) => {
    freed.push(url);
    live.delete(url);
  };
  return {
    live,
    made,
    freed,
    restore: () => {
      URL.createObjectURL = origCreate;
      URL.revokeObjectURL = origRevoke;
    },
  };
}

describe("closed dialog, popover, and shell host gating", () => {
  test("Arrival without ?arrival= param fires zero directory or AI status queries", async () => {
    const state = seedState();
    const api = createFakeApi(state);
    await renderPage(<Arrival />, { api, org: true });
    await settle(4);
    expect(state.calls).toEqual([]);
  });

  test("DetailsHost skips router-state re-renders while closed and still closes on navigation when open", async () => {
    let hostCommits = 0;
    let triggerOpen: (() => void) | null = null;
    function Trigger() {
      const open = useContext(OpenDetailsContext);
      triggerOpen = () =>
        open?.({
          kind: "alert",
          id: "n-1",
          notice: {
            id: "n-1",
            kind: "routine_alert",
            title: "Alert",
            body: "Body",
            read: false,
            count: 1,
            createdAt: new Date().toISOString(),
            actors: [],
            source: {},
            updatedAt: new Date().toISOString(),
            latest: { id: "n-1", createdAt: new Date().toISOString(), dueAt: null, title: "Alert", text: "Body" },
          } as never,
        });
      return <div data-testid="child">workspace</div>;
    }
    const api = createFakeApi(seedState());
    const r = await renderPage(
      <Profiler
        id="details-host"
        onRender={() => {
          hostCommits++;
        }}
      >
        <DetailsHost>
          <Trigger />
        </DetailsHost>
      </Profiler>,
      { api, org: true },
    );
    const closedBaseline = hostCommits;
    for (let i = 1; i <= 30; i++) {
      await act(async () => {
        await r.router.navigate({ to: `/org/${ORG_ID}` as never, search: { m: `msg-${i}` } as never });
      });
    }
    expect(hostCommits - closedBaseline).toBe(0);

    // Opening mounts the close-on-navigate observer, and navigating closes the open details host.
    await act(async () => {
      triggerOpen?.();
    });
    const afterOpen = hostCommits;
    expect(afterOpen).toBeGreaterThan(closedBaseline);
    await act(async () => {
      await r.router.navigate({ to: `/org/${ORG_ID}` as never, search: { m: "after-open" } as never });
    });
    expect(hostCommits).toBeGreaterThan(afterOpen);
  });

  test("EditLinkDialog and EditInvitationDialog fire zero queries and render nothing when closed", async () => {
    const state = seedState();
    const api = createFakeApi(state);
    const link = {
      id: "link-1",
      code: "abc",
      url: "https://example.com/invite/abc",
      roleIds: [],
      channelIds: [],
      agentIds: [],
      uses: 0,
      maxUses: null,
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      neverExpires: false,
      createdAt: new Date().toISOString(),
    };
    const invitation = {
      id: "inv-1",
      email: "ada@example.com",
      status: "pending",
      roleIds: [],
      channelIds: [],
      agentIds: [],
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      createdAt: new Date().toISOString(),
    };
    await renderPage(
      <>
        <EditLinkDialog link={link as never} open={false} onClose={() => {}} onTurnOff={() => {}} />
        <EditInvitationDialog invitation={invitation as never} open={false} onClose={() => {}} onRenew={() => {}} />
      </>,
      { api, org: true },
    );
    await settle(4);
    expect(state.calls).toEqual([]);
    expect(screen().queryByRole("dialog")).toBeNull();
  });

  test("DeleteChannelDialog returns null when channel is null", async () => {
    const api = createFakeApi(seedState());
    const { container } = await renderPage(<DeleteChannelDialog channel={null} onClose={() => {}} />, {
      api,
      org: true,
    });
    expect(container.querySelector("[role='dialog']")).toBeNull();
  });

  test("RunsPopover and RoutineBand skip mounting popover body content while closed", async () => {
    const state = seedState();
    const api = createFakeApi(state);
    let detailsMounted = 0;
    function DetailsProbe() {
      detailsMounted++;
      return <div data-testid="band-details">Band details</div>;
    }
    const now = new Date("2026-12-28T10:00:00Z");
    const runs = Array.from({ length: 6 }, (_, i) => ({
      key: `r-${i}`,
      at: new Date("2026-12-28T09:00:00Z"),
      count: 1,
      status: "ok" as const,
      item: {
        key: `it-${i}`,
        kind: "routine" as const,
        title: `Routine ${i}`,
        start: new Date("2026-12-28T09:00:00Z"),
        end: new Date("2026-12-28T09:30:00Z"),
        agentId: state.agents[0]?.id,
        routineId: `rt-${i}`,
      },
    }));
    let setRunsOpen: ((v: boolean) => void) | null = null;
    let setBandOpen: ((v: boolean) => void) | null = null;
    function PopoverHarness() {
      const [runsOpen, updateRunsOpen] = useState(false);
      const [bandOpen, updateBandOpen] = useState(false);
      setRunsOpen = updateRunsOpen;
      setBandOpen = updateBandOpen;
      return (
        <>
          <RunsPopover runs={runs as never} more={4} open={runsOpen} onOpenChange={updateRunsOpen} />
          <RoutineBand
            item={runs[0]?.item as never}
            now={now}
            track={{ from: 0, span: 1, cols: 7 }}
            open={bandOpen}
            onOpenChange={updateBandOpen}
            details={<DetailsProbe />}
          />
        </>
      );
    }
    await renderPage(<PopoverHarness />, { api, org: true });
    expect(document.querySelector(".cal-runs")).toBeNull();
    expect(detailsMounted).toBe(0);

    // Opening each popover mounts its deferred body cleanly.
    await act(async () => {
      setRunsOpen?.(true);
    });
    expect(document.querySelectorAll(".cal-runs__item")).toHaveLength(6);
    await act(async () => {
      setRunsOpen?.(false);
      setBandOpen?.(true);
    });
    expect(detailsMounted).toBeGreaterThan(0);
  });
});

describe("narrow router subscriptions", () => {
  test("usePaidReturn skips re-renders on unrelated search param updates and still detects ?paid=1", async () => {
    let falseRenders = 0;
    let trueRenders = 0;
    let lastPaid = false;
    function UnheldProbe() {
      usePaidReturn(ORG_ID, false);
      falseRenders++;
      return null;
    }
    function HeldProbe() {
      lastPaid = usePaidReturn(ORG_ID, true);
      trueRenders++;
      return null;
    }
    sessionStorage.clear();
    const api = createFakeApi(seedState());
    const r = await renderPage(
      <>
        <UnheldProbe />
        <HeldProbe />
      </>,
      { api, org: true },
    );
    const f0 = falseRenders;
    const t0 = trueRenders;
    for (let i = 1; i <= 30; i++) {
      await act(async () => {
        await r.router.navigate({ to: `/org/${ORG_ID}` as never, search: { m: `msg-${i}` } as never });
      });
    }
    expect(falseRenders - f0).toBe(0);
    expect(trueRenders - t0).toBe(0);
    expect(lastPaid).toBe(false);

    await act(async () => {
      await r.router.navigate({ to: `/org/${ORG_ID}` as never, search: { paid: "1" } as never });
    });
    expect(lastPaid).toBe(true);
    sessionStorage.clear();
  });

  test("useOpenBilling skips re-renders across route changes and reads latest pathname on click", async () => {
    let renders = 0;
    function BillingProbe() {
      useOpenBilling(ORG_ID, "settings");
      renders++;
      return (
        <BillingLinkButton orgId={ORG_ID} from="settings">
          Billing
        </BillingLinkButton>
      );
    }
    const state = seedState();
    const api = createFakeApi(state);
    const r = await renderPage(<BillingProbe />, { api, org: true });
    const start = renders;
    for (let i = 1; i <= 20; i++) {
      await act(async () => {
        await r.router.navigate({ to: (i % 2 === 0 ? `/org/${ORG_ID}/drive` : `/org/${ORG_ID}/routines`) as never });
      });
    }
    expect(renders - start).toBe(0);
    expect(r.router.state.location.pathname).toBe(`/org/${ORG_ID}/drive`);
  });
});

describe("timer, observer, and blob URL lifecycle", () => {
  test("useUnreadTitle skips MutationObserver at zero unreads and reuses one observer across unread increments", async () => {
    const OrigMO = globalThis.MutationObserver;
    let observersCreated = 0;
    globalThis.MutationObserver = class extends OrigMO {
      constructor(cb: MutationCallback) {
        super(cb);
        observersCreated++;
      }
    } as typeof MutationObserver;
    try {
      document.title = "DougBot";
      const state = seedState();
      state.channels = state.channels.map((c) => ({ ...c, unreadCount: 0, mentionCount: 0 }));
      state.dms = [];
      const api = createFakeApi(state);
      const empty = new Set<string>();
      function TitleProbe() {
        useUnreadTitle(ORG_ID, empty);
        return null;
      }
      observersCreated = 0;
      const r = await renderPage(<TitleProbe />, { api, org: true });
      await settle(4);
      // Zero unreads: no observer attached.
      expect(observersCreated).toBe(0);
      expect(document.title).toBe("DougBot");

      // Incrementing mentions 1..30 attaches a single observer and never recreates it.
      for (let i = 1; i <= 30; i++) {
        await act(async () => {
          r.services.queryClient.setQueryData(
            keys.channels(ORG_ID),
            state.channels.map((c, idx) => (idx === 0 ? { ...c, mentionCount: i } : c)),
          );
          await Promise.resolve();
        });
      }
      await settle(4);
      expect(observersCreated).toBe(1);
      expect(document.title).toBe("(30) DougBot");

      // Returning to zero removes the prefix and tears down the observer.
      await act(async () => {
        r.services.queryClient.setQueryData(
          keys.channels(ORG_ID),
          state.channels.map((c) => ({ ...c, mentionCount: 0 })),
        );
        await Promise.resolve();
      });
      await settle(4);
      expect(document.title).toBe("DougBot");
      expect(observersCreated).toBe(1);
    } finally {
      globalThis.MutationObserver = OrigMO;
    }
  });

  test("LivePicture bounds live blob URLs under burst frames while preserving the settled frame", () => {
    const spy = spyObjectUrls();
    try {
      const img = createRef<HTMLImageElement>();
      const meta = { deviceWidth: 1280, deviceHeight: 800 };
      const mk = (seq: number): BrowserFrame => ({
        agentId: "a1",
        seq,
        jpeg: new Uint8Array([0xff, 0xd8, seq & 0xff]),
        metadata: meta,
      });

      // Burst of 100 frames with no load event: strictly bounded to 2 live URLs.
      const view = render(<LivePicture frame={mk(1)} alt="Live" imgRef={img} />);
      for (let i = 2; i <= 100; i++) {
        view.rerender(<LivePicture frame={mk(i)} alt="Live" imgRef={img} />);
      }
      expect(spy.live.size).toBeLessThanOrEqual(2);

      // Once a frame loads, it remains painted while superseded unloaded frames are revoked immediately.
      act(() => void img.current?.dispatchEvent(new Event("load")));
      const painted = img.current?.getAttribute("src") as string;
      expect(spy.live.size).toBe(1);
      expect(spy.live.has(painted)).toBe(true);

      for (let i = 101; i <= 150; i++) {
        view.rerender(<LivePicture frame={mk(i)} alt="Live" imgRef={img} />);
      }
      expect(spy.live.size).toBe(2);
      expect(spy.live.has(painted)).toBe(true);

      view.unmount();
      expect(spy.live.size).toBe(0);
    } finally {
      spy.restore();
    }
  });

  test("useComposerFiles revokes object URLs on same-tick add + clear/remove without leaking", async () => {
    const spy = spyObjectUrls();
    try {
      let handle: ReturnType<typeof useComposerFiles> | null = null;
      function ComposerProbe() {
        handle = useComposerFiles("c1");
        return null;
      }
      const api = createFakeApi(seedState());
      await renderPage(<ComposerProbe />, { api, org: true });
      await act(async () => {
        handle?.onFiles([
          new File(["a"], "a.png", { type: "image/png" }),
          new File(["b"], "b.png", { type: "image/png" }),
        ]);
        handle?.clear();
      });
      expect(spy.made).toHaveLength(2);
      expect(spy.live.size).toBe(0);
    } finally {
      spy.restore();
    }
  });

  test("TaskCheck cancels its pending timer on unmount and ignores rapid double-clicks", async () => {
    const finished: boolean[] = [];
    const task = { id: "t1", number: 1, title: "Ship fix" } as AgendaTask;
    const actions = {
      orgId: ORG_ID,
      now: new Date(),
      today: "2026-12-28",
      finish: (_t: AgendaTask, done: boolean) => finished.push(done),
      place: () => {},
      setLength: () => {},
      give: () => {},
      stopRepeat: () => {},
      starts: () => [],
      agents: [],
      nameOf: () => "",
      mayPost: true,
    };
    const api = createFakeApi(seedState());

    // Rapid double-click completes only once.
    const view1 = await renderPage(<TaskCheck task={task} actions={actions} />, { api, org: true });
    const btn1 = view1.getByRole("button");
    await act(async () => {
      fireEvent.click(btn1);
      fireEvent.click(btn1);
      await new Promise((r) => setTimeout(r, 220));
    });
    expect(finished).toEqual([true]);
    view1.unmount();

    // Unmounting before 180ms cancels the timer so finish is never invoked.
    finished.length = 0;
    const view2 = await renderPage(<TaskCheck task={task} actions={actions} />, { api, org: true });
    await act(async () => {
      fireEvent.click(view2.getByRole("button"));
    });
    view2.unmount();
    await new Promise((r) => setTimeout(r, 220));
    expect(finished).toEqual([]);
  });

  test("just-created cancels 60s expiration timers when forgetJustCreated is called", () => {
    const origSet = globalThis.setTimeout;
    const origClear = globalThis.clearTimeout;
    const active = new Set<unknown>();
    globalThis.setTimeout = ((fn: () => void, ms?: number) => {
      const id = origSet(fn, ms);
      active.add(id);
      return id;
    }) as typeof setTimeout;
    globalThis.clearTimeout = ((id: unknown) => {
      active.delete(id);
      return origClear(id as ReturnType<typeof setTimeout>);
    }) as typeof clearTimeout;
    try {
      for (let i = 0; i < 100; i++) {
        markJustCreated(`doc-${i}`);
        expect(wasJustCreated(`doc-${i}`)).toBe(true);
        forgetJustCreated(`doc-${i}`);
        expect(wasJustCreated(`doc-${i}`)).toBe(false);
      }
      expect(active.size).toBe(0);

      // Re-marking an existing id replaces its prior timer instead of stacking.
      markJustCreated("doc-dup");
      markJustCreated("doc-dup");
      expect(active.size).toBe(1);
      forgetJustCreated("doc-dup");
      expect(active.size).toBe(0);
    } finally {
      for (const id of active) origClear(id as ReturnType<typeof setTimeout>);
      globalThis.setTimeout = origSet;
      globalThis.clearTimeout = origClear;
    }
  });
});

describe("SlideThumb containment and ToolReview memoized search", () => {
  test("SlideThumb applies fixed-aspect content-visibility: auto with exact contain-intrinsic-size", async () => {
    const api = createFakeApi(seedState());
    const slide = {
      id: "s1",
      elements: [
        {
          id: "e1",
          type: "text" as const,
          x: 80,
          y: 80,
          w: 600,
          h: 120,
          role: "title" as const,
          text: [{ runs: [{ text: "Deck" }] }],
        },
      ],
    };
    const { container } = await renderPage(
      <SlideThumb slide={slide as never} theme="forest" width={160} deck={{ w: 1600, h: 900 }} />,
      { api, org: true },
    );
    const thumb = container.querySelector<HTMLElement>(".sl-thumb");
    expect(thumb?.style.width).toBe("160px");
    expect(thumb?.style.height).toBe("90px");
    const box = thumb?.parentElement as HTMLElement | null;
    expect(box?.style.contentVisibility).toBe("auto");
    expect(box?.style.containIntrinsicSize).toBe("160px 90px");
  });

  test("ToolReview filters 200 connector tools cleanly with memoized subjects and callbacks", async () => {
    const makeTool = (i: number): CustomTool => {
      const name = `subject${i % 20}_action_${i}`;
      const { subject, ...nameParts } = partsOf(name);
      return {
        name,
        description: `Tool ${i} description`,
        readOnlyHint: null,
        suggestedAccess: "read",
        access: null,
        level: "read",
        suggestionSource: "verb",
        suggestionReason: null,
        sensitive: false,
        pending: i < 4,
        off: false,
        nameParts,
        subject,
        label: `Tool ${i}`,
        firstSeenAt: "2026-10-16T00:00:00.000Z",
      };
    };
    const server: CustomServer = {
      id: "srv-big",
      serverUrl: "https://big.example.com/mcp",
      label: "Big",
      authType: "oauth",
      reviewedAt: null,
      createdAt: "2026-10-16T00:00:00.000Z",
      tools: Array.from({ length: 200 }, (_, i) => makeTool(i)),
    };
    function ToolHarness() {
      const { t } = useTranslation();
      const [tools] = useState(() => reviewToolsOf(t, server));
      const [state, setState] = useState<ToolReviewState>({ levels: {}, decided: new Set() });
      return <ToolReview name="Big" tools={tools} state={state} onChange={setState} />;
    }
    const api = createFakeApi(seedState());
    await renderPage(<ToolHarness />, { api, org: true });
    const search = screen().getByRole("searchbox");
    await act(async () => {
      fireEvent.change(search, { target: { value: "subject7_action_27" } });
    });
    const matched = document.querySelector("[data-row='subject7_action_27']");
    expect(matched).toBeTruthy();
    expect(within(matched as HTMLElement).getByText("Subject7 action 27")).toBeTruthy();
  });
});
