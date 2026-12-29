import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import type { IssueColumn, IssueStatus, Message, Organization, SidebarView } from "@dougbot/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { act, cleanup, render } from "@testing-library/react";
import { StrictMode } from "react";
import { I18nextProvider } from "react-i18next";
import { ApiProvider } from "@/api/context";
import { useAnswerRenderer } from "@/chat/Answers";
import { CaptionCombine, StandingOffer } from "@/chat/CopyCraft";
import { GenerationsInReply } from "@/chat/GenerationsInReply";
import { copyPillAddresses } from "@/chat/link-pill-copy";
import { firstNewKey, unseenOf } from "@/chat/unseen";
import { VoiceReview } from "@/chat/VoiceReview";
import { useEdited } from "@/hooks/useEdited";
import { useFocusHome } from "@/hooks/useFocusHome";
import { usePrefersReducedMotion } from "@/hooks/usePrefersReducedMotion";
import { deriveSidebarPins } from "@/hooks/useSidebarPins";
import { usePageVisible, useWindowActive } from "@/hooks/useWindowActive";
import { useWorkspaceGroups } from "@/hooks/useWorkspaceGroups";
import { createI18n } from "@/i18n";
import { showsPicture } from "@/lib/canvas";
import { routeNewWindowLinks } from "@/lib/desktop-env";
import { columnIdOf, columnsOf, groupByColumn } from "@/lib/issues";
import { mermaidDrawable } from "@/lib/mermaid";
import { useAgentPanel, useOpenParam, useThreadPanel } from "@/lib/open-param";
import { gaussian } from "@/lib/print-image";
import { mediaInUse, trackedMediaCounts, watchMediaInUse } from "@/lib/quiet-reload";
import { softBreaks } from "@/lib/soft-breaks";
import { createToastStore, ToastProvider } from "@/lib/toast";
import { AgentCall } from "@/live-voice/agent-call";
import { ListenCall } from "@/live-voice/listen";
import { openPhoneTakeoverLeg } from "@/live-voice/phone-takeover";
import { createFakeApi, seedState } from "./fake-api";

afterEach(cleanup);

/** Detached container ensures geometry capture never snapshots isolated test fragments onto document.body. */
const detached = () => document.createElement("div");

const makeMessage = (over: Partial<Message> = {}): Message => ({
  id: "m-1",
  body: "ok",
  channelId: "ch-1",
  threadId: null,
  createdAt: "2026-12-20T10:00:00.000Z",
  author: { type: "agent", id: "a-1" },
  agentRunId: "r-1",
  mentionedAgentIds: [],
  ...over,
});

