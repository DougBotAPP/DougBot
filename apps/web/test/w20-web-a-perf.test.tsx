import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Agent, Organization, PhoneDevice, SocketLike } from "@dougbot/client";
import { watchSight } from "@dougbot/ui";
import { act, cleanup, render } from "@testing-library/react";
import { useRef } from "react";
import { AppProviders } from "@/app/providers";
import { ForgottenAttachment } from "@/chat/ForgottenAttachment";
import { ApprovalsLevelDialog, WorkspaceApprovalsRow } from "@/components/ApprovalsLevelDialog";
import { ArchivedChannelsDialog } from "@/components/ArchivedChannelsDialog";
import { AutoModelsRow } from "@/components/AutoModels";
import { QrPeekButton, QrPeekDialog } from "@/components/artifacts/QrPeek";
import { PhoneLive } from "@/components/devices/PhoneLive";
import { FirstRunCard } from "@/components/FirstRun";
import { GroupsNameDialog } from "@/components/GroupsNameDialog";
import { useSlidingIndicator, useSpecularPointer } from "@/components/lab/lab-motion";
import { useBoxSize } from "@/components/live/slides/useBoxSize";
import { OrgProvider } from "@/components/org-context";
import { createAppUpdateStore } from "@/lib/app-update";
import { mountTabLinkBridge } from "@/lib/extension-bridge";
import { webVitalsHost } from "@/lib/vitals";
import { createFakeApi, LODI_ID, meWithRole, ORG_ID, seedState, withRightHand } from "./fake-api";
import { makeServices } from "./render";

const WEB_SRC = join(import.meta.dir, "../src");
const readSrc = (rel: string) => readFileSync(join(WEB_SRC, rel), "utf8");

/** Mount into a detached container so geometry capture hooks never snapshot unit test probes. */
function renderDetached(ui: Parameters<typeof render>[0]) {
  const container = document.createElement("div");
  return render(ui, { container });
}

afterEach(() => {
  cleanup();
  localStorage.clear();
});

describe("boot and static split boundaries", () => {
  test("lazy shells do not statically import their heavy dependencies", () => {
    expect(readSrc("app/providers.tsx")).not.toContain('from "@/lib/app-update"');
    expect(readSrc("components/FirstRun.tsx")).not.toContain("ConnectFlow");
    expect(readSrc("components/FirstRun.tsx")).not.toContain("AgentSetup");
    expect(readSrc("components/artifacts/ShareDialog.tsx")).not.toContain("AgentAvatar");
    expect(readSrc("components/artifacts/ShareDialog.tsx")).not.toContain("who-sees.css");
    expect(readSrc("components/lab/RailSetup.tsx")).not.toContain("useWhatsApp");
    expect(readSrc("lib/web-push.ts")).not.toMatch(/import\s*\{[^}]*pushOpenFrom[^}]*\}\s*from\s*"\.\/push-open-core"/);
    expect(readSrc("lib/extension.ts")).not.toContain("./annotations");
    expect(readSrc("lib/extension.ts")).not.toMatch(/import\s*\{\s*cleanAnnotations/);
    expect(readSrc("app-shell/main.ts")).not.toMatch(/import\s*\{[^}]*signInCard[^}]*\}\s*from\s*"\.\/sign-in"/);
    expect(readSrc("components/devices/PhoneLive.tsx")).toContain('from "@/realtime/socket-factory"');
    expect(readSrc("components/devices/PhoneLive.tsx")).not.toContain('from "@/realtime/context"');
    expect(readSrc("components/live/useLiveRoomWeb.ts")).toContain('from "@/realtime/socket-factory"');
    expect(readSrc("components/live/useLiveRoomWeb.ts")).not.toContain('from "@/realtime/context"');
  });

  test("createAppUpdateStore defers localStorage.getItem until a card is offered", () => {
    const getItem = spyOn(Storage.prototype, "getItem");
    try {
      const store = createAppUpdateStore();
      expect(store.get()).toBeNull();
      expect(getItem).not.toHaveBeenCalled();

      store.found("1.0.0", "- Fast boot");
      expect(store.get()?.version).toBe("1.0.0");
      expect(getItem).toHaveBeenCalledTimes(1);
    } finally {
      getItem.mockRestore();
    }
  });

  test("AppProviders outside desktop does not read appUpdate localStorage on cold boot", () => {
    const getItem = spyOn(Storage.prototype, "getItem");
    try {
      const api = createFakeApi();
      const services = makeServices(api);
      renderDetached(
        <AppProviders services={services}>
          <span>boot</span>
        </AppProviders>,
      );
      const updateReads = getItem.mock.calls.filter((c) => c[0] === "dougbot.appUpdate.later");
      expect(updateReads).toHaveLength(0);
    } finally {
      getItem.mockRestore();
    }
  });
});

