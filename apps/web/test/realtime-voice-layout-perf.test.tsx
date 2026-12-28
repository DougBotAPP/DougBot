import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import type { ChannelEvent, Message, RealtimeConnection } from "@dougbot/client";
import { ApiProvider, applyChannelEvent, createApiClient, emptyStreams, reconcileRuns } from "@dougbot/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, within } from "@testing-library/react";
import { memo, type ReactNode, useMemo, useRef, useState } from "react";
import { LayoutContext, useCustomLayout, useLayoutEditor } from "@/components/lab/custom-layout";
import { MessageMoreMenu, useMessageMenu } from "@/components/MessageMore";
import {
  IDLE_PREVIEW,
  type LiveVoiceActions,
  LiveVoiceActionsContext,
  type LiveVoiceApi,
  LiveVoiceContext,
  type LiveVoiceState,
  LiveVoiceStateContext,
  useLiveVoiceActions,
  useLiveVoiceState,
  useLiveVoiceStaticActions,
} from "@/live-voice/live-voice-context";
import { createStreamsStore, RealtimeProvider, SocketFactoryContext, useDismissRun } from "@/realtime/context";
import {
  createBridgeStore,
  RealtimeConnectionContext,
  RealtimeContext,
  RealtimeStreamsContext,
  useConnectionStatus,
  useLiveReceipt,
  useLiveRun,
  useLiveSlice,
  useLiveStore,
  useRealtimeConnection,
  useStreamsStructural,
} from "@/realtime/live-context";
import { createFakeApi, ENG_ID, NOW, ORG_ID, seedState } from "./fake-api";
import { fakeSockets } from "./fake-socket";
import { renderPage, settle } from "./render";

afterEach(() => cleanup());

const personMessage = (id: string, body = "hello"): Message =>
  ({
    id,
    channelId: ENG_ID,
    threadId: null,
    author: { type: "person", id: "u-walter" },
    body,
    mentionedAgentIds: [],
    agentRunId: null,
    createdAt: NOW.toISOString(),
  }) as Message;