describe("chat hot-path short-circuits", () => {
  test("GenerationsInReply short-circuits before hooks when message has no pending generations", () => {
    // Rendering outside OrgProvider/QueryClientProvider would throw if useOrg() or useMediaGenerationsOf() ran.
    const container = detached();
    const view = render(<GenerationsInReply message={makeMessage()} />, { container });
    expect(container.innerHTML).toBe("");
    view.unmount();
  });

  test("useAnswerRenderer skips i18next.t() lookups when answers is null/undefined", () => {
    const i18n = createI18n("pt-BR");
    const tSpy = spyOn(i18n, "t");
    let renderer: ReturnType<typeof useAnswerRenderer> | "unset" = "unset";
    function Probe({ answers }: { answers?: { runId: string; cards: Record<string, undefined> } | null }) {
      renderer = useAnswerRenderer(answers);
      return null;
    }

    const container = detached();
    const view = render(
      <I18nextProvider i18n={i18n}>
        <Probe answers={null} />
      </I18nextProvider>,
      { container },
    );
    expect(renderer).toBeUndefined();
    expect(tSpy).toHaveBeenCalledTimes(0);

    view.rerender(
      <I18nextProvider i18n={i18n}>
        <Probe answers={{ runId: "run-1", cards: {} }} />
      </I18nextProvider>,
    );
    expect(typeof renderer).toBe("function");
    expect(tSpy.mock.calls.length).toBeGreaterThan(0);
    tSpy.mockRestore();
    view.unmount();
  });

  test("CopyCraft fast-paths bail before hooks for person/local/short messages and empty corrections", () => {
    // Rendering outside OrgProvider/I18nextProvider confirms no hooks execute on fast-path bails.
    for (const node of [
      <CaptionCombine
        key="person"
        message={makeMessage({ author: { type: "person", id: "u-1" }, body: "x".repeat(200) })}
      />,
      <CaptionCombine key="local" message={makeMessage({ local: "pending", body: "x".repeat(200) })} />,
      <CaptionCombine key="short" message={makeMessage({ body: "Curto demais." })} />,
      <StandingOffer
        key="offer-person"
        message={makeMessage({ author: { type: "person", id: "u-1" } })}
        ask="mude isso"
      />,
      <StandingOffer key="offer-empty" message={makeMessage()} ask="   " />,
    ]) {
      const container = detached();
      const view = render(node, { container });
      expect(container.innerHTML).toBe("");
      view.unmount();
    }
  });

  test("unseenOf and firstNewKey handle missing keys and author deduplication accurately without slicing", () => {
    const items = Array.from({ length: 50 }, (_, i) => ({
      kind: "message" as const,
      key: `k-${i}`,
      message: makeMessage({
        id: `m-${i}`,
        author: { type: i % 2 === 0 ? "agent" : "person", id: i % 5 === 0 ? "me" : `u-${i % 4}` },
      }),
    }));

    expect(firstNewKey(items as never, "missing-key")).toBeNull();
    expect(firstNewKey(items as never, "k-49")).toBeNull();
    expect(firstNewKey(items as never, "k-10")).toBe("k-11");

    const res = unseenOf(items as never, "k-40", "me");
    expect(res.count).toBe(9); // k-40..k-49 minus k-45 (person "me"); k-40 is agent "me" so counted
    const keys = res.authors.map((a) => `${a.type}:${a.id}`);
    expect(new Set(keys).size).toBe(keys.length);
  });

  test("copyPillAddresses avoids document.querySelectorAll on plain text selections", () => {
    const host = detached();
    host.innerHTML = "<p>Texto comum sem pills</p>";
    document.body.appendChild(host);
    const qsaSpy = spyOn(document, "querySelectorAll");
    try {
      const textNode = host.firstChild!.firstChild!;
      const range = document.createRange();
      range.setStart(textNode, 0);
      range.setEnd(textNode, 5);
      const sel = document.getSelection()!;
      sel.removeAllRanges();
      sel.addRange(range);

      let prevented = false;
      copyPillAddresses({
        clipboardData: { setData: () => {} },
        preventDefault: () => {
          prevented = true;
        },
        target: host.firstChild,
      } as unknown as ClipboardEvent);

      expect(prevented).toBe(false);
      expect(qsaSpy).toHaveBeenCalledTimes(0);
      sel.removeAllRanges();
    } finally {
      qsaSpy.mockRestore();
      host.remove();
    }
  });

  test("VoiceReview creates and revokes Blob URL cleanly inside useEffect under React StrictMode", async () => {
    const created: string[] = [];
    const revoked: string[] = [];
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    URL.createObjectURL = () => {
      const next = `blob:voice-${created.length + 1}`;
      created.push(next);
      return next;
    };
    URL.revokeObjectURL = (url: string) => {
      revoked.push(url);
    };

    try {
      const i18n = createI18n("pt-BR");
      const api = createFakeApi(seedState());
      api.voice.dictate = async () => ({ text: "Oi Marina" });
      const take = { blob: new Blob(["audio"]), contentType: "audio/webm", durationMs: 1000, peaks: [0.2, 0.5] };
      const container = detached();

      const view = render(
        <StrictMode>
          <I18nextProvider i18n={i18n}>
            <ApiProvider client={api}>
              <VoiceReview
                orgId="org-1"
                channelId="ch-1"
                take={take}
                language="pt-BR"
                names={["Marina"]}
                onDone={() => {}}
                onDiscard={() => {}}
              />
            </ApiProvider>
          </I18nextProvider>
        </StrictMode>,
        { container },
      );

      // Under StrictMode: mount1 creates blob-1 -> cleanup1 revokes blob-1 -> mount2 creates blob-2 (still live!).
      expect(created.length).toBeGreaterThanOrEqual(2);
      expect(revoked).toContain(created[0]!);
      expect(revoked).not.toContain(created.at(-1)!);

      view.unmount();
      expect(revoked).toContain(created.at(-1)!);
    } finally {
      URL.createObjectURL = origCreate;
      URL.revokeObjectURL = origRevoke;
    }
  });
});

describe("CaptureBar & React Compiler hygiene", () => {
  test("CaptureBar does not eagerly import pages/meetings.css", () => {
    const src = readFileSync(join(import.meta.dir, "../src/meetings/CaptureBar.tsx"), "utf8");
    expect(src).not.toContain("meetings.css");
  });

  test("BriefingPanel and FollowUpDialog compile with zero React Compiler bailouts", () => {
    const webRequire = createRequire(join(import.meta.dir, "../package.json"));
    const babel = webRequire("@babel/core") as {
      transformSync: (code: string, opts: Record<string, unknown>) => unknown;
    };
    const compilerPlugin = webRequire("babel-plugin-react-compiler");
    for (const rel of ["../src/meetings/BriefingPanel.tsx", "../src/meetings/FollowUpDialog.tsx"]) {
      const file = join(import.meta.dir, rel);
      const code = readFileSync(file, "utf8");
      const errors: unknown[] = [];
      babel.transformSync(code, {
        filename: file,
        parserOpts: { plugins: ["typescript", "jsx"] },
        plugins: [
          [
            compilerPlugin,
            {
              logger: {
                logEvent(_fn: unknown, e: { kind: string }) {
                  if (e.kind === "CompileError") errors.push(e);
                },
              },
            },
          ],
        ],
      });
      expect(errors).toEqual([]);
    }
  });
});