describe("query gating and closed-dialog avoidance", () => {
  test("FirstRunCard skips eager setup queries when run.state is none", async () => {
    const state = withRightHand(seedState(), { setup: null });
    const api = createFakeApi(state);
    const services = makeServices(api);
    const me = state.me!;
    const org = me.organizations[0] as Organization;
    const rightHand = state.agents.find((a) => a.id === LODI_ID) as Agent;

    let container!: HTMLElement;
    await act(async () => {
      container = renderDetached(
        <AppProviders services={services}>
          <OrgProvider org={org} me={me}>
            <FirstRunCard agent={rightHand} channelId="dm-1" />
          </OrgProvider>
        </AppProviders>,
      ).container;
      await Promise.resolve();
    });

    expect(container.innerHTML).toBe("");
    const calledMethods = new Set(state.calls.map((c) => c.method));
    expect(calledMethods.has("connectors.catalog")).toBe(false);
    expect(calledMethods.has("agents.brain")).toBe(false);
    expect(calledMethods.has("account.authConfig")).toBe(false);
    expect(calledMethods.has("chat.messages")).toBe(false);
  });

  test("AutoModelsRow and WorkspaceApprovalsRow skip queries when user lacks permission", () => {
    const state = seedState();
    meWithRole(state, ["post"]);
    const api = createFakeApi(state);
    const services = makeServices(api);
    const me = state.me!;
    const org = me.organizations[0] as Organization;

    const view = renderDetached(
      <AppProviders services={services}>
        <OrgProvider org={org} me={me}>
          <AutoModelsRow />
          <WorkspaceApprovalsRow />
        </OrgProvider>
      </AppProviders>,
    );

    expect(view.container.innerHTML).toBe("");
    const calledMethods = new Set(state.calls.map((c) => c.method));
    expect(calledMethods.has("models.list")).toBe(false);
    expect(calledMethods.has("orgs.settings")).toBe(false);
    expect(calledMethods.has("agents.list")).toBe(false);
  });

  test("WorkspaceApprovalsRow defers agents query while its dialog is closed", () => {
    const state = seedState();
    const api = createFakeApi(state);
    const services = makeServices(api);
    const me = state.me!;
    const org = me.organizations[0] as Organization;

    renderDetached(
      <AppProviders services={services}>
        <OrgProvider org={org} me={me}>
          <WorkspaceApprovalsRow />
        </OrgProvider>
      </AppProviders>,
    );

    const calledMethods = new Set(state.calls.map((c) => c.method));
    expect(calledMethods.has("agents.list")).toBe(false);
  });

  test("closed dialogs and ForgottenAttachment(kind=null) render nothing and skip filtering", () => {
    let filterCalls = 0;
    const files = new Proxy([] as never[], {
      get(target, prop, receiver) {
        if (prop === "filter") filterCalls++;
        return Reflect.get(target, prop, receiver);
      },
    });
    const view = renderDetached(
      <>
        <ForgottenAttachment
          kind={null}
          files={files}
          onFiles={() => {}}
          onFile={() => {}}
          onSendAnyway={() => {}}
          onClose={() => {}}
        />
        <ArchivedChannelsDialog open={false} onClose={() => {}} />
        <GroupsNameDialog open={false} onClose={() => {}} />
        <QrPeekDialog text="https://example.org" open={false} onClose={() => {}} />
        <ApprovalsLevelDialog
          open={false}
          onOpenChange={() => {}}
          description="d"
          value="risky"
          saving={false}
          onChoose={() => {}}
        />
      </>,
    );
    expect(view.container.innerHTML).toBe("");
    expect(filterCalls).toBe(0);
  });

  test("QrPeekButton defers blob download via whenQuiet and cancels on immediate unmount", async () => {
    let loads = 0;
    const load = async () => {
      loads++;
      return new Blob();
    };
    const view = renderDetached(<QrPeekButton load={load} />);
    expect(loads).toBe(0);
    view.unmount();
    await new Promise((r) => setTimeout(r, 10));
    expect(loads).toBe(0);
  });
});