describe("streamsStructural stays silent during agent.tool.output streaming", () => {
  test("60 agent.tool.output chunks produce 0 streamsStructural notifications while updating subscribeRun", () => {
    const store = createStreamsStore();
    const base = { channelId: "c1", threadId: "m1", runId: "r1", agentId: "ada" };
    store.apply({ type: "agent.run", ...base, status: "running" } as unknown as ChannelEvent);
    store.apply({
      type: "agent.tool",
      ...base,
      tool: "run_code",
      toolUseId: "t1",
      code: { language: "bash", source: "seq 1 60" },
    } as unknown as ChannelEvent);

    const initialVersion = store.get().streams.runs.r1?.workVersion;
    expect(initialVersion).toBe(1);

    let structuralCalls = 0;
    let runCalls = 0;
    const offStruct = store.subscribeSlice("streamsStructural", () => {
      structuralCalls += 1;
    });
    const offRun = store.subscribeRun("r1", () => {
      runCalls += 1;
    });

    for (let i = 0; i < 60; i++) {
      store.apply({
        type: "agent.tool.output",
        ...base,
        toolUseId: "t1",
        stream: "stdout",
        text: `line ${i}\n`,
      } as unknown as ChannelEvent);
    }

    expect(structuralCalls).toBe(0);
    expect(runCalls).toBe(60);
    const liveRun = store.get().streams.runs.r1;
    expect(liveRun?.workVersion).toBe(initialVersion);
    expect(liveRun?.output?.[0]?.text).toContain("line 59\n");
    expect(liveRun?.work?.[0]?.kind === "call" ? liveRun.work[0].output[0]?.text : "").toContain("line 59\n");

    // Structural work changes still increment workVersion and notify streamsStructural.
    store.apply({ type: "agent.tool", ...base, tool: null, toolUseId: "t1" } as unknown as ChannelEvent);
    expect(structuralCalls).toBe(1);
    expect(store.get().streams.runs.r1?.workVersion).toBe(2);

    store.apply({
      type: "agent.run.read",
      channelId: "c1",
      threadId: "m1",
      runId: "r1",
      agentId: "ada",
      messageIds: ["m-steer-1"],
    } as unknown as ChannelEvent);
    expect(structuralCalls).toBe(2);
    expect(store.get().streams.runs.r1?.workVersion).toBe(3);

    offStruct();
    offRun();
  });

  test("reconcileRuns sets and increments workVersion when server work arrives", () => {
    const started = applyChannelEvent(emptyStreams, {
      type: "agent.run",
      channelId: "c1",
      threadId: "m1",
      runId: "r1",
      agentId: "ada",
      status: "running",
    } as unknown as ChannelEvent);
    expect(started.runs.r1?.workVersion).toBeUndefined();

    const reconciled = reconcileRuns(started, "c1", [
      {
        runId: "r1",
        agentId: "ada",
        channelId: "c1",
        threadId: "m1",
        status: "running",
        work: [{ id: "c-1", tool: "run_code", connector: null, detail: null, running: true, since: 1_000 }],
      },
    ]);
    expect(reconciled.runs.r1?.workVersion).toBe(1);

    const fresh = reconcileRuns(emptyStreams, "c1", [
      {
        runId: "r2",
        agentId: "ada",
        channelId: "c1",
        threadId: "m2",
        status: "running",
        work: [{ id: "c-2", tool: "run_code", connector: null, detail: null, running: true, since: 1_000 }],
      },
    ]);
    expect(fresh.runs.r2?.workVersion).toBe(1);
  });

  test("useStreamsStructural keeps primitive subscribers silent during tool output while updating active coding run views", async () => {
    const store = createStreamsStore();
    const base = { channelId: "c1", threadId: "m1", runId: "r1", agentId: "ada" };
    let avatarRenders = 0;
    let codeViewRenders = 0;
    let latestStdout = "";

    const AvatarProbe = memo(function AvatarProbe() {
      useStreamsStructural((s) => Object.keys(s.runs).join(","));
      avatarRenders += 1;
      return null;
    });
    const CodeViewProbe = memo(function CodeViewProbe() {
      const runs = useStreamsStructural(
        (s) => Object.values(s.runs).filter((r) => r.channelId === "c1"),
        (a, b) =>
          a.length === b.length && a.every((r, i) => r.output === b[i]?.output && r.workVersion === b[i]?.workVersion),
      );
      codeViewRenders += 1;
      latestStdout = runs[0]?.output?.[0]?.text ?? "";
      return null;
    });

    render(
      <RealtimeStreamsContext.Provider value={store}>
        <AvatarProbe />
        <CodeViewProbe />
      </RealtimeStreamsContext.Provider>,
    );

    await act(async () => {
      store.apply({ type: "agent.run", ...base, status: "running" } as unknown as ChannelEvent);
      store.apply({
        type: "agent.tool",
        ...base,
        tool: "run_code",
        toolUseId: "t1",
        code: { language: "python", source: "print(1)" },
      } as unknown as ChannelEvent);
    });

    avatarRenders = 0;
    codeViewRenders = 0;
    for (let i = 0; i < 60; i++) {
      await act(async () => {
        store.apply({
          type: "agent.tool.output",
          ...base,
          toolUseId: "t1",
          stream: "stdout",
          text: `chunk-${i}\n`,
        } as unknown as ChannelEvent);
      });
    }

    expect(avatarRenders).toBe(0);
    expect(codeViewRenders).toBe(60);
    expect(latestStdout).toContain("chunk-59\n");

    // Once the code tool ends, draft streaming wakes neither subscriber.
    await act(async () => {
      store.apply({ type: "agent.tool", ...base, tool: null, toolUseId: "t1" } as unknown as ChannelEvent);
      store.apply({ type: "agent.typing", ...base } as unknown as ChannelEvent);
    });
    avatarRenders = 0;
    codeViewRenders = 0;
    for (let i = 0; i < 10; i++) {
      await act(async () => {
        store.apply({
          type: "agent.draft",
          ...base,
          key: "k1",
          at: i,
          text: "x",
        } as unknown as ChannelEvent);
      });
    }
    expect(avatarRenders).toBe(0);
    expect(codeViewRenders).toBe(0);
  });
});