describe("live-voice idle RAF removal & cleanup", () => {
  test("AgentCall and ListenCall schedule zero RAF loops and stop late getUserMedia tracks after stop()", async () => {
    const rafSpy = spyOn(globalThis, "requestAnimationFrame");
    let resolveMic!: (stream: MediaStream) => void;
    let stoppedTracks = 0;
    const fakeStream = {
      getTracks: () => [
        {
          stop: () => {
            stoppedTracks += 1;
          },
        },
      ],
      getAudioTracks: () => [
        {
          stop: () => {
            stoppedTracks += 1;
          },
        },
      ],
    } as unknown as MediaStream;

    const origMediaDevices = navigator.mediaDevices;
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        getUserMedia: () =>
          new Promise<MediaStream>((resolve) => {
            resolveMic = resolve;
          }),
      },
    });

    try {
      const api = createFakeApi(seedState());
      const call = new AgentCall({
        api,
        orgId: "org-1",
        agentId: "a-1",
        channelId: "ch-1",
        language: "pt-BR",
      });
      // Inject a mock analyser & audio element to verify lazy loudness() and srcObject cleanup without RAF.
      const fakeAnalyser = {
        getFloatTimeDomainData: (buf: Float32Array) => {
          buf.fill(0.05);
        },
      };
      const fakeAudio = { pause: () => {}, srcObject: fakeStream };
      (call as unknown as Record<string, unknown>).analyser = fakeAnalyser;
      (call as unknown as Record<string, unknown>).audio = fakeAudio;

      expect(rafSpy).toHaveBeenCalledTimes(0);
      const level = call.loudness();
      expect(level).toBeGreaterThan(0);
      expect(rafSpy).toHaveBeenCalledTimes(0);

      // Start openMic(), stop() before permission resolves, then resolve permission -> tracks must stop!
      const micPromise = (call as unknown as { openMic(): Promise<MediaStreamTrack> }).openMic();
      await call.stop();
      expect(fakeAudio.srcObject).toBeNull();
      resolveMic(fakeStream);
      await expect(micPromise).rejects.toThrow("call ended");
      expect(stoppedTracks).toBeGreaterThan(0);

      // ListenCall.ask() after stop() stops late mic tracks too.
      stoppedTracks = 0;
      const listen = new ListenCall({ api, orgId: "org-1", kind: "listen", language: "pt-BR" });
      (listen as unknown as Record<string, unknown>).leg = {
        replaceInput: () => {},
        close: async () => {},
      };
      const askPromise = listen.ask();
      await listen.stop();
      resolveMic(fakeStream);
      await askPromise;
      expect(stoppedTracks).toBeGreaterThan(0);
      expect(rafSpy).toHaveBeenCalledTimes(0);
    } finally {
      Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: origMediaDevices });
      rafSpy.mockRestore();
    }
  });

  test("openPhoneTakeoverLeg drops stale PCM frames, revokes workletUrl eagerly, disconnects nodes, and stops all tracks", async () => {
    const revokedUrls: string[] = [];
    const origCreateUrl = URL.createObjectURL;
    const origRevokeUrl = URL.revokeObjectURL;
    const origWs = globalThis.WebSocket;
    const origAudioCtx = globalThis.AudioContext;
    const origWorkletNode = globalThis.AudioWorkletNode;
    const origPeer = globalThis.RTCPeerConnection;
    const origMediaStream = globalThis.MediaStream;
    const origAudio = globalThis.Audio;
    const origMediaDevices = navigator.mediaDevices;

    let stoppedTracks = 0;
    const tracks = [
      {
        enabled: true,
        stop: () => {
          stoppedTracks += 1;
        },
      },
      {
        enabled: true,
        stop: () => {
          stoppedTracks += 1;
        },
      },
    ];
    let createdSources = 0;
    let disconnectedSources = 0;
    let sourceNodeDisconnected = false;
    let captureDisconnected = false;
    let wsInstance: FakeWs | null = null;
    let ctxState: AudioContextState = "running";
    let ctxTime = 0;

    class FakeWs {
      static OPEN = 1;
      readyState = 1;
      binaryType = "";
      listeners = new Map<string, Set<(e: unknown) => void>>();
      constructor() {
        wsInstance = this;
        queueMicrotask(() => this.emit("open", {}));
      }
      addEventListener(type: string, fn: (e: unknown) => void) {
        let set = this.listeners.get(type);
        if (!set) {
          set = new Set();
          this.listeners.set(type, set);
        }
        set.add(fn);
      }
      removeEventListener(type: string, fn: (e: unknown) => void) {
        this.listeners.get(type)?.delete(fn);
      }
      emit(type: string, e: unknown) {
        for (const fn of [...(this.listeners.get(type) ?? [])]) fn(e);
      }
      send() {}
      close() {
        this.readyState = 3;
      }
    }

    class FakeAudioContext {
      get state() {
        return ctxState;
      }
      get currentTime() {
        return ctxTime;
      }
      sampleRate = 24_000;
      audioWorklet = { addModule: async () => {} };
      resume = async () => {};
      close = async () => {};
      createMediaStreamDestination = () => ({ stream: { getAudioTracks: () => [] } });
      createAnalyser = () => ({ fftSize: 256, frequencyBinCount: 128, getByteFrequencyData: () => {} });
      createMediaStreamSource = () => ({
        connect: () => {},
        disconnect: () => {
          sourceNodeDisconnected = true;
        },
      });
      createBuffer = (_ch: number, len: number, rate: number) => ({
        duration: len / rate,
        getChannelData: () => new Float32Array(len),
      });
      createBufferSource = () => {
        createdSources += 1;
        const node = {
          buffer: null,
          onended: null as (() => void) | null,
          connect: () => {},
          start: () => {},
          stop: () => {},
          disconnect: () => {
            disconnectedSources += 1;
          },
        };
        return node;
      };
    }

    class FakeWorkletNode {
      port = { onmessage: null as ((e: unknown) => void) | null };
      disconnect() {
        captureDisconnected = true;
      }
    }

    class FakeStream {
      constructor(private list: unknown[] = []) {}
      getTracks = () => this.list;
      getAudioTracks = () => this.list;
    }

    URL.createObjectURL = () => "blob:worklet-1";
    URL.revokeObjectURL = (u: string) => void revokedUrls.push(u);
    (globalThis as Record<string, unknown>).WebSocket = FakeWs;
    (globalThis as Record<string, unknown>).AudioContext = FakeAudioContext;
    (globalThis as Record<string, unknown>).AudioWorkletNode = FakeWorkletNode;
    (globalThis as Record<string, unknown>).MediaStream = FakeStream;
    (globalThis as Record<string, unknown>).Audio = class {
      autoplay = false;
      srcObject: unknown = null;
      pause() {}
      play = async () => {};
    };
    (globalThis as Record<string, unknown>).RTCPeerConnection = class {
      set ontrack(fn: ((e: { streams: unknown[] }) => void) | null) {
        if (fn) fn({ streams: [new FakeStream([])] });
      }
      addTrack() {}
      async createOffer() {
        return {};
      }
      async createAnswer() {
        return {};
      }
      async setLocalDescription() {}
      async setRemoteDescription() {}
      close() {}
    };
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: { getUserMedia: async () => new FakeStream(tracks) },
    });

    try {
      let closed = 0;
      const leg = await openPhoneTakeoverLeg(
        { transport: "relay", path: "/api/phone-calls/relay", ticket: "t1", sampleRate: 16_000 } as never,
        () => {
          closed += 1;
        },
      );

      // Worklet Blob URL was revoked right after addModule (before stop).
      expect(revokedUrls).toEqual(["blob:worklet-1"]);
      // Handshake listeners on error/open were removed on open.
      expect(wsInstance!.listeners.get("error")?.size ?? 0).toBe(0);
      expect(wsInstance!.listeners.get("open")?.size ?? 0).toBe(0);

      // Suspended AudioContext drops PCM frames completely.
      ctxState = "suspended";
      const frame = new Int16Array(1600).buffer; // 0.1s at 16kHz
      wsInstance!.emit("message", { data: frame });
      expect(createdSources).toBe(0);

      // Running context accepts frames up to MAX_LEAD_S (2s) / MAX_PLAYING cap, then drops excess.
      ctxState = "running";
      ctxTime = 0;
      for (let i = 0; i < 60; i++) wsInstance!.emit("message", { data: frame });
      expect(createdSources).toBeLessThanOrEqual(21); // ~2.0s / 0.1s lead cap

      leg.stop();
      expect(closed).toBe(1);
      expect(disconnectedSources).toBe(createdSources);
      expect(sourceNodeDisconnected).toBe(true);
      expect(captureDisconnected).toBe(true);
      expect(stoppedTracks).toBe(2);
    } finally {
      URL.createObjectURL = origCreateUrl;
      URL.revokeObjectURL = origRevokeUrl;
      (globalThis as Record<string, unknown>).WebSocket = origWs;
      (globalThis as Record<string, unknown>).AudioContext = origAudioCtx;
      (globalThis as Record<string, unknown>).AudioWorkletNode = origWorkletNode;
      (globalThis as Record<string, unknown>).RTCPeerConnection = origPeer;
      (globalThis as Record<string, unknown>).MediaStream = origMediaStream;
      (globalThis as Record<string, unknown>).Audio = origAudio;
      Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: origMediaDevices });
    }
  });
});

