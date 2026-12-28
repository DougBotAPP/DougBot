import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { useEffect } from "react";
import type { LiveEditorProps } from "@/components/live/editor";
import { mockForFile } from "./mock-for-file";

let editorRenders = 0;
let emitSelection: ((next: Parameters<LiveEditorProps["onSelection"]>[0]) => void) | null = null;
let triggerAsk: ((req?: Parameters<NonNullable<LiveEditorProps["onAsk"]>>[0]) => void) | null = null;

function MockSpreadsheetEditor(props: LiveEditorProps) {
  editorRenders++;
  emitSelection = props.onSelection;
  triggerAsk = props.onAsk ?? null;
  const { onSelection } = props;
  useEffect(() => onSelection({ label: "Planilha 1!A1", sheet: "s1", range: "A1" }), [onSelection]);
  return <div data-testid="mock-spreadsheet-editor" />;
}

await mockForFile("../src/components/live/spreadsheet", () => ({
  Spreadsheet: MockSpreadsheetEditor,
  WorkbookView: () => <div />,
}));

const { keys } = await import("@dougbot/client");
const everyoneMod = await import("@dougbot/client/lib/everyone");
const groupFacesMod = await import("@dougbot/client/lib/group-faces");
const workMod = await import("@dougbot/client/lib/work");
const { closeAllLiveRooms } = await import("@dougbot/client/live");
const { act, cleanup, fireEvent, waitFor, within } = await import("@testing-library/react");
const anchorMod = await import("@/chat/anchor");
const headerSearchCtx = await import("@/hooks/header-search-context");
const dmTabsMod = await import("@/hooks/useDmTabs");
const liveContextMod = await import("@/realtime/live-context");
const { ADA_ID, createFakeApi, ENG_ID, fakeLiveOf, GENERAL_ID, ORG_ID, seedDm, seedLegacyState, seedState } =
  await import("./fake-api");
const { headerSearchBox, renderApp, settle } = await import("./render");

afterEach(() => {
  cleanup();
  closeAllLiveRooms();
  localStorage.clear();
});

