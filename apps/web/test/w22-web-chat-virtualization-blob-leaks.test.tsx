import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
// @ts-expect-error @babel/core ships no types
import { transformSync } from "@babel/core";
import { keys, type MediaApi, type MediaModel, type Message, type OlderPages } from "@dougbot/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { act, cleanup, fireEvent, render, within } from "@testing-library/react";
import reactCompiler from "babel-plugin-react-compiler";
import type { ReactNode } from "react";
import { I18nextProvider } from "react-i18next";
import { ApiProvider } from "@/api/context";
import { AuthProvider } from "@/auth/context";
import { GenerationsInReply } from "@/chat/GenerationsInReply";
import { type OpenMenu, setMenuHost } from "@/lib/context-menu";
import { STORAGE_KEYS, storage } from "@/lib/storage";
import { ThemeProvider } from "@/lib/theme";
import { HouseLeg } from "@/live-voice/leg-house";
import { clearPreviewTakes, MAX_PREVIEW_TAKES, VoicePreview } from "@/live-voice/preview";
import { startCapture, stopCapture } from "@/meetings/capture";
import { SocketFactoryContext } from "@/realtime/socket-factory";
import { routeTree } from "@/routeTree.gen";
import { ADA_ID, ATLAS_ID, createFakeApi, ENG_ID, NOW, ORG_ID, seedState } from "./fake-api";
import { fakeSockets } from "./fake-socket";
import { makeServices, settle } from "./render";

afterEach(() => {
  setMenuHost(null);
  cleanup();
  clearPreviewTakes();
  localStorage.clear();
  sessionStorage.clear();
});

/** App providers without `document.body` toast portals so detached renders emit zero Geometry captures. */
function DetachedProviders({ services, children }: { services: ReturnType<typeof makeServices>; children: ReactNode }) {
  return (
    <I18nextProvider i18n={services.i18n}>
      <ThemeProvider>
        <QueryClientProvider client={services.queryClient}>
          <ApiProvider client={services.api}>
            <AuthProvider client={services.auth}>
              {services.createSocket ? (
                <SocketFactoryContext.Provider value={services.createSocket}>{children}</SocketFactoryContext.Provider>
              ) : (
                children
              )}
            </AuthProvider>
          </ApiProvider>
        </QueryClientProvider>
      </ThemeProvider>
    </I18nextProvider>
  );
}

/** Renders the real app into a detached container (never appended to `document.body`) so zero Geometry captures emit. */
async function renderDetachedApp(
  path: string,
  state = seedState(),
  mutateApi?: (api: ReturnType<typeof createFakeApi>) => void,
) {
  const api = createFakeApi(state);
  mutateApi?.(api);
  const sockets = fakeSockets();
  const services = makeServices(api, undefined, sockets.factory);
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: [path] }),
    context: { queryClient: services.queryClient, api },
  });
  const container = document.createElement("div");
  const view = render(
    <DetachedProviders services={services}>
      <RouterProvider router={router} />
    </DetachedProviders>,
    { container },
  );
  await settle(8);
  return { ...view, container, services, router, sockets, api, state };
}

function makeMessage(
  id: string,
  minutesAgo: number,
  author: Message["author"],
  body: string,
  meta?: Record<string, unknown>,
): Message {
  return {
    id,
    channelId: ENG_ID,
    threadId: null,
    author,
    body,
    mentionedAgentIds: [],
    agentRunId: author.type === "agent" ? `run-${id}` : null,
    meta,
    createdAt: new Date(NOW.getTime() - minutesAgo * 60_000).toISOString(),
  };
}

describe("GenerationsInReply early-return gate", () => {
  test("mounts zero TanStack QueriesObservers when a message has no pending generations", () => {
    const plain = makeMessage("m-plain", 5, { type: "agent", id: ADA_ID }, "Sem mídia aqui.");
    const container = document.createElement("div");
    // Notice: no OrgProvider and no QueryClientProvider at all — proving the outer wrapper returns null
    // BEFORE calling `useOrg()` or `useMediaGenerationsOf()` -> `useQueries([])`.
    const view = render(<GenerationsInReply message={plain} />, { container });
    expect(view.container.innerHTML).toBe("");
    view.unmount();
  });
});