describe("per-message subscribeReceipt and useLiveReceipt isolate receipt updates", () => {
  test("wakes only the 1 affected listener out of 200 on update, retarget, and sweep", () => {
    let now = 1_000;
    const store = createStreamsStore(undefined, () => now);
    const messages = Array.from({ length: 200 }, (_, i) => personMessage(`m-${i}`, `msg ${i}`));
    store.seed(messages);

    const hits = new Map<string, number>();
    let totalWakeups = 0;
    let sliceWakeups = 0;
    const unsubs: Array<() => void> = [];
    for (let i = 0; i < 200; i++) {
      const id = `m-${i}`;
      unsubs.push(
        store.subscribeReceipt(id, () => {
          totalWakeups += 1;
          hits.set(id, (hits.get(id) ?? 0) + 1);
        }),
      );
    }
    const offSlice = store.subscribeSlice("receipts", () => {
      sliceWakeups += 1;
    });

    store.apply({
      type: "message.routed",
      channelId: ENG_ID,
      messageId: "m-0",
      seenBy: ["ada"],
      pickedBy: ["ada"],
    } as unknown as ChannelEvent);

    expect(totalWakeups).toBe(1);
    expect(hits.get("m-0")).toBe(1);
    expect(sliceWakeups).toBe(1);

    // Retarget wakes only the source and destination message IDs.
    totalWakeups = 0;
    hits.clear();
    store.expect(ENG_ID, "local-1", ["ada"]);
    let localHits = 0;
    let targetHits = 0;
    unsubs.push(
      store.subscribeReceipt("local-1", () => {
        localHits += 1;
      }),
    );
    unsubs.push(
      store.subscribeReceipt("server-1", () => {
        targetHits += 1;
      }),
    );
    totalWakeups = 0;
    store.retarget("local-1", "server-1");
    expect(totalWakeups).toBe(0);
    expect(localHits).toBe(1);
    expect(targetHits).toBe(1);

    // Sweep removes only unconfirmed stale receipts and notifies only the removed key.
    let sweptHits = 0;
    unsubs.push(
      store.subscribeReceipt("stale-1", () => {
        sweptHits += 1;
      }),
    );
    store.expect(ENG_ID, "stale-1", ["ada"]);
    totalWakeups = 0;
    sweptHits = 0;
    now += 30_000;
    expect(store.sweep()).toEqual([ENG_ID]);
    expect(totalWakeups).toBe(0);
    expect(sweptHits).toBe(1);

    offSlice();
    for (const u of unsubs) u();
  });

  test("bridge store forwards subscribeReceipt before and after attach", async () => {
    const bridge = createBridgeStore(() => {});
    const real = createStreamsStore();
    let renders = 0;
    let seenCount = 0;

    function ReceiptProbe({ id }: { id: string }) {
      const receipt = useLiveReceipt(id);
      renders += 1;
      seenCount = receipt?.agents.length ?? 0;
      return <span data-seen={seenCount} />;
    }

    render(
      <RealtimeStreamsContext.Provider value={bridge.store}>
        <ReceiptProbe id="m-bridge" />
      </RealtimeStreamsContext.Provider>,
    );
    expect(seenCount).toBe(0);

    await act(async () => {
      real.apply({
        type: "message.routed",
        channelId: ENG_ID,
        messageId: "m-bridge",
        seenBy: ["ada"],
        pickedBy: ["ada"],
      } as unknown as ChannelEvent);
      bridge.attach(real);
    });
    expect(seenCount).toBe(1);

    const beforeUnrelated = renders;
    await act(async () => {
      real.apply({
        type: "message.routed",
        channelId: ENG_ID,
        messageId: "m-other",
        seenBy: ["ada"],
        pickedBy: ["ada"],
      } as unknown as ChannelEvent);
    });
    expect(renders).toBe(beforeUnrelated);
  });
});