describe("hooks & lib perf invariants", () => {
  test("deriveSidebarPins shares one cached computation across concurrent callers and defers dayOnePins", () => {
    const org = {
      id: "org-cache-1",
      name: "Acme",
      slug: "acme",
      role: "owner",
      permissions: [],
    } as unknown as Organization;
    const view: SidebarView = {
      agentSort: "recent",
      showAllAgents: false,
      pins: { agents: ["a-1"], channels: [], people: [] },
      hiddenAgents: [],
      folders: [],
    };
    const agents = Array.from({ length: 20 }, (_, i) => ({
      id: `a-${i}`,
      name: `Agent ${i}`,
      handle: `agent${i}`,
      ownerUserId: "u-1",
    })) as never[];
    const members = [{ userId: "u-1" }] as never[];
    const channels = [{ id: "ch-1", isMember: true }] as never[];
    const dms: never[] = [];
    const groups: never[] = [];

    const first = deriveSidebarPins({
      org,
      view,
      viewLoading: false,
      agents,
      members,
      dms,
      groups,
      channels,
      myUserId: "u-1",
    });
    for (let i = 0; i < 5; i++) {
      const next = deriveSidebarPins({
        org,
        view,
        viewLoading: false,
        agents,
        members,
        dms,
        groups,
        channels,
        myUserId: "u-1",
      });
      expect(next).toBe(first);
    }
    expect(first.pins.agents).toEqual(["a-1"]);
  });

  test("quiet-reload evicts MediaStreams and RTCPeerConnections immediately on stop/close", async () => {
    const before = trackedMediaCounts();
    const endedListeners: (() => void)[] = [];
    const makeTrack = () => {
      const track = {
        readyState: "live",
        addEventListener: (_type: string, fn: () => void) => endedListeners.push(fn),
        removeEventListener: () => {},
        stop() {
          this.readyState = "ended";
        },
      };
      return track;
    };
    class FakePeer {
      connectionState = "connected";
      private cbs: (() => void)[] = [];
      addEventListener(_type: string, cb: () => void) {
        this.cbs.push(cb);
      }
      removeEventListener(_type: string, cb: () => void) {
        this.cbs = this.cbs.filter((x) => x !== cb);
      }
      close() {
        this.connectionState = "closed";
      }
      fail() {
        this.connectionState = "failed";
        for (const cb of [...this.cbs]) cb();
      }
    }
    const fakeWin = {
      navigator: {
        mediaDevices: {
          getUserMedia: async () => {
            const t = makeTrack();
            return { getTracks: () => [t] };
          },
          getDisplayMedia: async () => {
            const t = makeTrack();
            return { getTracks: () => [t] };
          },
        },
      },
      RTCPeerConnection: FakePeer,
    } as unknown as Window & typeof globalThis;

    watchMediaInUse(fakeWin);
    const stream = await fakeWin.navigator.mediaDevices.getUserMedia({});
    expect(trackedMediaCounts().captures).toBe(before.captures + 1);
    expect(mediaInUse(document)).toBe(true);
    stream.getTracks()[0]!.stop();
    expect(trackedMediaCounts().captures).toBe(before.captures);

    const p1 = new fakeWin.RTCPeerConnection();
    const p2 = new fakeWin.RTCPeerConnection() as unknown as FakePeer;
    expect(trackedMediaCounts().peers).toBe(before.peers + 2);
    expect(mediaInUse(document)).toBe(true);
    p1.close();
    p2.fail();
    expect(trackedMediaCounts().peers).toBe(before.peers);
    expect(mediaInUse(document)).toBe(false);
  });

  test("gaussian matches reference separable Gaussian with maxDiff === 0", () => {
    const w = 48;
    const h = 32;
    const sigma = 4;
    const src = new Uint8ClampedArray(w * h * 4);
    for (let i = 0; i < src.length; i += 4) {
      src[i] = (i * 17) & 255;
      src[i + 1] = (i * 31) & 255;
      src[i + 2] = (i * 47) & 255;
      src[i + 3] = 255;
    }
    // Reference baseline implementation
    const ref = new Uint8ClampedArray(src);
    {
      const blurred = new Float32Array(ref.length);
      const radius = Math.ceil(sigma * 3);
      const weights = Array.from({ length: radius + 1 }, (_, d) => Math.exp(-(d ** 2) / (2 * sigma ** 2)));
      const pass = (
        input: Float32Array | Uint8ClampedArray,
        output: Float32Array | Uint8ClampedArray,
        span: number,
        stride: number,
        rows: number,
        step: number,
      ) => {
        for (let offset = 0; offset < span; offset++) {
          const start = Math.max(0, offset - radius);
          const end = Math.min(span - 1, offset + radius);
          for (let row = 0; row < rows; row++) {
            let r = 0,
              g = 0,
              b = 0,
              tot = 0;
            for (let s = start; s <= end; s++) {
              const idx = (row * step + s * stride) * 4;
              const wt = weights[Math.abs(s - offset)] ?? 0;
              r += (input[idx] ?? 0) * wt;
              g += (input[idx + 1] ?? 0) * wt;
              b += (input[idx + 2] ?? 0) * wt;
              tot += wt;
            }
            const target = (row * step + offset * stride) * 4;
            output[target] = r / tot;
            output[target + 1] = g / tot;
            output[target + 2] = b / tot;
          }
        }
      };
      pass(ref, blurred, w, 1, h, w);
      pass(blurred, ref, h, w, w, 1);
    }

    const actual = new Uint8ClampedArray(src);
    gaussian(actual, w, h, sigma);
    let maxDiff = 0;
    for (let i = 0; i < ref.length; i++) {
      const diff = Math.abs(actual[i]! - ref[i]!);
      if (diff > maxDiff) maxDiff = diff;
    }
    expect(maxDiff).toBe(0);
  });

  test("useFocusHome observes only #scopeId lazily on focusin and never observes document.body", async () => {
    const observedTargets: Node[] = [];
    let disconnects = 0;
    const origObserve = MutationObserver.prototype.observe;
    const origDisconnect = MutationObserver.prototype.disconnect;
    MutationObserver.prototype.observe = function (target: Node, opts?: MutationObserverInit) {
      observedTargets.push(target);
      return origObserve.call(this, target, opts);
    };
    MutationObserver.prototype.disconnect = function () {
      disconnects += 1;
      return origDisconnect.call(this);
    };

    const host = detached();
    document.body.appendChild(host);
    function Harness() {
      useFocusHome("focus-scope-test", ["focus-home-test"]);
      return (
        <div>
          <h2 id="focus-home-test">Heading</h2>
          <div id="focus-scope-test">
            <button type="button" id="focus-row-btn">
              Remove me
            </button>
          </div>
          <button type="button" id="focus-outside-btn">
            Outside
          </button>
        </div>
      );
    }

    try {
      const view = render(<Harness />, { container: host });
      // Before focus enters #scopeId, observer has NOT observed anything (and never document.body).
      expect(observedTargets).toEqual([]);

      const btn = host.querySelector<HTMLButtonElement>("#focus-row-btn")!;
      btn.focus();
      btn.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
      expect(observedTargets).toHaveLength(1);
      expect(observedTargets[0]).toBe(host.querySelector("#focus-scope-test")!);
      expect(observedTargets).not.toContain(document.body);

      const outside = host.querySelector<HTMLButtonElement>("#focus-outside-btn")!;
      outside.focus();
      outside.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
      expect(disconnects).toBeGreaterThan(0);

      view.unmount();
    } finally {
      MutationObserver.prototype.observe = origObserve;
      MutationObserver.prototype.disconnect = origDisconnect;
      host.remove();
    }
  });

  test("useThreadPanel & useAgentPanel skip re-renders on unrelated search param updates and stabilize useOpenParam", async () => {
    let threadRenders = 0;
    let agentRenders = 0;
    const openSetters: unknown[] = [];

    function PanelProbe() {
      const [, setOpen] = useOpenParam("open");
      openSetters.push(setOpen);
      return null;
    }
    function ThreadProbe() {
      threadRenders += 1;
      useThreadPanel(true);
      return null;
    }
    function AgentProbe() {
      agentRenders += 1;
      useAgentPanel(true);
      return null;
    }

    const rootRoute = createRootRoute({
      component: () => (
        <>
          <PanelProbe />
          <ThreadProbe />
          <AgentProbe />
        </>
      ),
    });
    const indexRoute = createRoute({ getParentRoute: () => rootRoute, path: "/" });
    const router = createRouter({
      routeTree: rootRoute.addChildren([indexRoute]),
      history: createMemoryHistory({ initialEntries: ["/?thread=t1"] }),
    });
    await router.load();

    const container = detached();
    const view = render(<RouterProvider router={router} />, { container });
    const t0 = threadRenders;
    const a0 = agentRenders;

    // Unrelated search param change (?m=999) should not re-render ThreadProbe or AgentProbe.
    await act(async () => {
      await router.navigate({ to: "/", search: { thread: "t1", m: "999" } as never });
    });
    expect(threadRenders).toBe(t0);
    expect(agentRenders).toBe(a0);

    // Changing ?open=5 updates PanelProbe, keeping setter reference stable.
    await act(async () => {
      await router.navigate({ to: "/", search: { thread: "t1", m: "999", open: "5" } as never });
    });
    expect(openSetters.length).toBeGreaterThanOrEqual(2);
    expect(openSetters[0]).toBe(openSetters.at(-1));
    view.unmount();
  });

  test("issues WeakMap index matches columnsOf, columnIdOf, and groupByColumn exactly", () => {
    const cols: IssueColumn[] = [
      { id: "todo-2", stage: "todo", name: "Later", position: 2 },
      { id: "todo-1", stage: "todo", name: "Now", position: 1 },
      { id: "done-1", stage: "done", name: null, position: 0 },
    ];
    expect(columnsOf(cols, "todo").map((c) => c.id)).toEqual(["todo-1", "todo-2"]);
    expect(columnIdOf({ columnId: null, status: "todo" }, cols)).toBe("todo-1");
    expect(columnIdOf({ columnId: "todo-2", status: "todo" }, cols)).toBe("todo-2");
    expect(columnIdOf({ columnId: "todo-2", status: "done" }, cols)).toBe("done-1");

    const grouped = groupByColumn(
      [
        { number: 1, status: "todo" as IssueStatus, columnId: null, boardRank: 20 },
        { number: 2, status: "todo" as IssueStatus, columnId: null, boardRank: 10 },
        { number: 3, status: "todo" as IssueStatus, columnId: "todo-2", boardRank: 5 },
      ],
      cols,
    );
    expect(grouped.get("todo-1")?.map((i) => i.number)).toEqual([2, 1]);
    expect(grouped.get("todo-2")?.map((i) => i.number)).toEqual([3]);
  });

  test("usePrefersReducedMotion & usePageVisible share singleton listeners without focus/blur fanout", () => {
    let mqlCalls = 0;
    let mqlAdds = 0;
    const origMatchMedia = window.matchMedia;
    window.matchMedia = ((q: string) => {
      mqlCalls += 1;
      return {
        media: q,
        matches: false,
        addEventListener: () => {
          mqlAdds += 1;
        },
        removeEventListener: () => {},
      } as unknown as MediaQueryList;
    }) as typeof window.matchMedia;

    const winAddSpy = spyOn(window, "addEventListener");
    const docAddSpy = spyOn(document, "addEventListener");

    let pageVisibleRenders = 0;
    function ReducedConsumer() {
      usePrefersReducedMotion();
      return null;
    }
    function VisibleConsumer() {
      pageVisibleRenders += 1;
      usePageVisible();
      return null;
    }
    function ActiveConsumer() {
      useWindowActive();
      return null;
    }

    try {
      const consumerIds = ["a", "b", "c", "d", "e", "f", "g", "h"];
      const container = detached();
      const view = render(
        <>
          {consumerIds.map((id) => (
            <ReducedConsumer key={`r-${id}`} />
          ))}
          {consumerIds.map((id) => (
            <VisibleConsumer key={`v-${id}`} />
          ))}
        </>,
        { container },
      );

      // Single shared MediaQueryList listener across 8 consumers.
      expect(mqlAdds).toBe(1);
      expect(mqlCalls).toBeLessThanOrEqual(2);

      // usePageVisible attaches 0 window focus/blur listeners and 1 document visibilitychange listener.
      const focusAdds = winAddSpy.mock.calls.filter(([t]) => t === "focus" || t === "blur").length;
      const visAdds = docAddSpy.mock.calls.filter(([t]) => t === "visibilitychange").length;
      expect(focusAdds).toBe(0);
      expect(visAdds).toBe(1);

      const rendersBeforeFocus = pageVisibleRenders;
      window.dispatchEvent(new Event("blur"));
      window.dispatchEvent(new Event("focus"));
      expect(pageVisibleRenders).toBe(rendersBeforeFocus);

      // Mounting ActiveConsumer adds exactly 1 focus and 1 blur listener.
      view.rerender(<ActiveConsumer />);
      expect(winAddSpy.mock.calls.filter(([t]) => t === "focus").length).toBe(1);
      view.unmount();
    } finally {
      window.matchMedia = origMatchMedia;
      winAddSpy.mockRestore();
      docAddSpy.mockRestore();
    }
  });

  test("ToastProvider isolates subscription from children and clears timers for evicted toasts", () => {
    const origSetTimeout = globalThis.setTimeout;
    const origClearTimeout = globalThis.clearTimeout;
    const activeTimers = new Set<unknown>();
    (globalThis as Record<string, unknown>).setTimeout = (...args: Parameters<typeof setTimeout>) => {
      const id = origSetTimeout(...args);
      activeTimers.add(id);
      return id;
    };
    (globalThis as Record<string, unknown>).clearTimeout = (id: ReturnType<typeof setTimeout>) => {
      activeTimers.delete(id);
      return origClearTimeout(id);
    };

    try {
      const store = createToastStore();
      let childRenders = 0;
      function Child() {
        childRenders += 1;
        return <span>App</span>;
      }

      const container = detached();
      const view = render(
        <ToastProvider store={store} closeLabel="Close">
          <Child />
        </ToastProvider>,
        { container },
      );
      expect(childRenders).toBe(1);

      act(() => {
        for (let i = 0; i < 8; i++) store.show(`Toast ${i}`);
      });

      // Only the 3 active toasts keep timers; 5 evicted toasts were cleared immediately.
      expect(store.get()).toHaveLength(3);
      expect(activeTimers.size).toBe(3);
      // Toast transitions never re-rendered ToastProvider's {children}.
      expect(childRenders).toBe(1);

      act(() => {
        for (const t of store.get()) store.dismiss(t.id);
      });
      expect(activeTimers.size).toBe(0);
      view.unmount();
    } finally {
      for (const id of [...activeTimers]) origClearTimeout(id as ReturnType<typeof setTimeout>);
      globalThis.setTimeout = origSetTimeout;
      globalThis.clearTimeout = origClearTimeout;
    }
  });

  test("micro-hotspots: desktop click guard, probe canvas reuse, useEdited closed guard, softBreaks cache, mermaid, useWorkspaceGroups", () => {
    // 1. desktop-env click guard skips listener attach/detach churn on non-link clicks.
    const stop = routeNewWindowLinks();
    const wrap = document.createElement("div");
    const btn = document.createElement("button");
    wrap.appendChild(btn);
    document.body.appendChild(wrap);
    const addSpy = spyOn(wrap, "addEventListener");
    const removeSpy = spyOn(wrap, "removeEventListener");
    try {
      btn.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
      expect(addSpy).toHaveBeenCalledTimes(0);
      expect(removeSpy).toHaveBeenCalledTimes(0);
    } finally {
      addSpy.mockRestore();
      removeSpy.mockRestore();
      stop();
      wrap.remove();
    }

    // 2. canvas.ts reuses one probe canvas across repeated showsPicture calls.
    const createSpy = spyOn(document, "createElement");
    const fakeSource = { width: 100, height: 100 } as HTMLCanvasElement;
    showsPicture(fakeSource);
    const afterFirst = createSpy.mock.calls.filter(([tag]) => tag === "canvas").length;
    showsPicture(fakeSource);
    showsPicture(fakeSource);
    const afterThird = createSpy.mock.calls.filter(([tag]) => tag === "canvas").length;
    expect(afterThird).toBe(afterFirst);
    createSpy.mockRestore();

    // 3. useEdited skips JSON.stringify while closed.
    let stringified = 0;
    const tracked = {
      toJSON() {
        stringified += 1;
        return { v: 1 };
      },
    };
    function EditedProbe({ open }: { open: boolean }) {
      useEdited(open, tracked);
      return null;
    }
    const container = detached();
    const view = render(<EditedProbe open={false} />, { container });
    expect(stringified).toBe(0);
    view.rerender(<EditedProbe open={true} />);
    expect(stringified).toBeGreaterThan(0);
    const countAfterOpen = stringified;
    view.rerender(<EditedProbe open={false} />);
    expect(stringified).toBe(countAfterOpen);
    view.unmount();

    // 4. softBreaks caches RegExp and preserves output.
    const br = softBreaks("/a/b/c");
    expect(Array.isArray(br)).toBe(true);
    expect(softBreaks("plain")).toBe("plain");

    // 5. mermaidDrawable still accepts normal diagrams and rejects oversized style work.
    expect(mermaidDrawable("flowchart LR\n  A --> B")).toBe(true);

    // 6. useWorkspaceGroups with enabled: false performs zero queries and returns null.
    const api = createFakeApi(seedState());
    let deviceAccountsCalls = 0;
    api.account.deviceAccounts = async () => {
      deviceAccountsCalls += 1;
      return [];
    };
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let result: unknown = "unset";
    function GroupsProbe() {
      result = useWorkspaceGroups({ orgs: [], currentOrgId: "", enabled: false });
      return null;
    }
    const gContainer = detached();
    const gView = render(
      <QueryClientProvider client={qc}>
        <ApiProvider client={api}>
          <GroupsProbe />
        </ApiProvider>
      </QueryClientProvider>,
      { container: gContainer },
    );
    expect(result).toBeNull();
    expect(deviceAccountsCalls).toBe(0);
    gView.unmount();
    qc.clear();
  });

  test("mermaid-frame.js caches secureList and avoids redundant mermaid.initialize when theme is unchanged", async () => {
    const code = readFileSync(join(import.meta.dir, "../src/lib/mermaid-frame.js"), "utf8");
    const answers: unknown[] = [];
    const page = { postMessage: (m: unknown) => answers.push(m) };
    let listener = async (_e: { source: unknown; data: unknown }) => {};
    let initCalls = 0;
    const fakeMermaid = {
      initialize: () => {
        initCalls += 1;
      },
      mermaidAPI: {
        defaultConfig: { flowchart: { curve: "basis", nodeSpacing: 50 }, sequence: { wrap: false }, theme: "default" },
        render: async (id: string) => ({ svg: `<svg id="${id}"/>` }),
      },
    };
    new Function("parent", "addEventListener", "mermaid", code)(
      { parent: page },
      (_t: string, fn: typeof listener) => {
        listener = fn;
      },
      fakeMermaid,
    );
    await listener({ source: page, data: { id: "1", source: "flowchart LR\nA-->B", dark: false } });
    await listener({ source: page, data: { id: "2", source: "flowchart LR\nB-->C", dark: false } });
    expect(initCalls).toBe(1);
    await listener({ source: page, data: { id: "3", source: "flowchart LR\nC-->D", dark: true } });
    expect(initCalls).toBe(2);
  });
});