describe("ChannelPage context isolation and hot paths", () => {
  test("HeaderSearchRefsContext isolates kept ChannelViews, ChannelHeaders, and DmPage from search keystrokes and unrelated unreads", async () => {
    const state = seedLegacyState();
    state.channels.push({
      id: "c-other",
      name: "marketing",
      topic: "",
      visibility: "public",
      isMember: true,
      unreadCount: 0,
      createdAt: new Date().toISOString(),
    });
    seedDm(state, { type: "agent", id: ADA_ID }, { body: "Oi!" });
    seedDm(state, { type: "person", id: "u-joao" }, { body: "Olá!" });
    const api = createFakeApi(state);

    const requestSpy = spyOn(headerSearchCtx, "requestHeaderSearch");
    const { router, services } = await renderApp(`/org/${ORG_ID}/c/${ENG_ID}`, { api });
    await settle(6);
    await act(() =>
      router.navigate({ to: "/org/$orgId/c/$channelId", params: { orgId: ORG_ID, channelId: GENERAL_ID } }),
    );
    await settle(6);
    await act(() =>
      router.navigate({ to: "/org/$orgId/dm/agent/$agentId", params: { orgId: ORG_ID, agentId: ADA_ID } }),
    );
    await settle(6);
    // Mounting ChannelPage / DmPage without carried search does not force eager header-search hydration.
    expect(requestSpy).not.toHaveBeenCalled();
    requestSpy.mockRestore();

    const channelViewSpy = spyOn(everyoneMod, "offersEveryone");
    const channelHeaderSpy = spyOn(groupFacesMod, "groupFaces");
    const dmPageSpy = spyOn(dmTabsMod, "useDmTabs");

    const input = headerSearchBox();
    await settle(2);

    channelViewSpy.mockClear();
    channelHeaderSpy.mockClear();
    dmPageSpy.mockClear();

    for (let i = 1; i <= 20; i++) {
      await act(async () => {
        fireEvent.change(input, { target: { value: "searchquerytext12345".slice(0, i) } });
      });
    }
    expect(channelViewSpy).toHaveBeenCalledTimes(0);
    expect(channelHeaderSpy).toHaveBeenCalledTimes(0);
    expect(dmPageSpy).toHaveBeenCalledTimes(0);

    // Unrelated workspace channel unread updates do not re-render kept ChannelHeaders or DmPage.
    for (let i = 1; i <= 5; i++) {
      await act(async () => {
        services.queryClient.setQueryData(keys.channels(ORG_ID), (prev: unknown) =>
          Array.isArray(prev)
            ? prev.map((c: { id: string; unreadCount?: number }) =>
                c.id === "c-other" ? { ...c, unreadCount: (c.unreadCount ?? 0) + 1 } : c,
              )
            : prev,
        );
      });
      await settle(1);
    }
    expect(channelHeaderSpy).toHaveBeenCalledTimes(0);
    expect(dmPageSpy).toHaveBeenCalledTimes(0);

    // Unrelated DM unread updates do not re-render kept channel ChannelHeaders.
    for (let i = 1; i <= 5; i++) {
      await act(async () => {
        services.queryClient.setQueryData(keys.dms(ORG_ID), (prev: unknown) =>
          Array.isArray(prev)
            ? prev.map((d: { with?: { id?: string }; unread?: number }) =>
                d.with?.id === "u-joao" ? { ...d, unread: (d.unread ?? 0) + 1 } : d,
              )
            : prev,
        );
      });
      await settle(1);
    }
    expect(channelHeaderSpy).toHaveBeenCalledTimes(0);

    channelViewSpy.mockRestore();
    channelHeaderSpy.mockRestore();
    dmPageSpy.mockRestore();
  });

  test("ChannelThreadsProvider external store skips all 79 unaffected TimelineRows on open, reply, and close", async () => {
    const state = seedState();
    const baseAt = Date.now() - 3_600_000;
    state.messages = [];
    for (let i = 0; i < 80; i++) {
      state.messages.push({
        id: `m-${i}`,
        channelId: ENG_ID,
        threadId: null,
        author: { type: i % 2 === 0 ? "person" : "agent", id: i % 2 === 0 ? "u-walter" : ADA_ID },
        body: `Mensagem ${i}`,
        mentionedAgentIds: [],
        agentRunId: null,
        createdAt: new Date(baseAt + i * 1000).toISOString(),
      });
    }
    state.messages.push(
      {
        id: "m-reply-0",
        channelId: ENG_ID,
        threadId: "m-0",
        author: { type: "agent", id: ADA_ID },
        body: "Resposta na thread 0",
        mentionedAgentIds: [],
        agentRunId: null,
        createdAt: new Date(baseAt + 90_000).toISOString(),
      },
      {
        id: "m-reply-1",
        channelId: ENG_ID,
        threadId: "m-1",
        author: { type: "agent", id: ADA_ID },
        body: "Resposta na thread 1",
        mentionedAgentIds: [],
        agentRunId: null,
        createdAt: new Date(baseAt + 91_000).toISOString(),
      },
    );
    const initialAt = new Date(baseAt + 91_000).toISOString();
    const makeThread = (id: string, replyCount: number, lastActivityAt: string) => ({
      id,
      channelId: ENG_ID,
      channelName: "eng",
      channelKind: "channel" as const,
      title: null,
      rootText: `Mensagem ${id}`,
      rootAuthor: { type: "person" as const, id: "u-walter" },
      state: "open" as const,
      createdBy: "u-walter",
      closedBy: null,
      closedAt: null,
      archivedBy: null,
      archivedAt: null,
      context: null,
      replyCount,
      lastActivityAt,
      lastMessage: {
        author: { type: "agent" as const, id: ADA_ID },
        excerpt: "Resposta",
        createdAt: lastActivityAt,
      },
      participants: [
        { type: "person" as const, id: "u-walter" },
        { type: "agent" as const, id: ADA_ID },
      ],
      working: false,
      needsYou: false,
      openedByReplyAt: initialAt,
      suggestedResolved: false,
      canManage: true,
      createdAt: initialAt,
    });
    const api = createFakeApi(state);
    let serverThreads = [makeThread("m-0", 1, initialAt), makeThread("m-1", 1, initialAt)];
    const origInChannel = api.threads.inChannel.bind(api.threads);
    api.threads.inChannel = async (orgId, channelId, opts) => {
      if (channelId === ENG_ID && opts?.tab !== "archived") {
        return { threads: serverThreads.map((th) => ({ ...th })), nextCursor: null };
      }
      return origInChannel(orgId, channelId, opts);
    };
    const { services } = await renderApp(`/org/${ORG_ID}/c/${ENG_ID}?m=m-0`, { api });
    await settle(8);
    expect(document.querySelectorAll("article[data-message-id]").length).toBe(80);
    expect(document.querySelector('article[data-message-id="m-0"] .thread-line')).toBeTruthy();
    expect(document.querySelector('article[data-message-id="m-1"] .thread-line')).toBeTruthy();

    const rowSpy = spyOn(workMod, "statusReplyTime");
    const renderedIds = () => {
      const ids = new Set<string>();
      for (const call of rowSpy.mock.calls) {
        const msg = call[1] as { id?: string } | undefined;
        if (msg?.id?.startsWith("m-") && !msg.id.startsWith("m-reply-")) ids.add(msg.id);
      }
      return ids;
    };

    // Open thread panel for m-0: 0 of 79 unaffected rows (including m-1's thread) re-render.
    rowSpy.mockClear();
    const threadBtn = document.querySelector('article[data-message-id="m-0"] .thread-line') as HTMLElement;
    expect(threadBtn).toBeTruthy();
    await act(async () => fireEvent.click(threadBtn));
    await settle(6);
    const openRendered = renderedIds();
    expect([...openRendered].filter((id) => id !== "m-0")).toEqual([]);
    expect(threadBtn.getAttribute("aria-pressed")).toBe("true");

    // Receive a thread reply on m-0 (cloning unaffected m-1 thread info too): 0 of 79 unaffected rows re-render.
    rowSpy.mockClear();
    const updatedAt = new Date(baseAt + 120_000).toISOString();
    serverThreads = [makeThread("m-0", 2, updatedAt), makeThread("m-1", 1, initialAt)];
    await act(async () => {
      services.queryClient.setQueryData(keys.channelThreads(ORG_ID, ENG_ID, "all"), {
        threads: serverThreads.map((th) => ({ ...th })),
        nextCursor: null,
      });
    });
    await settle(4);
    const replyRendered = renderedIds();
    expect([...replyRendered].filter((id) => id !== "m-0")).toEqual([]);
    expect(replyRendered.has("m-0")).toBe(true);
    expect(document.querySelector('article[data-message-id="m-0"] .thread-line')?.textContent).toContain("2 respostas");

    // Close thread panel: 0 of 79 unaffected rows re-render.
    rowSpy.mockClear();
    const closeBtn = document.querySelector(".thread-head button[aria-label^='Fechar']") as HTMLElement;
    expect(closeBtn).toBeTruthy();
    await act(async () => fireEvent.click(closeBtn));
    await settle(4);
    const closeRendered = renderedIds();
    expect([...closeRendered].filter((id) => id !== "m-0")).toEqual([]);
    expect(document.querySelector('article[data-message-id="m-0"] .thread-line')?.getAttribute("aria-pressed")).toBe(
      "false",
    );

    rowSpy.mockRestore();
  });

  test("FileTalkContext external store isolates LiveFilePage Editor and docked ChannelView across 30 selection changes", async () => {
    const state = seedState();
    const api = createFakeApi(state);
    const live = fakeLiveOf.get(api);
    if (!live) throw new Error("missing live fake");
    const file = await live.addFile(ORG_ID, { kind: "spreadsheet", title: "Orçamento" });
    const channelId = `file-conversation-${file.id}`;
    const rootId = `file-root-${file.id}`;
    const at = new Date(Date.now() - 60_000).toISOString();
    state.messages.push({
      id: rootId,
      channelId,
      threadId: null,
      author: { type: "person", id: "u-walter" },
      body: "Orçamento",
      mentionedAgentIds: [],
      agentRunId: null,
      meta: { fileConversation: { artifactId: file.id, kind: "spreadsheet", title: "Orçamento" } },
      createdAt: at,
    });
    const get = api.artifacts.get;
    api.artifacts.get = async (...args) => ({
      ...(await get(...args)),
      conversation: { channelId, rootId, count: 1, lastAt: at, participants: [], working: false },
    });

    await renderApp(`/org/${ORG_ID}/drive/${file.id}`, { api });
    await live.server.settle();
    await settle(8);
    const aside = await waitFor(() => document.querySelector("aside.lf-talk") as HTMLElement);
    // Initial spreadsheet cell is dropped, leaving no empty composer header wrapper.
    expect(aside.querySelector(".lf-quote")).toBeNull();
    expect(aside.querySelector(".ac-composer__header")).toBeNull();

    const channelViewSpy = spyOn(everyoneMod, "offersEveryone");
    editorRenders = 0;
    channelViewSpy.mockClear();

    for (let i = 1; i <= 30; i++) {
      await act(async () => {
        emitSelection?.({ label: `Custos!A${i}:B${i}`, sheet: "s1", range: `A${i}:B${i}` });
      });
    }
    expect(editorRenders).toBe(0);
    expect(channelViewSpy).toHaveBeenCalledTimes(0);
    expect(aside.querySelector(".lf-quote")?.textContent).toBe("Sobre A30:B30 em Custos");

    // Sending reads getAbout() imperatively, attaches liveRef, and removes the quote and header cleanly.
    const composer = within(aside).getByRole("combobox", {
      name: "Escrever na planilha · use @ para chamar um agente",
    }) as HTMLTextAreaElement;
    await act(async () => fireEvent.change(composer, { target: { value: "Conferir totais" } }));
    await act(async () => fireEvent.keyDown(composer, { key: "Enter" }));
    await settle(6);
    const post = state.calls.filter((c) => c.method === "chat.post").at(-1);
    expect((post?.args[2] as { liveRef?: unknown } | undefined)?.liveRef).toEqual({
      artifactId: file.id,
      selection: { label: "Custos!A30:B30", sheet: "s1", range: "A30:B30" },
    });
    expect(aside.querySelector(".lf-quote")).toBeNull();
    expect(aside.querySelector(".ac-composer__header")).toBeNull();

    // Ask button prefills the composer without re-rendering Editor or ChannelView.
    editorRenders = 0;
    channelViewSpy.mockClear();
    await act(async () => {
      triggerAsk?.({ text: "revisar fórmulas" });
    });
    await settle(4);
    expect(editorRenders).toBe(0);
    expect(channelViewSpy).toHaveBeenCalledTimes(0);
    expect(composer.value).toBe("@ada revisar fórmulas ");
    expect(aside.querySelector(".lf-quote")?.textContent).toBe("Sobre A30:B30 em Custos");

    channelViewSpy.mockRestore();
  });

  test("ChannelPage hot path: O(1) slots lookup, memoized RunBlock, and zero-reflow hold()", async () => {
    const anchorsSpy = spyOn(anchorMod, "anchorsScroll").mockReturnValue(false);
    const origRO = globalThis.ResizeObserver;
    const roCallbacks: ResizeObserverCallback[] = [];
    globalThis.ResizeObserver = class {
      constructor(cb: ResizeObserverCallback) {
        roCallbacks.push(cb);
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;

    try {
      const state = seedState();
      const api = createFakeApi(state);
      const { services, sockets } = await renderApp(`/org/${ORG_ID}/c/${ENG_ID}`, { api });
      await settle(6);

      // Zero-reflow hold(): reads borderBoxSize without touching offsetHeight and short-circuits unchanged entries.
      const rows = [...document.querySelectorAll<HTMLElement>("article[data-message-id]")];
      expect(rows.length).toBeGreaterThan(0);
      let offsetHeightReads = 0;
      let rowRectReads = 0;
      for (const row of rows) {
        Object.defineProperty(row, "offsetHeight", {
          configurable: true,
          get() {
            offsetHeightReads++;
            return 64;
          },
        });
        const origRect = row.getBoundingClientRect.bind(row);
        row.getBoundingClientRect = () => {
          rowRectReads++;
          return origRect();
        };
      }
      const entries = rows.map(
        (target) =>
          ({
            target,
            borderBoxSize: [{ blockSize: 64, inlineSize: 400 }],
            contentRect: { height: 64, width: 400 },
          }) as unknown as ResizeObserverEntry,
      );
      for (let i = 0; i < 10; i++) {
        await act(async () => {
          for (const cb of roCallbacks) cb(entries, {} as ResizeObserver);
        });
      }
      expect(offsetHeightReads).toBe(0);
      expect(rowRectReads).toBe(0);

      // O(1) slots lookup: populate 100 unrelated thread caches under the channel key and finish a run.
      for (let i = 0; i < 100; i++) {
        services.queryClient.setQueryData(["org", ORG_ID, "channel", ENG_ID, "thread", `t-extra-${i}`], []);
      }

      const getQueriesDataSpy = spyOn(services.queryClient, "getQueriesData");
      const getQueryDataSpy = spyOn(services.queryClient, "getQueryData");
      const liveRunSpy = spyOn(liveContextMod, "useLiveRun");

      const sock = sockets.last();
      await act(async () => sock.open());
      await act(async () => sock.push({ type: "subscribed", channelId: ENG_ID }));
      await act(async () =>
        sock.push({
          type: "event",
          channelId: ENG_ID,
          event: {
            type: "agent.run",
            channelId: ENG_ID,
            runId: "run-hot-1",
            agentId: ADA_ID,
            threadId: null,
            status: "running",
            startedAt: new Date().toISOString(),
          },
        }),
      );
      await settle(4);

      getQueriesDataSpy.mockClear();
      getQueryDataSpy.mockClear();
      await act(async () => {
        sock.push({
          type: "event",
          channelId: ENG_ID,
          event: {
            type: "run.finished",
            channelId: ENG_ID,
            runId: "run-hot-1",
            agentId: ADA_ID,
            threadId: null,
            status: "done",
          },
        });
      });
      await settle(2);
      const channelPrefixScans = getQueriesDataSpy.mock.calls.filter((call) => {
        const key = (call[0] as { queryKey?: unknown[] } | undefined)?.queryKey;
        return Array.isArray(key) && key[0] === "org" && key[2] === "channel" && key[3] === ENG_ID && key.length === 4;
      }).length;
      const directMessageLookups = getQueryDataSpy.mock.calls.filter((call) => {
        const key = call[0] as unknown[] | undefined;
        return (
          Array.isArray(key) && key[0] === "org" && key[2] === "channel" && key[3] === ENG_ID && key[4] === "messages"
        );
      }).length;
      expect(channelPrefixScans).toBe(0);
      expect(directMessageLookups).toBeGreaterThan(0);

      // Land the run's message (rendered via memoized RunBlock) and append 10 unrelated messages.
      await act(async () => {
        services.queryClient.setQueryData(keys.messages(ORG_ID, ENG_ID), (prev: unknown) =>
          Array.isArray(prev)
            ? [
                ...prev,
                {
                  id: "m-run-landed",
                  channelId: ENG_ID,
                  threadId: null,
                  author: { type: "agent", id: ADA_ID },
                  body: "Resposta final do run",
                  mentionedAgentIds: [],
                  agentRunId: "run-hot-1",
                  createdAt: new Date().toISOString(),
                },
              ]
            : prev,
        );
      });
      await settle(4);
      expect(document.querySelector('article[data-message-id="m-run-landed"]')).toBeTruthy();

      liveRunSpy.mockClear();
      for (let i = 0; i < 10; i++) {
        await act(async () => {
          services.queryClient.setQueryData(keys.messages(ORG_ID, ENG_ID), (prev: unknown) =>
            Array.isArray(prev)
              ? [
                  ...prev,
                  {
                    id: `m-extra-${i}`,
                    channelId: ENG_ID,
                    threadId: null,
                    author: { type: "person", id: "u-walter" },
                    body: `Extra ${i}`,
                    mentionedAgentIds: [],
                    agentRunId: null,
                    createdAt: new Date(Date.now() + (i + 1) * 1000).toISOString(),
                  },
                ]
              : prev,
          );
        });
        await settle(1);
      }
      expect(liveRunSpy).toHaveBeenCalledTimes(0);

      getQueriesDataSpy.mockRestore();
      getQueryDataSpy.mockRestore();
      liveRunSpy.mockRestore();
    } finally {
      anchorsSpy.mockRestore();
      globalThis.ResizeObserver = origRO;
    }
  });
});