describe("RealtimeStreamsContext decouples store subscribers from connection transitions", () => {
  test("attaching and replacing RealtimeConnection triggers 0 re-renders in store/run/receipt/structural consumers", async () => {
    const bridge = createBridgeStore(() => {});
    let storeRenders = 0;
    let runRenders = 0;
    let receiptRenders = 0;
    let structuralRenders = 0;
    let dismissRenders = 0;
    let connRenders = 0;
    let latestStatus = "";

    const StoreConsumer = memo(function StoreConsumer() {
      useLiveStore();
      storeRenders += 1;
      return null;
    });
    const RunConsumer = memo(function RunConsumer({ id }: { id: string }) {
      useLiveRun(id);
      runRenders += 1;
      return null;
    });
    const ReceiptConsumer = memo(function ReceiptConsumer({ id }: { id: string }) {
      useLiveReceipt(id);
      receiptRenders += 1;
      return null;
    });
    const StructuralConsumer = memo(function StructuralConsumer() {
      useStreamsStructural((s) => Object.keys(s.runs).length);
      structuralRenders += 1;
      return null;
    });
    const DismissConsumer = memo(function DismissConsumer() {
      useDismissRun();
      dismissRenders += 1;
      return null;
    });
    const ConnectionConsumer = memo(function ConnectionConsumer() {
      const conn = useRealtimeConnection();
      const status = useConnectionStatus();
      connRenders += 1;
      latestStatus = `${conn ? "connected" : "none"}:${status}`;
      return null;
    });

    const consumerIds = Array.from({ length: 50 }, (_, i) => String(i));
    const tree = (
      <>
        {consumerIds.map((n) => (
          <StoreConsumer key={`s-${n}`} />
        ))}
        {consumerIds.map((n) => (
          <RunConsumer key={`r-${n}`} id={`r-${n}`} />
        ))}
        {consumerIds.map((n) => (
          <ReceiptConsumer key={`rc-${n}`} id={`m-${n}`} />
        ))}
        {consumerIds.map((n) => (
          <StructuralConsumer key={`st-${n}`} />
        ))}
        <DismissConsumer />
        <ConnectionConsumer />
      </>
    );

    let setConn!: (c: RealtimeConnection | null) => void;
    function Host({ children }: { children: ReactNode }) {
      const [connection, _setConn] = useState<RealtimeConnection | null>(null);
      setConn = _setConn;
      const value = useMemo(() => ({ connection, streams: bridge.store }), [connection]);
      return (
        <RealtimeStreamsContext.Provider value={bridge.store}>
          <RealtimeConnectionContext.Provider value={connection}>
            <RealtimeContext.Provider value={value}>{children}</RealtimeContext.Provider>
          </RealtimeConnectionContext.Provider>
        </RealtimeStreamsContext.Provider>
      );
    }

    render(<Host>{tree}</Host>);
    expect(latestStatus).toBe("none:idle");

    storeRenders = 0;
    runRenders = 0;
    receiptRenders = 0;
    structuralRenders = 0;
    dismissRenders = 0;
    connRenders = 0;

    const fakeConn = { status: "open", onStatus: () => () => {} } as unknown as RealtimeConnection;
    await act(async () => setConn(fakeConn));
    expect(storeRenders).toBe(0);
    expect(runRenders).toBe(0);
    expect(receiptRenders).toBe(0);
    expect(structuralRenders).toBe(0);
    expect(dismissRenders).toBe(0);
    expect(connRenders).toBeGreaterThan(0);
    expect(latestStatus).toBe("connected:open");

    const fakeConn2 = { status: "reconnecting", onStatus: () => () => {} } as unknown as RealtimeConnection;
    await act(async () => setConn(fakeConn2));
    expect(storeRenders + runRenders + receiptRenders + structuralRenders + dismissRenders).toBe(0);
    expect(latestStatus).toBe("connected:reconnecting");
  });

  test("RealtimeProvider keeps store consumers stable when its socket attaches after mount", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const api = createApiClient();
    const { factory } = fakeSockets();
    let renders = 0;

    const Probe = memo(function Probe() {
      useLiveStore();
      useLiveReceipt("m-1");
      useLiveRun("r-1");
      renders += 1;
      return null;
    });
    const child = <Probe />;

    render(
      <QueryClientProvider client={qc}>
        <ApiProvider client={api}>
          <SocketFactoryContext.Provider value={factory}>
            <RealtimeProvider orgId={ORG_ID}>{child}</RealtimeProvider>
          </SocketFactoryContext.Provider>
        </ApiProvider>
      </QueryClientProvider>,
    );
    await settle(3);
    // Initial mount only: socket attachment in useRealtimeRuntime effect does not re-render Probe.
    expect(renders).toBe(1);
  });

  test("legacy RealtimeContext.Provider without RealtimeStreamsContext remains supported", () => {
    const store = createStreamsStore();
    store.apply({
      type: "message.routed",
      channelId: ENG_ID,
      messageId: "m-legacy",
      seenBy: ["ada"],
      pickedBy: ["ada"],
    } as unknown as ChannelEvent);
    let seen = 0;
    let sliceCount = 0;
    function LegacyConsumer() {
      const s = useLiveStore();
      const receipt = useLiveReceipt("m-legacy");
      const all = useLiveSlice("receipts", (r) => Object.keys(r).length);
      seen = receipt?.agents.length ?? 0;
      sliceCount = all;
      return <span data-ok={s === store ? "1" : "0"} />;
    }
    const view = render(
      <RealtimeContext.Provider value={{ connection: null, streams: store }}>
        <LegacyConsumer />
      </RealtimeContext.Provider>,
    );
    expect(view.container.querySelector("[data-ok='1']")).not.toBeNull();
    expect(seen).toBe(1);
    expect(sliceCount).toBe(1);
  });
});