describe("ADR 0228 sight pause, observers, and listener lifecycle", () => {
  test("PhoneLive pauses decoding/acks when sight is hidden and resumes with ack on present", async () => {
    const state = seedState();
    const api = createFakeApi(state);
    const sent: string[] = [];
    const sockets: SocketLike[] = [];
    const services = makeServices(api, undefined, () => {
      let readyState = 1;
      const sock: SocketLike = {
        get readyState() {
          return readyState;
        },
        onopen: null,
        onmessage: null,
        onclose: null,
        onerror: null,
        send: (data) => sent.push(String(data)),
        close: () => {
          readyState = 3;
        },
      };
      sockets.push(sock);
      return sock;
    });
    const me = state.me!;
    const org = me.organizations[0] as Organization;
    const phone: PhoneDevice = {
      id: "phone-1",
      name: "Pixel",
      platform: "android",
      online: true,
      mayUse: true,
      ownerUserId: me.user.id,
      status: { kind: "ready" },
    } as unknown as PhoneDevice;

    const origHidden = Object.getOwnPropertyDescriptor(document, "hidden");
    const origCreateBitmap = globalThis.createImageBitmap;
    let hidden = false;
    let bitmapCalls = 0;
    Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
    globalThis.createImageBitmap = (async () => {
      bitmapCalls++;
      return { width: 100, height: 200, close() {} } as unknown as ImageBitmap;
    }) as typeof createImageBitmap;

    const stopSight = watchSight();
    try {
      renderDetached(
        <AppProviders services={services}>
          <OrgProvider org={org} me={me}>
            <PhoneLive phone={phone} host="Mac" />
          </OrgProvider>
        </AppProviders>,
      );
      expect(sockets).toHaveLength(1);
      const sock = sockets[0]!;

      // Switch to hidden sight (ADR 0228).
      hidden = true;
      document.dispatchEvent(new Event("visibilitychange"));
      await act(async () => {
        sock.onmessage?.({ data: new ArrayBuffer(8) } as MessageEvent);
      });
      expect(bitmapCalls).toBe(0);
      expect(sent).toEqual([]);

      // Return to present sight: deferred ack is flushed immediately to resume the pacer.
      hidden = false;
      document.dispatchEvent(new Event("visibilitychange"));
      expect(sent).toEqual(['{"type":"ack"}']);
    } finally {
      stopSight();
      if (origHidden) Object.defineProperty(document, "hidden", origHidden);
      else delete (document as { hidden?: boolean }).hidden;
      globalThis.createImageBitmap = origCreateBitmap;
    }
  });

  test("useSlidingIndicator omits childList observation and useSpecularPointer detaches while hidden", () => {
    const observed: MutationObserverInit[] = [];
    const OrigMO = globalThis.MutationObserver;
    globalThis.MutationObserver = class FakeMO {
      observe(_target: Node, options?: MutationObserverInit) {
        observed.push(options ?? {});
      }
      disconnect() {}
      takeRecords() {
        return [];
      }
    } as unknown as typeof MutationObserver;

    const origHidden = Object.getOwnPropertyDescriptor(document, "hidden");
    const origMatch = window.matchMedia;
    let hidden = false;
    Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
    window.matchMedia = ((query: string) =>
      ({
        matches: false,
        media: query,
        onchange: null,
        addListener: () => {},
        removeListener: () => {},
        addEventListener: () => {},
        removeEventListener: () => {},
        dispatchEvent: () => false,
      }) as MediaQueryList) as typeof window.matchMedia;
    const addSpy = spyOn(document, "addEventListener");
    const removeSpy = spyOn(document, "removeEventListener");
    const stopSight = watchSight();

    try {
      function Probe() {
        const ref = useRef<HTMLDivElement>(null);
        useSlidingIndicator(
          ref,
          '.lab-rail__button[data-status="active"], .lab-rail__button[aria-expanded="true"]',
          "y",
        );
        useSpecularPointer(true);
        return <div ref={ref} />;
      }
      renderDetached(<Probe />);
      expect(observed).toHaveLength(1);
      expect(observed[0]?.childList).toBeUndefined();
      expect(observed[0]?.attributeFilter).toEqual(["aria-expanded", "data-status"]);

      const moveAdded = addSpy.mock.calls.filter((c) => c[0] === "pointermove").length;
      expect(moveAdded).toBeGreaterThanOrEqual(1);

      hidden = true;
      document.dispatchEvent(new Event("visibilitychange"));
      const moveRemoved = removeSpy.mock.calls.filter((c) => c[0] === "pointermove").length;
      expect(moveRemoved).toBeGreaterThanOrEqual(1);
    } finally {
      stopSight();
      addSpy.mockRestore();
      removeSpy.mockRestore();
      window.matchMedia = origMatch;
      globalThis.MutationObserver = OrigMO;
      if (origHidden) Object.defineProperty(document, "hidden", origHidden);
      else delete (document as { hidden?: boolean }).hidden;
    }
  });

  test("useBoxSize reads contentRect and coalesces ResizeObserver updates into one rAF", () => {
    const OrigRO = globalThis.ResizeObserver;
    const origRaf = globalThis.requestAnimationFrame;
    const origCancel = globalThis.cancelAnimationFrame;
    const roCallbacks: ResizeObserverCallback[] = [];
    const queue: FrameRequestCallback[] = [];

    globalThis.ResizeObserver = class FakeRO {
      constructor(cb: ResizeObserverCallback) {
        roCallbacks.push(cb);
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
    globalThis.requestAnimationFrame = (cb: FrameRequestCallback) => {
      queue.push(cb);
      return queue.length;
    };
    globalThis.cancelAnimationFrame = () => {};

    try {
      let latest = { w: 0, h: 0 };
      let clientWidthReads = 0;
      function BoxProbe() {
        const [ref, size] = useBoxSize<HTMLDivElement>();
        latest = size;
        return (
          <div
            ref={(node) => {
              if (node) {
                Object.defineProperty(node, "clientWidth", {
                  configurable: true,
                  get: () => {
                    clientWidthReads++;
                    return 100;
                  },
                });
                Object.defineProperty(node, "clientHeight", { configurable: true, get: () => 50 });
              }
              ref(node);
            }}
          />
        );
      }

      renderDetached(<BoxProbe />);
      const initialReads = clientWidthReads;
      expect(latest).toEqual({ w: 100, h: 50 });

      // Burst of 3 resize notifications coalesces to 1 rAF and reads contentRect directly.
      const fireRo = (width: number, height: number) => {
        for (const cb of roCallbacks)
          cb([{ contentRect: { width, height } } as ResizeObserverEntry], {} as ResizeObserver);
      };
      fireRo(200, 120);
      fireRo(320, 180);
      fireRo(480, 240);
      expect(queue).toHaveLength(1);
      expect(clientWidthReads).toBe(initialReads);

      act(() => {
        for (const cb of queue.splice(0, queue.length)) cb(0);
      });
      expect(latest).toEqual({ w: 480, h: 240 });
      expect(clientWidthReads).toBe(initialReads);
    } finally {
      globalThis.ResizeObserver = OrigRO;
      globalThis.requestAnimationFrame = origRaf;
      globalThis.cancelAnimationFrame = origCancel;
    }
  });

  test("webVitalsHost removes its visibilitychange listener after first hide", () => {
    const origVis = Object.getOwnPropertyDescriptor(document, "visibilityState");
    let vis: DocumentVisibilityState = "visible";
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => vis });
    const removeSpy = spyOn(document, "removeEventListener");
    try {
      const host = webVitalsHost();
      expect(host.startedAt()).toBe(0);
      vis = "hidden";
      document.dispatchEvent(new Event("visibilitychange"));
      expect(host.startedAt()).toBeNull();
      expect(removeSpy.mock.calls.some((c) => c[0] === "visibilitychange")).toBe(true);
    } finally {
      removeSpy.mockRestore();
      if (origVis) Object.defineProperty(document, "visibilityState", origVis);
      else delete (document as { visibilityState?: DocumentVisibilityState }).visibilityState;
    }
  });

  test("mountTabLinkBridge does not schedule 30s heartbeat interval when no tabLink is active", () => {
    const intervalSpy = spyOn(globalThis, "setInterval");
    try {
      const stop = mountTabLinkBridge({ post: () => true }, ORG_ID, () => () => {});
      expect(intervalSpy).not.toHaveBeenCalled();
      stop();
    } finally {
      intervalSpy.mockRestore();
    }
  });
});