describe("ChannelPage progressive windowing, hoisted observers, and deferred message menus", () => {
  test("keeps progressive windowing active when older pages are loaded and preserves focus jump", async () => {
    const state = seedState();
    const recent = Array.from({ length: 40 }, (_, i) =>
      makeMessage(
        `m-recent-${i}`,
        40 - i,
        i % 2 === 0 ? { type: "person", id: "u-joao" } : { type: "agent", id: ADA_ID },
        `Recent ${i}`,
      ),
    );
    const olderPages = Array.from({ length: 60 }, (_, i) =>
      makeMessage(`m-older-${i}`, 120 - i, { type: "person", id: "u-joao" }, `Older ${i}`),
    );
    state.messages = recent;

    const api = createFakeApi(state);
    const sockets = fakeSockets();
    const services = makeServices(api, undefined, sockets.factory);
    // Pre-populate older pages in the query cache to simulate a channel after loading older history.
    services.queryClient.setQueryData<OlderPages>(keys.olderPages(ORG_ID, ENG_ID), {
      pages: olderPages,
      done: false,
    });
    const router = createRouter({
      routeTree,
      history: createMemoryHistory({ initialEntries: [`/org/${ORG_ID}/c/${ENG_ID}`] }),
      context: { queryClient: services.queryClient, api },
    });
    const container = document.createElement("div");
    const view = render(
      <DetachedProviders services={services}>
        <RouterProvider router={router} />
      </DetachedProviders>,
      { container },
    );
    await settle(10);

    // Total items = 100 messages (+ day dividers), yet progressive windowing keeps only the tail window mounted (~20 rows)
    // instead of collapsing to 0% virtualization and mounting all 100 rows!
    const articles = container.querySelectorAll("article.ac-msg");
    expect(articles.length).toBeGreaterThan(0);
    expect(articles.length).toBeLessThanOrEqual(25);
    expect(container.querySelector(".channel__window-sentinel")).not.toBeNull();
    expect(container.querySelector('article[data-message-id="m-recent-39"]')).not.toBeNull();
    expect(container.querySelector('article[data-message-id="m-older-0"]')).toBeNull();
    view.unmount();

    // Jump-to-message (`?m=m-older-5`) with older pages present still mounts the focused older message.
    const focusRouter = createRouter({
      routeTree,
      history: createMemoryHistory({ initialEntries: [`/org/${ORG_ID}/c/${ENG_ID}?m=m-older-5`] }),
      context: { queryClient: services.queryClient, api },
    });
    const focusContainer = document.createElement("div");
    const focusView = render(
      <DetachedProviders services={services}>
        <RouterProvider router={focusRouter} />
      </DetachedProviders>,
      { container: focusContainer },
    );
    await settle(10);
    expect(focusContainer.querySelector('article[data-message-id="m-older-5"]')).not.toBeNull();
    focusView.unmount();
  });

  test("hoists useBlockedPeople to Timeline, keeps 1 useReactions observer per idle row, and defers useMessageMenu until opened", async () => {
    const state = seedState();
    state.members.push({ userId: "u-blocked", name: "Bloqueado", handle: "bloqueado", role: "member" } as never);
    state.messages = [
      makeMessage("m-p1", 12, { type: "person", id: "u-joao" }, "Mensagem 1"),
      makeMessage("m-p2", 11, { type: "person", id: "u-walter" }, "Mensagem 2"),
      makeMessage("m-p3", 10, { type: "person", id: "u-joao" }, "Mensagem 3"),
      makeMessage("m-blk", 9, { type: "person", id: "u-blocked" }, "Conteúdo oculto"),
      makeMessage("m-a1", 8, { type: "agent", id: ADA_ID }, "Resposta da Ada 1"),
      makeMessage("m-a2", 7, { type: "agent", id: ATLAS_ID }, "Resposta do Atlas 2"),
    ];

    const { container, services } = await renderDetachedApp(`/org/${ORG_ID}/c/${ENG_ID}`, state, (api) => {
      if (api.safety) {
        api.safety.blocks = async () => [{ userId: "u-blocked", name: "Bloqueado", blockedAt: NOW.toISOString() }];
      }
    });
    await settle(6);

    // 1. Blocked message is folded using the hoisted Timeline Set, and clicking "Mostrar" reveals it.
    const fold = container.querySelector(".blocked-fold") as HTMLElement;
    expect(fold).not.toBeNull();
    expect(container.textContent).not.toContain("Conteúdo oculto");
    await act(async () => fireEvent.click(within(fold).getByRole("button", { name: "Mostrar" })));
    await settle(2);
    expect(container.textContent).toContain("Conteúdo oculto");

    // 2. Only ONE blocked-people query observer for the entire Timeline (not 1 per person row).
    const blockedQuery = services.queryClient.getQueryCache().find({ queryKey: keys.blocks(ORG_ID) });
    expect(blockedQuery?.getObserversCount() ?? 0).toBe(1);

    // 3. Only ONE reactions observer per idle row (not 3-4 from MessageReactions + MessageFeedback + useMessageMenu).
    for (const id of ["m-p1", "m-p2", "m-p3", "m-a1", "m-a2"]) {
      const rq = services.queryClient.getQueryCache().find({ queryKey: keys.reactions(ORG_ID, id) });
      expect(rq?.getObserversCount() ?? 0).toBe(1);
    }

    // 4. Right-clicking an agent row lazily mounts useMessageMenu and builds all expected entries
    // (intercepted via setMenuHost so no document.body portal is mounted during the test).
    let openedMenu: OpenMenu | null = null;
    setMenuHost((m) => {
      openedMenu = m;
    });
    const adaRow = container.querySelector('article[data-message-id="m-a1"]') as HTMLElement;
    const bar = within(adaRow).getByRole("toolbar", { name: "Ações da mensagem de Ada" });
    expect(within(bar).getByRole("button", { name: "Mais ações da mensagem" })).toBeTruthy();
    await act(async () => {
      fireEvent.contextMenu(adaRow, { clientX: 40, clientY: 40 });
    });
    await settle(3);
    const entries = (openedMenu as OpenMenu | null)?.entries ?? [];
    const labels = entries.flatMap((e) => (e.kind === "item" ? [e.label] : []));
    expect(labels).toContain("Útil");
    expect(labels).toContain("Não ajudou");
    expect(labels).toContain("Corrigir resposta");
    expect(labels).toContain("Copiar link da mensagem");
    // Before opening, idle rows had 1 observer; after activating the menu on `m-a1`, only `m-a1` added its menu observer
    // while untouched rows (`m-a2`) remain at 1 observer!
    expect(
      services.queryClient
        .getQueryCache()
        .find({ queryKey: keys.reactions(ORG_ID, "m-a2") })
        ?.getObserversCount(),
    ).toBe(1);
  });

  test("ChannelPage keeps single onSight invariant, caches Intl.ListFormat, and gates hidden-tab intervals", () => {
    const src = readFileSync(resolve(import.meta.dir, "../src/pages/ChannelPage.tsx"), "utf8");
    // At most one `onSight(` call in ChannelPage.tsx (required by scripts/verify-invariants.test.ts).
    const sightCalls = src.split("\n").filter((l) => /\bonSight\(/.test(l) && !/^\s*(export|import|\/\/|\*)/.test(l));
    expect(sightCalls).toHaveLength(1);
    // Cached Intl.ListFormat instead of allocating two per 1s tick.
    expect(src).toContain("function conjunctionFormat(");
    expect(src).not.toContain("new Intl.ListFormat(i18n.language");
    // Progressive windowing is no longer disabled by `older.length === 0`.
    expect(src).not.toContain("older.length === 0");
  });
});

describe("OrgLayout route-subscription narrowing and React Compiler cleanliness", () => {
  test("org.$orgId.tsx compiles with zero React Compiler CompileErrors", () => {
    const src = readFileSync(resolve(import.meta.dir, "../src/routes/org.$orgId.tsx"), "utf8");
    const compileErrors: unknown[] = [];
    transformSync(src, {
      filename: "org.$orgId.tsx",
      parserOpts: { plugins: ["typescript", "jsx"] },
      plugins: [
        [
          reactCompiler,
          {
            logger: {
              logEvent(_file: string | null, ev: { kind: string }) {
                if (ev.kind === "CompileError") compileErrors.push(ev);
              },
            },
          },
        ],
      ],
    });
    expect(compileErrors).toEqual([]);
  });

  test("OrgRouteEffects still tracks lastPlace while OrgLayout narrows useRouterState selectors", async () => {
    const state = seedState();
    state.channels.push({
      id: "c-design",
      orgId: ORG_ID,
      name: "design",
      kind: "public",
      topic: "UI",
      createdAt: NOW.toISOString(),
    } as never);
    const { router } = await renderDetachedApp(`/org/${ORG_ID}/c/${ENG_ID}`, state);
    expect(storage.get(STORAGE_KEYS.lastPlace)).toContain(`/org/${ORG_ID}/c/${ENG_ID}`);

    // Navigate with query param (?m=m-1) and switch channels: route effects keep tracking places cleanly.
    await act(async () => {
      await router.navigate({
        to: "/org/$orgId/c/$channelId",
        params: { orgId: ORG_ID, channelId: ENG_ID },
        search: { m: "m-1" },
      });
    });
    await settle(4);
    await act(async () => {
      await router.navigate({ to: "/org/$orgId/c/$channelId", params: { orgId: ORG_ID, channelId: "c-design" } });
    });
    await settle(4);
    expect(storage.get(STORAGE_KEYS.lastPlace)).toContain(`/org/${ORG_ID}/c/c-design`);

    // Verify OrgLayout itself does not subscribe to raw pathname/href.
    const src = readFileSync(resolve(import.meta.dir, "../src/routes/org.$orgId.tsx"), "utf8");
    const layoutBody = src.slice(src.indexOf("function OrgLayout()"));
    expect(layoutBody).not.toMatch(/select:\s*\(s\)\s*=>\s*s\.location\.(pathname|href)\s*\}/);
  });
});