describe("LiveVoiceActionsContext isolates static action consumers and MessageMore from voice state", () => {
  test("voice state transitions trigger 0 re-renders in 200 static-action consumers while state consumers update", async () => {
    let staticRenders = 0;
    let stateRenders = 0;
    let legacyRenders = 0;
    let lastAvailable = false;

    const StaticRow = memo(function StaticRow() {
      const actions = useLiveVoiceStaticActions();
      staticRenders += 1;
      return <span data-has={actions ? "1" : "0"} />;
    });
    const StateObserver = memo(function StateObserver() {
      const state = useLiveVoiceState();
      stateRenders += 1;
      lastAvailable = state?.available ?? false;
      return null;
    });
    const LegacyObserver = memo(function LegacyObserver() {
      useLiveVoiceActions();
      legacyRenders += 1;
      return null;
    });

    const rowIds = Array.from({ length: 200 }, (_, i) => `row-${i}`);
    const tree = (
      <>
        {rowIds.map((id) => (
          <StaticRow key={id} />
        ))}
        <StateObserver />
        <LegacyObserver />
      </>
    );

    const initial: LiveVoiceState = { available: false, known: false, room: null, roomChannel: null, agentCall: null };
    let setState!: (s: LiveVoiceState) => void;
    function Host({ children }: { children: ReactNode }) {
      const [voiceState, _setState] = useState<LiveVoiceState>(initial);
      setState = _setState;
      const stateRef = useRef(voiceState);
      stateRef.current = voiceState;
      const actions = useMemo<LiveVoiceActions>(
        () => ({
          startRoom: () => {},
          callAgent: () => {},
          callAgentOr: () => {},
          listen: () => {},
          preview: {
            subscribe: () => () => {},
            getState: () => IDLE_PREVIEW,
            fellBack: () => null,
            isOn: () => false,
            toggle: () => {},
            stop: () => {},
          },
          isAvailable: () => stateRef.current.available,
        }),
        [],
      );
      const api = useMemo<LiveVoiceApi>(() => ({ ...voiceState, ...actions }), [voiceState, actions]);
      return (
        <LiveVoiceActionsContext.Provider value={actions}>
          <LiveVoiceStateContext.Provider value={voiceState}>
            <LiveVoiceContext.Provider value={api}>{children}</LiveVoiceContext.Provider>
          </LiveVoiceStateContext.Provider>
        </LiveVoiceActionsContext.Provider>
      );
    }

    render(<Host>{tree}</Host>);
    staticRenders = 0;
    stateRenders = 0;
    legacyRenders = 0;

    await act(async () => setState({ ...initial, known: true, available: true }));
    await act(async () => setState({ ...initial, known: true, available: true, roomChannel: "c1" }));
    await act(async () => setState({ ...initial, known: true, available: true, roomChannel: null }));

    expect(staticRenders).toBe(0);
    expect(stateRenders).toBe(3);
    expect(legacyRenders).toBe(3);
    expect(lastAvailable).toBe(true);
  });

  test("MessageMore stays at 0 re-renders across voice hydration and still reveals Ouvir lazily on menu open", async () => {
    const state = seedState();
    const api = createFakeApi(state);
    const msg = personMessage("m-voice", "Leia esta mensagem em voz alta.");
    const listened: string[] = [];
    let rowRenders = 0;

    const MessageRowProbe = memo(function MessageRowProbe() {
      const menu = useMessageMenu(msg, "eng");
      rowRenders += 1;
      return <MessageMoreMenu entries={menu.more} />;
    });

    const initial: LiveVoiceState = { available: false, known: false, room: null, roomChannel: null, agentCall: null };
    let setVoiceState!: (s: LiveVoiceState) => void;
    const row = <MessageRowProbe />;

    function VoiceHost({ children }: { children: ReactNode }) {
      const [voiceState, _setVoiceState] = useState<LiveVoiceState>(initial);
      setVoiceState = _setVoiceState;
      const stateRef = useRef(voiceState);
      stateRef.current = voiceState;
      const actions = useMemo<LiveVoiceActions>(
        () => ({
          startRoom: () => {},
          callAgent: () => {},
          callAgentOr: () => {},
          listen: (m) => listened.push(m.id),
          preview: {
            subscribe: () => () => {},
            getState: () => IDLE_PREVIEW,
            fellBack: () => null,
            isOn: () => false,
            toggle: () => {},
            stop: () => {},
          },
          isAvailable: () => stateRef.current.available,
        }),
        [],
      );
      const voiceApi = useMemo<LiveVoiceApi>(() => ({ ...voiceState, ...actions }), [voiceState, actions]);
      return (
        <LiveVoiceActionsContext.Provider value={actions}>
          <LiveVoiceStateContext.Provider value={voiceState}>
            <LiveVoiceContext.Provider value={voiceApi}>{children}</LiveVoiceContext.Provider>
          </LiveVoiceStateContext.Provider>
        </LiveVoiceActionsContext.Provider>
      );
    }

    const view = await renderPage(<VoiceHost>{row}</VoiceHost>, { api, org: true });
    await settle(4);
    const beforeVoice = rowRenders;

    // Voice hydrates and call state changes: zero re-renders in MessageRowProbe.
    await act(async () => setVoiceState({ ...initial, known: true, available: true }));
    await act(async () => setVoiceState({ ...initial, known: true, available: true, roomChannel: ENG_ID }));
    expect(rowRenders).toBe(beforeVoice);

    // Opening the "…" menu rebuilds entries lazily and exposes "Ouvir".
    const trigger = view.getByRole("button", { name: "Mais ações da mensagem" });
    trigger.focus();
    await act(async () => {
      fireEvent.keyDown(trigger, { key: "Enter" });
      fireEvent.keyUp(trigger, { key: "Enter" });
    });
    await settle(2);
    const menuEl = view.getByRole("menu");
    const listenItem = within(menuEl).getByRole("menuitem", { name: "Ouvir" });
    await act(async () => fireEvent.click(listenItem));
    expect(listened).toEqual(["m-voice"]);
    expect(rowRenders).toBe(beforeVoice);
  });
});

describe("useLayoutEditor keeps referential stability across parent re-renders", () => {
  test("20 parent re-renders while closed yield 0 editor reference changes and 0 consumer re-renders", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const api = createApiClient();
    qc.setQueryData(["org", ORG_ID, "sidebar-view"], {
      rail: null,
      railLook: "icons",
      railSide: "right",
      chatSide: "left",
      avatarSize: "medium",
      chatWidth: 300,
    });

    let consumerRenders = 0;
    const editorBox: { current: ReturnType<typeof useLayoutEditor> | null } = { current: null };
    const Child = memo(function Child() {
      editorBox.current = useCustomLayout();
      consumerRenders += 1;
      return null;
    });
    const childIds = Array.from({ length: 10 }, (_, i) => `col-${i}`);
    const children = childIds.map((id) => <Child key={id} />);

    const observedRefs: Array<ReturnType<typeof useLayoutEditor>> = [];
    let rerenderParent!: () => void;

    function WorkspaceColumnsStub({ children: c }: { children: ReactNode }) {
      const [, setTick] = useState(0);
      rerenderParent = () => setTick((n) => n + 1);
      const editor = useLayoutEditor(ORG_ID);
      observedRefs.push(editor);
      return <LayoutContext.Provider value={editor}>{c}</LayoutContext.Provider>;
    }

    render(
      <QueryClientProvider client={qc}>
        <ApiProvider client={api}>
          <WorkspaceColumnsStub>{children}</WorkspaceColumnsStub>
        </ApiProvider>
      </QueryClientProvider>,
    );

    consumerRenders = 0;
    const first = observedRefs[observedRefs.length - 1];
    observedRefs.length = 0;
    for (let i = 0; i < 20; i++) {
      await act(async () => rerenderParent());
    }

    expect(observedRefs).toHaveLength(20);
    expect(observedRefs.every((ref) => ref === first)).toBe(true);
    expect(consumerRenders).toBe(0);

    // Callbacks remain stable even after entering edit mode and applying a draft change.
    await act(async () => editorBox.current?.begin());
    expect(editorBox.current?.editing).toBe(true);
    expect(editorBox.current?.begin).toBe(first?.begin);
    expect(editorBox.current?.change).toBe(first?.change);
    expect(editorBox.current?.resize).toBe(first?.resize);
    expect(editorBox.current?.save).toBe(first?.save);
    expect(editorBox.current?.close).toBe(first?.close);

    await act(async () => editorBox.current?.change({ chatSide: "right" }));
    expect(editorBox.current?.layout.chatSide).toBe("right");
    await act(async () => editorBox.current?.close());
    expect(editorBox.current?.editing).toBe(false);
    expect(editorBox.current?.layout.chatSide).toBe("left");
  });
});