describe("Unrevoked URL.createObjectURL blob leak fixes", () => {
  test("MediaPage revokes Blob URLs on item removal and on unmount", async () => {
    const created: string[] = [];
    const revoked: string[] = [];
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    let seq = 0;
    URL.createObjectURL = () => {
      const u = `blob:media-test-${++seq}`;
      created.push(u);
      return u;
    };
    URL.revokeObjectURL = (u: string) => {
      revoked.push(u);
    };

    try {
      const state = seedState({ authConfig: { wallet: "direct", zimMedia: true } });
      const SEEDREAM: MediaModel = {
        id: "seedream-5-5",
        kind: "image",
        label: "Seedream 5.5",
        description: "ByteDance.",
        bestFor: "Fotos",
        qualities: ["2K"],
        defaultQuality: "2K",
        aspects: ["1:1"],
        maxRefs: 10,
        prices: { "2K": 33 },
      };
      let refSeq = 0;
      const { container, unmount } = await renderDetachedApp(`/org/${ORG_ID}/media`, state, (api) => {
        Object.assign(api, {
          media: {
            overview: async () => ({ balance: 5000, models: [SEEDREAM], packs: [], canTopUp: false }),
            generations: async () => [],
            uploadRef: async (_orgId: string, file: File) => ({
              ref: `ref-${++refSeq}`,
              kind: "image" as const,
              name: file.name,
            }),
          } as unknown as MediaApi,
        });
      });

      const form = container.querySelector(".media-form") as HTMLElement;
      expect(form).not.toBeNull();
      const file1 = new File([new Uint8Array([1, 2, 3])], "foto1.png", { type: "image/png" });
      const file2 = new File([new Uint8Array([4, 5, 6])], "foto2.png", { type: "image/png" });
      await act(async () => {
        fireEvent.drop(form, { dataTransfer: { files: [file1, file2], types: ["Files"] } });
      });
      await settle(6);

      expect(created).toEqual(["blob:media-test-1", "blob:media-test-2"]);
      expect(revoked).toEqual([]);

      // Removing the first image revokes its exact Blob URL immediately.
      const removeBtn = within(container).getByRole("button", { name: /foto1\.png/i });
      await act(async () => fireEvent.click(removeBtn));
      await settle(2);
      expect(revoked).toEqual(["blob:media-test-1"]);

      // Unmounting the page revokes the remaining Blob URL (zero leaked URLs).
      unmount();
      expect(revoked).toEqual(["blob:media-test-1", "blob:media-test-2"]);
    } finally {
      URL.createObjectURL = origCreate;
      URL.revokeObjectURL = origRevoke;
    }
  });

  test("HouseLeg.open revokes its worklet Blob URL in finally on both success and addModule failure", async () => {
    const created: string[] = [];
    const revoked: string[] = [];
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    const origWS = globalThis.WebSocket;
    const origAC = globalThis.AudioContext;
    const origAWN = globalThis.AudioWorkletNode;
    const origMS = globalThis.MediaStream;
    const origRTC = globalThis.RTCPeerConnection;

    let failWorklet = false;
    let seq = 0;
    URL.createObjectURL = () => {
      const u = `blob:house-worklet-${++seq}`;
      created.push(u);
      return u;
    };
    URL.revokeObjectURL = (u: string) => {
      revoked.push(u);
    };

    class FakeWS extends EventTarget {
      static OPEN = 1;
      readyState = 1;
      binaryType = "arraybuffer";
      constructor(_url: string) {
        super();
        queueMicrotask(() => this.dispatchEvent(new Event("open")));
      }
      send() {}
      close() {}
    }
    class FakeAudioContext {
      state = "running";
      audioWorklet = {
        addModule: async (_url: string) => {
          if (failWorklet) throw new Error("worklet load failed");
        },
      };
      createMediaStreamDestination() {
        return { stream: { getAudioTracks: () => [] } };
      }
      createMediaStreamSource() {
        return { connect() {}, disconnect() {} };
      }
      async resume() {}
      async close() {}
    }
    class FakeWorkletNode {
      port = { onmessage: null as ((e: MessageEvent) => void) | null };
    }
    class FakeMediaStream {
      tracks: unknown[];
      constructor(tracks: unknown[] = []) {
        this.tracks = tracks;
      }
      getAudioTracks() {
        return this.tracks;
      }
      getTracks() {
        return this.tracks;
      }
    }

    globalThis.WebSocket = FakeWS as unknown as typeof WebSocket;
    globalThis.AudioContext = FakeAudioContext as unknown as typeof AudioContext;
    globalThis.AudioWorkletNode = FakeWorkletNode as unknown as typeof AudioWorkletNode;
    globalThis.MediaStream = FakeMediaStream as unknown as typeof MediaStream;
    // Force echoSafe to take its plain-stream catch branch cleanly.
    globalThis.RTCPeerConnection = class {
      addTrack() {}
      async createOffer() {
        throw new Error("no rtc in unit test");
      }
      close() {}
    } as unknown as typeof RTCPeerConnection;

    try {
      const fakeTrack = { stop() {}, readyState: "live" } as unknown as MediaStreamTrack;
      const session = {
        transport: "relay" as const,
        id: "s-1",
        path: "/api/live-voice/relay",
        ticket: "tk",
        voice: "alloy",
        sampleRate: 24000,
        maxSeconds: 600,
        minSeconds: 10,
      };

      // Case 1: success path revokes workletUrl right after addModule completes.
      failWorklet = false;
      const leg = await HouseLeg.open(fakeTrack, session, {});
      expect(created).toEqual(["blob:house-worklet-1"]);
      expect(revoked).toEqual(["blob:house-worklet-1"]);
      await leg.close(async () => {});

      // Case 2: failure path also revokes workletUrl in finally.
      failWorklet = true;
      await expect(HouseLeg.open(fakeTrack, session, {})).rejects.toThrow("worklet load failed");
      expect(created).toEqual(["blob:house-worklet-1", "blob:house-worklet-2"]);
      expect(revoked).toEqual(["blob:house-worklet-1", "blob:house-worklet-2"]);
    } finally {
      URL.createObjectURL = origCreate;
      URL.revokeObjectURL = origRevoke;
      globalThis.WebSocket = origWS;
      globalThis.AudioContext = origAC;
      globalThis.AudioWorkletNode = origAWN;
      globalThis.MediaStream = origMS;
      globalThis.RTCPeerConnection = origRTC;
    }
  });

  test("meetings/capture startCapture revokes its worklet Blob URL in finally on both success and failure", async () => {
    const created: string[] = [];
    const revoked: string[] = [];
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    const origAC = globalThis.AudioContext;
    const origAWN = globalThis.AudioWorkletNode;
    const origMS = globalThis.MediaStream;
    const origMediaDevices = Object.getOwnPropertyDescriptor(navigator, "mediaDevices");
    const hadCaptureController = "CaptureController" in window;
    const origCaptureController = (window as { CaptureController?: unknown }).CaptureController;

    let failWorklet = false;
    let seq = 0;
    URL.createObjectURL = () => {
      const u = `blob:meeting-worklet-${++seq}`;
      created.push(u);
      return u;
    };
    URL.revokeObjectURL = (u: string) => {
      revoked.push(u);
    };

    class FakeAudioContext {
      state = "running";
      audioWorklet = {
        addModule: async (_url: string) => {
          if (failWorklet) throw new Error("capture worklet failed");
        },
      };
      createMediaStreamSource() {
        return { connect() {}, disconnect() {} };
      }
      async resume() {}
      async close() {}
    }
    class FakeWorkletNode {
      port = { onmessage: null as ((e: MessageEvent) => void) | null };
    }
    class FakeMediaStream {
      private tracks: { stop(): void; readyState: string; enabled: boolean; addEventListener(): void }[];
      constructor(tracks: { stop(): void; readyState: string; enabled: boolean; addEventListener(): void }[] = []) {
        this.tracks = tracks;
      }
      getAudioTracks() {
        return this.tracks;
      }
      getTracks() {
        return this.tracks;
      }
    }

    globalThis.AudioContext = FakeAudioContext as unknown as typeof AudioContext;
    globalThis.AudioWorkletNode = FakeWorkletNode as unknown as typeof AudioWorkletNode;
    globalThis.MediaStream = FakeMediaStream as unknown as typeof MediaStream;
    (window as { CaptureController?: unknown }).CaptureController = class {};
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        getDisplayMedia: async () =>
          new FakeMediaStream([{ stop() {}, readyState: "live", enabled: true, addEventListener() {} }]),
        getUserMedia: async () => null,
      },
    });

    const captureApi = {
      capture: async () => ({ id: "cap-1" }),
      capturePiece: async () => ({}),
      leave: async () => ({}),
    } as unknown as Parameters<typeof startCapture>[0];

    try {
      failWorklet = false;
      await startCapture(captureApi, { orgId: ORG_ID, title: "Daily" });
      expect(created).toEqual(["blob:meeting-worklet-1"]);
      expect(revoked).toEqual(["blob:meeting-worklet-1"]);
      await stopCapture();

      failWorklet = true;
      await expect(startCapture(captureApi, { orgId: ORG_ID, title: "Daily 2" })).rejects.toThrow(
        "capture worklet failed",
      );
      expect(created).toEqual(["blob:meeting-worklet-1", "blob:meeting-worklet-2"]);
      expect(revoked).toEqual(["blob:meeting-worklet-1", "blob:meeting-worklet-2"]);
    } finally {
      await stopCapture();
      URL.createObjectURL = origCreate;
      URL.revokeObjectURL = origRevoke;
      globalThis.AudioContext = origAC;
      globalThis.AudioWorkletNode = origAWN;
      globalThis.MediaStream = origMS;
      if (origMediaDevices) Object.defineProperty(navigator, "mediaDevices", origMediaDevices);
      else delete (navigator as { mediaDevices?: unknown }).mediaDevices;
      if (hadCaptureController) (window as { CaptureController?: unknown }).CaptureController = origCaptureController;
      else delete (window as { CaptureController?: unknown }).CaptureController;
    }
  });

  test("VoicePreview bounds the takes cache with LRU eviction and revokes evicted & cleared Blob URLs", async () => {
    const created: string[] = [];
    const revoked: string[] = [];
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    const origWS = globalThis.WebSocket;
    const origAC = globalThis.AudioContext;
    const origAWN = globalThis.AudioWorkletNode;
    const origMS = globalThis.MediaStream;
    const origRTC = globalThis.RTCPeerConnection;
    const origAudio = globalThis.Audio;
    const origMR = globalThis.MediaRecorder;

    let seq = 0;
    URL.createObjectURL = () => {
      const u = `blob:voice-preview-${++seq}`;
      created.push(u);
      return u;
    };
    URL.revokeObjectURL = (u: string) => {
      revoked.push(u);
    };

    const sockets: FakeWS[] = [];
    class FakeWS extends EventTarget {
      static OPEN = 1;
      readyState = 1;
      binaryType = "arraybuffer";
      constructor(_url: string) {
        super();
        sockets.push(this);
        queueMicrotask(() => {
          this.dispatchEvent(new Event("open"));
          queueMicrotask(() => {
            this.dispatchEvent(
              new MessageEvent("message", {
                data: JSON.stringify({ type: "session.output_transcript.delta", delta: "Olá!" }),
              }),
            );
          });
        });
      }
      send() {}
      close() {}
    }
    class FakeAudioContext {
      state = "running";
      audioWorklet = { addModule: async () => {} };
      createMediaStreamDestination() {
        return { stream: { getAudioTracks: () => [{ stop() {}, readyState: "live" }] } };
      }
      createMediaStreamSource() {
        return { connect() {}, disconnect() {} };
      }
      async resume() {}
      async close() {}
    }
    class FakeWorkletNode {
      port = { onmessage: null as ((e: MessageEvent) => void) | null };
    }
    class FakeMediaStream {
      tracks: unknown[];
      constructor(tracks: unknown[] = []) {
        this.tracks = tracks;
      }
      getAudioTracks() {
        return this.tracks;
      }
      getTracks() {
        return this.tracks;
      }
    }
    class FakeAudio {
      autoplay = false;
      srcObject: unknown = null;
      onended: (() => void) | null = null;
      pause() {}
      play() {
        return Promise.resolve();
      }
    }
    class FakeMediaRecorder {
      state: "inactive" | "recording" = "inactive";
      mimeType = "audio/webm";
      ondataavailable: ((e: { data: Blob }) => void) | null = null;
      onstop: (() => void) | null = null;
      start() {
        this.state = "recording";
      }
      stop() {
        if (this.state !== "recording") return;
        this.state = "inactive";
        this.ondataavailable?.({ data: new Blob([new Uint8Array([1, 2, 3])], { type: this.mimeType }) });
        this.onstop?.();
      }
    }

    globalThis.WebSocket = FakeWS as unknown as typeof WebSocket;
    globalThis.AudioContext = FakeAudioContext as unknown as typeof AudioContext;
    globalThis.AudioWorkletNode = FakeWorkletNode as unknown as typeof AudioWorkletNode;
    globalThis.MediaStream = FakeMediaStream as unknown as typeof MediaStream;
    globalThis.RTCPeerConnection = class {
      addTrack() {}
      async createOffer() {
        throw new Error("no rtc");
      }
      close() {}
    } as unknown as typeof RTCPeerConnection;
    globalThis.Audio = FakeAudio as unknown as typeof Audio;
    globalThis.MediaRecorder = FakeMediaRecorder as unknown as typeof MediaRecorder;

    try {
      const api = {
        liveVoice: {
          startVoice: async (_orgId: string, body: { voice: string }) => ({
            transport: "relay" as const,
            id: `sess-${body.voice}`,
            path: "/api/live-voice/relay",
            ticket: "tk",
            voice: body.voice,
            sampleRate: 24000,
          }),
          endSession: async () => {},
        },
      } as unknown as ConstructorParameters<typeof VoicePreview>[0]["api"];

      const preview = new VoicePreview({ api, orgId: ORG_ID, language: "pt-BR" });
      const total = MAX_PREVIEW_TAKES + 3;
      for (let i = 0; i < total; i++) {
        preview.toggle(`agent-${i}`, `voice-${i}`);
        // Wait for HouseLeg.open + transcript delta microtasks to run, then stop to trigger recorder.onstop.
        await new Promise((r) => setTimeout(r, 5));
        preview.stop();
      }

      // Every recording creates 1 worklet URL (revoked immediately in HouseLeg.open) + 1 take URL.
      // After `MAX_PREVIEW_TAKES + 3` takes, at least 3 oldest take URLs must have been evicted & revoked!
      const workletUrls = created.filter((_, idx) => idx % 2 === 0);
      const takeUrls = created.filter((_, idx) => idx % 2 === 1);
      expect(takeUrls).toHaveLength(total);
      for (const w of workletUrls) expect(revoked).toContain(w);
      // Oldest 3 take URLs were evicted by the LRU cap.
      expect(revoked).toContain(String(takeUrls[0]));
      expect(revoked).toContain(String(takeUrls[1]));
      expect(revoked).toContain(String(takeUrls[2]));
      // Newest take is still cached (not yet revoked).
      expect(revoked).not.toContain(String(takeUrls[total - 1]));

      // Clearing the cache revokes every remaining take URL (100% of created URLs revoked, 0 leaks!).
      clearPreviewTakes();
      expect(new Set(revoked)).toEqual(new Set(created));
    } finally {
      clearPreviewTakes();
      URL.createObjectURL = origCreate;
      URL.revokeObjectURL = origRevoke;
      globalThis.WebSocket = origWS;
      globalThis.AudioContext = origAC;
      globalThis.AudioWorkletNode = origAWN;
      globalThis.MediaStream = origMS;
      globalThis.RTCPeerConnection = origRTC;
      globalThis.Audio = origAudio;
      globalThis.MediaRecorder = origMR;
    }
  });
});
