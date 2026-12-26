import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import type {
  AppNotification,
  Issue,
  ManagedTask,
  Message,
  TaskManagerView,
  WhatsAppAccount,
  WhatsAppChat,
  WhatsAppMessage,
} from "@dougbot/client";
import { emptyStreams } from "@dougbot/client";
import type { PeerUser } from "@dougbot/live/awareness";
import { type DeckView, SLIDE_H, SLIDE_W, type SlideView, themeOf } from "@dougbot/live/slides";
import {
  createMemoryHistory,
  createRootRouteWithContext,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { createElement, Fragment, type ReactNode, useState } from "react";
import { AppProviders, type AppServices } from "@/app/providers";
import { createQueryClient } from "@/app/query-client";
import type { RouterContext } from "@/app/router-context";
import { QueueWaitTurns } from "@/components/ComputerQueue";
import { Rail } from "@/components/live/slides/Rail";
import { OrgProvider } from "@/components/org-context";
import { useTaskLive } from "@/components/TaskConversation";
import { createI18n } from "@/i18n";
import { createToastStore } from "@/lib/toast";
import { NotificationsPage } from "@/pages/NotificationsPage";
import { TaskManagerPage } from "@/pages/TaskManagerPage";
import { WhatsAppPage } from "@/pages/WhatsAppPage";
import { createStreamsStore } from "@/realtime/context";
import { RealtimeContext } from "@/realtime/live-context";
import { ADA_ID, ATLAS_ID, createFakeApi, ENG_ID, seedState } from "./fake-api";
import { createFakeAuth } from "./fake-auth";
import { fakeSockets } from "./fake-socket";
import { notification } from "./fakes/notifications";

afterEach(() => {
  cleanup();
  localStorage.clear();
});

function makeServices(api: ReturnType<typeof createFakeApi>): AppServices {
  const toasts = createToastStore();
  const i18n = createI18n("pt-BR");
  const queryClient = createQueryClient({
    onUnauthorized: () => {},
    onMutationError: () => {},
    describeError: () => "err",
  });
  queryClient.setDefaultOptions({ queries: { retry: false, retryDelay: 0, refetchOnWindowFocus: false } });
  return { api, auth: createFakeAuth().auth, queryClient, i18n, toasts, createSocket: fakeSockets().factory };
}

async function mountRouted(
  node: ReactNode,
  api: ReturnType<typeof createFakeApi>,
  store: ReturnType<typeof createStreamsStore> = createStreamsStore(emptyStreams),
) {
  const services = makeServices(api);
  const me = await api.account.me();
  const org = me?.organizations[0];
  if (!me || !org) throw new Error("Missing seeded org");
  const content = createElement(
    RealtimeContext.Provider,
    { value: { connection: null, streams: store } },
    createElement(OrgProvider, { org, me } as Parameters<typeof OrgProvider>[0], node),
  );
  const rootRoute = createRootRouteWithContext<RouterContext>()({ component: Outlet });
  const indexRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "$",
    component: () => content,
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([indexRoute]),
    history: createMemoryHistory({ initialEntries: ["/page"] }),
    context: { queryClient: services.queryClient, api },
  });
  const rendered = render(
    createElement(
      AppProviders,
      { services } as Parameters<typeof AppProviders>[0],
      createElement(RouterProvider, { router }),
    ),
  );
  for (let i = 0; i < 8; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
  return { ...rendered, services };
}

async function waitRaf() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 25));
  });
}

describe("structural stream callers: zero wakeups on 60fps text streaming", () => {
  test("useTaskLive ignores draft/reasoning frames and reacts immediately to run start/finish", async () => {
    const store = createStreamsStore(emptyStreams);
    store.apply({
      type: "agent.run",
      channelId: ENG_ID,
      threadId: "t-other",
      runId: "r-noise",
      agentId: ADA_ID,
      status: "running",
    } as never);
    // Enter steady-state streaming (first draft sets initial draft entry).
    store.apply({
      type: "agent.draft",
      channelId: ENG_ID,
      threadId: "t-other",
      runId: "r-noise",
      agentId: ADA_ID,
      key: "d1",
      at: 0,
      text: "start",
    } as never);
    await waitRaf();

    let wakes = 0;
    const origSub = store.subscribe;
    const origSubSlice = store.subscribeSlice;
    store.subscribe = (l) =>
      origSub(() => {
        wakes++;
        l();
      });
    store.subscribeSlice = (slice, l) =>
      origSubSlice(slice, () => {
        wakes++;
        l();
      });

    const issues: Pick<Issue, "conversation">[] = Array.from({ length: 30 }, (_, i) => ({
      conversation: { channelId: ENG_ID, rootId: `t-${i}`, count: 2, working: false, lastAt: null, participants: [] },
    }));

    function Card({ issue, idx }: { issue: Pick<Issue, "conversation">; idx: number }) {
      const live = useTaskLive(issue);
      return createElement("div", { "data-card": String(idx), "data-live": live ? "1" : "0" });
    }

    const { container } = render(
      createElement(
        RealtimeContext.Provider,
        { value: { connection: null, streams: store } },
        createElement(
          Fragment,
          null,
          issues.map((issue, idx) => createElement(Card, { key: idx, issue, idx })),
        ),
      ),
    );
    wakes = 0;

    // Stream 20 draft + reasoning frames on an unrelated running agent: zero wakes!
    for (let i = 1; i <= 20; i++) {
      store.apply({
        type: "agent.draft",
        channelId: ENG_ID,
        threadId: "t-other",
        runId: "r-noise",
        agentId: ADA_ID,
        key: "d1",
        at: i,
        text: `chunk-${i}`,
      } as never);
      store.apply({
        type: "agent.reasoning",
        channelId: ENG_ID,
        threadId: "t-other",
        runId: "r-noise",
        agentId: ADA_ID,
        text: `think-${i}`,
      } as never);
    }
    await waitRaf();
    expect(wakes).toBe(0);
    expect(container.querySelector('[data-card="0"]')?.getAttribute("data-live")).toBe("0");

    // Structural run start on card 0 updates immediately.
    await act(async () => {
      store.apply({
        type: "agent.run",
        channelId: ENG_ID,
        threadId: "t-0",
        runId: "r-card0",
        agentId: ATLAS_ID,
        status: "running",
      } as never);
    });
    await waitRaf();
    expect(container.querySelector('[data-card="0"]')?.getAttribute("data-live")).toBe("1");
    expect(container.querySelector('[data-card="1"]')?.getAttribute("data-live")).toBe("0");

    // Structural finish clears it immediately.
    await act(async () => {
      store.apply({
        type: "run.finished",
        channelId: ENG_ID,
        threadId: "t-0",
        runId: "r-card0",
        agentId: ATLAS_ID,
      } as never);
    });
    await waitRaf();
    expect(container.querySelector('[data-card="0"]')?.getAttribute("data-live")).toBe("0");
  });

  test("QueueWaitTurns ignores draft streaming and reacts to receipts and run start", async () => {
    const store = createStreamsStore(emptyStreams);
    store.apply({
      type: "agent.run",
      channelId: ENG_ID,
      threadId: null,
      runId: "r-live",
      agentId: ADA_ID,
      status: "running",
    } as never);
    store.apply({
      type: "agent.draft",
      channelId: ENG_ID,
      threadId: null,
      runId: "r-live",
      agentId: ADA_ID,
      key: "d1",
      at: 0,
      text: "start",
    } as never);
    await waitRaf();

    let wakes = 0;
    const origSub = store.subscribe;
    const origSubSlice = store.subscribeSlice;
    store.subscribe = (l) =>
      origSub(() => {
        wakes++;
        l();
      });
    store.subscribeSlice = (slice, l) =>
      origSubSlice(slice, () => {
        wakes++;
        l();
      });

    const messages: Message[] = [
      {
        id: "m-1",
        channelId: ENG_ID,
        threadId: null,
        author: { type: "user", id: "u-walter" },
        body: "Oi @atlas",
        createdAt: new Date().toISOString(),
        editedAt: null,
        reactions: [],
        attachments: [],
        replyCount: 0,
      } as unknown as Message,
    ];
    const api = createFakeApi(seedState());
    const { container } = await mountRouted(createElement(QueueWaitTurns, { channelId: ENG_ID, messages }), api, store);
    wakes = 0;

    // Stream draft frames on r-live: QueueWaitTurns must not wake up.
    for (let i = 1; i <= 20; i++) {
      store.apply({
        type: "agent.draft",
        channelId: ENG_ID,
        threadId: null,
        runId: "r-live",
        agentId: ADA_ID,
        key: "d1",
        at: i,
        text: `tok-${i}`,
      } as never);
    }
    await waitRaf();
    expect(wakes).toBe(0);
    expect(container.querySelectorAll(".cq-turn").length).toBe(0);

    // Queue a receipt for m-1 -> turn appears.
    await act(async () => {
      store.apply({
        type: "message.handled",
        channelId: ENG_ID,
        threadId: null,
        messageId: "m-1",
        agentId: ATLAS_ID,
        runId: "r-queued",
        status: "waiting_input",
        computer: "queued",
      } as never);
    });
    await waitRaf();
    expect(wakes).toBeGreaterThan(0);
    expect(container.querySelectorAll(".cq-turn").length).toBe(1);

    // Once r-queued actually starts running, the wait turn disappears.
    await act(async () => {
      store.apply({
        type: "agent.run",
        channelId: ENG_ID,
        threadId: null,
        runId: "r-queued",
        agentId: ATLAS_ID,
        status: "running",
      } as never);
    });
    await waitRaf();
    expect(container.querySelectorAll(".cq-turn").length).toBe(0);
  });
});

describe("NotificationsPage: isolated inline reply typing & O(1) J/K nav", () => {
  test("typing inline reply triggers 0 page commits, preserves draft on cancel, and clears on send", async () => {
    const now = Date.now();
    const items: AppNotification[] = Array.from({ length: 12 }, (_, i) =>
      notification({
        id: `n-${i}`,
        kind: "mention",
        actors: [{ type: "user", id: "u-joao" }],
        source: { channelId: ENG_ID, messageId: `m-${i}`, threadId: `m-${i}` },
        latest: { text: `@walter aviso ${i}` },
        updatedAt: new Date(now - i * 3_600_000).toISOString(),
      }),
    );
    let siblingLatestReads = 0;
    const siblingItem = items[1] as AppNotification;
    const rawSiblingLatest = siblingItem.latest;
    Object.defineProperty(siblingItem, "latest", {
      enumerable: true,
      get() {
        siblingLatestReads++;
        return rawSiblingLatest;
      },
    });

    const state = seedState({ notifications: items });
    const api = createFakeApi(state);
    api.notifications.list = async () => ({
      items,
      nextCursor: null,
      counts: { all: items.length, waiting: 0, unread: items.length, mentions: items.length, reactions: 0 },
    });

    const { container } = await mountRouted(createElement(NotificationsPage), api);

    // J/K navigation works without calling querySelectorAll(".nt [data-n]").
    const qsaSpy = spyOn(document, "querySelectorAll");
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "j", bubbles: true }));
    });
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "j", bubbles: true }));
    });
    expect(container.querySelector('[data-n="n-1"]')?.classList.contains("is-cur")).toBe(true);
    const scannedRows = qsaSpy.mock.calls.filter(([sel]) => String(sel).includes("[data-n]"));
    expect(scannedRows.length).toBe(0);
    qsaSpy.mockRestore();

    // Open inline reply on first row.
    const replyBtn = container.querySelector('[data-n="n-0"] [data-act="reply"]') as HTMLButtonElement;
    await act(async () => {
      fireEvent.click(replyBtn);
    });
    const ta = container.querySelector("textarea") as HTMLTextAreaElement;
    expect(ta).toBeTruthy();

    // Typing 8 edits in the composer triggers ZERO re-renders on sibling notification rows.
    siblingLatestReads = 0;
    for (const next of ["o", "oi", "oi ", "oi t", "oi ti", "oi tim", "oi time", "oi time!"]) {
      await act(async () => {
        fireEvent.change(ta, { target: { value: next } });
      });
    }
    expect(siblingLatestReads).toBe(0);
    expect(ta.value).toBe("oi time!");

    // Cancel and reopen preserves draft text.
    await act(async () => {
      fireEvent.keyDown(ta, { key: "Escape" });
    });
    expect(container.querySelector("textarea")).toBeNull();
    await act(async () => {
      fireEvent.click(container.querySelector('[data-n="n-0"] [data-act="reply"]') as HTMLButtonElement);
    });
    const reopened = container.querySelector("textarea") as HTMLTextAreaElement;
    expect(reopened.value).toBe("oi time!");

    // Submit sends exact text and clears the saved draft.
    await act(async () => {
      fireEvent.keyDown(reopened, { key: "Enter", metaKey: true });
    });
    for (let i = 0; i < 6; i++) {
      await act(async () => {
        await new Promise((r) => setTimeout(r, 0));
      });
    }
    const post = state.calls.find((c) => c.method === "chat.post");
    expect(post?.args[1]).toBe(ENG_ID);
    expect(post?.args[2]).toMatchObject({ body: "oi time!" });

    await act(async () => {
      fireEvent.click(container.querySelector('[data-n="n-0"] [data-act="reply"]') as HTMLButtonElement);
    });
    expect((container.querySelector("textarea") as HTMLTextAreaElement).value).toBe("");
  });
});

describe("WhatsAppPage: isolated composer leaf & chat-switch reset", () => {
  test("typing in composer triggers 0 WhatsAppPage renders and switching chats resets draft", async () => {
    const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
    const ACCOUNT_ID = id(1);
    const CHAT_0 = id(2);
    const CHAT_1 = id(3);
    const account: WhatsAppAccount = {
      id: ACCOUNT_ID,
      label: "Comercial",
      status: "connected",
      phone: "5511911112222",
      pushName: "Loja",
      qr: null,
      people: [],
      agentId: null,
      instructions: "",
      agentOn: false,
      agentMode: "auto",
      agentStyle: { waitSeconds: 8, pace: "natural", messages: 3, quietMinutes: 60 },
      provider: "evolution",
      autoReply: null,
      pixConfig: null,
      kanbanBoardId: null,
      ignoredCount: 0,
      unreadCount: 0,
      needsPersonCount: 0,
      suggestionsCount: 0,
      mine: true,
      manage: true,
      createdAt: "2026-11-20T10:00:00.000Z",
    };

    const makeChat = (cid: string, name: string, phone: string): WhatsAppChat => ({
      id: cid,
      phone,
      name,
      group: false,
      ignored: false,
      lastAt: new Date().toISOString(),
      lastText: "Oi",
      lastKind: "text",
      lastFromMe: false,
      lastStatus: "received",
      unread: 0,
      agent: null,
      agentQuietUntil: null,
      agentNote: "",
      member: null,
      client: null,
      tags: [],
      notes: "",
      checklist: [],
      dossier: null,
      kanbanCardId: null,
      pausedUntil: null,
      awaitingReply: false,
      needsPerson: false,
      suggestion: null,
    });
    const chats = [makeChat(CHAT_0, "Cliente Zero", "5511900000000"), makeChat(CHAT_1, "Cliente Um", "5511900000001")];
    const makeMsg = (mid: string, cid: string, body: string): WhatsAppMessage => ({
      id: mid,
      chatId: cid,
      fromMe: false,
      senderName: "Cliente",
      senderPhone: "5511900000000",
      kind: "text",
      body,
      replyToId: null,
      media: null,
      file: false,
      status: "received",
      sentByUserId: null,
      sentByAgentId: null,
      at: new Date().toISOString(),
    });
    const messagesByChat: Record<string, WhatsAppMessage[]> = {
      [CHAT_0]: [makeMsg(id(10), CHAT_0, "Olá da conversa 0")],
      [CHAT_1]: [makeMsg(id(11), CHAT_1, "Olá da conversa 1")],
    };

    const sent: { chatId: string; text: string }[] = [];
    const api = createFakeApi(seedState());
    (api as { whatsapp?: unknown }).whatsapp = {
      overview: async () => ({ on: true, qr: true, manage: true, accounts: [account] }),
      chats: async () => ({ chats, next: null }),
      messages: async (_orgId: string, _accId: string, cid: string) => ({
        chat: chats.find((c) => c.id === cid) ?? chats[0],
        messages: messagesByChat[cid] ?? [],
        next: null,
      }),
      stickers: async () => ({ stickers: [] }),
      clients: async () => ({ clients: [] }),
      read: async () => ({ read: 0 }),
      typing: async () => ({ told: true }),
      voices: async () => ({ on: false, default: "", voices: [] }),
      quickReplies: async () => ({ replies: [] }),
      brain: async () => {
        throw new Error("no brain");
      },
      send: async (_orgId: string, _accId: string, body: { chatId: string; text: string }) => {
        sent.push({ chatId: body.chatId, text: body.text });
        return { chatId: body.chatId, messageId: id(99) };
      },
    };

    let chatListNameReads = 0;
    const otherChat = chats[1] as WhatsAppChat;
    const rawChatName = otherChat.name;
    Object.defineProperty(otherChat, "name", {
      enumerable: true,
      get() {
        chatListNameReads++;
        return rawChatName;
      },
    });
    let bubbleBodyReads = 0;
    const activeMsg = messagesByChat[CHAT_0]?.[0] as WhatsAppMessage;
    const rawMsgBody = activeMsg.body;
    Object.defineProperty(activeMsg, "body", {
      enumerable: true,
      get() {
        bubbleBodyReads++;
        return rawMsgBody;
      },
    });

    function Harness() {
      const [cid, setCid] = useState(CHAT_0);
      return createElement(WhatsAppPage, {
        accountId: ACCOUNT_ID,
        chatId: cid,
        onPick: ({ chat }) => {
          if (chat) setCid(chat);
        },
      });
    }

    const { container } = await mountRouted(createElement(Harness), api);
    const ta = container.querySelector(".wa-conv__foot textarea") as HTMLTextAreaElement;
    expect(ta).toBeTruthy();

    // Typing keystrokes in the composer triggers ZERO re-renders of ChatRow or Conversation bubbles.
    chatListNameReads = 0;
    bubbleBodyReads = 0;
    for (const v of ["O", "Ol", "Olá", "Olá!"]) {
      await act(async () => {
        fireEvent.change(ta, { target: { value: v } });
      });
    }
    expect(chatListNameReads).toBe(0);
    expect(bubbleBodyReads).toBe(0);
    expect(ta.value).toBe("Olá!");

    // Clicking the second chat switches Conversation (key={chatId}) and resets the composer draft cleanly.
    const chatButtons = [...container.querySelectorAll<HTMLButtonElement>(".wa-chat")];
    const secondChat = chatButtons.find((el) => el.textContent?.includes("Cliente Um"));
    expect(secondChat).toBeTruthy();
    await act(async () => {
      fireEvent.click(secondChat as HTMLButtonElement);
    });
    for (let i = 0; i < 6; i++) {
      await act(async () => {
        await new Promise((r) => setTimeout(r, 0));
      });
    }
    const taChat1 = container.querySelector(".wa-conv__foot textarea") as HTMLTextAreaElement;
    expect(taChat1.value).toBe("");

    // Sending delivers exact message for CHAT_1.
    await act(async () => {
      fireEvent.change(taChat1, { target: { value: "Respondendo chat 1" } });
    });
    await act(async () => {
      fireEvent.keyDown(taChat1, { key: "Enter" });
    });
    for (let i = 0; i < 4; i++) {
      await act(async () => {
        await new Promise((r) => setTimeout(r, 0));
      });
    }
    expect(sent).toEqual([{ chatId: CHAT_1, text: "Respondendo chat 1" }]);
  });
});

describe("TaskManagerPage: leaf elapsed-time ticks never re-render page root", () => {
  test("1s ticks update elapsed clock while TaskManagerPage commits 0 times", async () => {
    const ago = (sec: number) => new Date(Date.now() - sec * 1_000).toISOString();
    const tasks: ManagedTask[] = [
      {
        runId: "r-run-0",
        agentId: ADA_ID,
        channelId: ENG_ID,
        channelKind: "channel",
        channelName: "eng",
        threadId: null,
        status: "running",
        startedAt: ago(10),
        createdAt: ago(10),
        label: "Analisando vendas",
        background: true,
        routine: { id: "rt-0", name: "Rotina 0" },
        plan: null,
        requester: { userId: "u-walter", name: "Walter" },
        brain: "model",
        machine: null,
        now: null,
        steps: 2,
        pendingMessageIds: [],
        canStop: true,
      },
    ];
    let taskLabelReads = 0;
    const runningTask = tasks[0] as ManagedTask;
    const rawLabel = runningTask.label;
    Object.defineProperty(runningTask, "label", {
      enumerable: true,
      get() {
        taskLabelReads++;
        return rawLabel;
      },
    });
    const view: TaskManagerView = {
      tasks,
      ended: [],
      activity: { [ADA_ID]: Array.from({ length: 60 }, () => 2) },
    };
    const api = createFakeApi(seedState({ taskManager: view }));

    const timers = new Map<number, { fn: () => void; ms: number }>();
    let nextId = 1;
    const origSetInterval = globalThis.setInterval;
    const origClearInterval = globalThis.clearInterval;
    const origWinSetInterval = window.setInterval;
    const origWinClearInterval = window.clearInterval;
    const origNow = Date.now;
    let fakeNow = origNow();

    try {
      const fakeSet = ((fn: () => void, ms?: number) => {
        const id = nextId++;
        timers.set(id, { fn, ms: ms ?? 0 });
        return id;
      }) as unknown as typeof setInterval;
      const fakeClear = ((id: number) => {
        timers.delete(id);
      }) as unknown as typeof clearInterval;
      globalThis.setInterval = fakeSet;
      globalThis.clearInterval = fakeClear;
      window.setInterval = fakeSet;
      window.clearInterval = fakeClear;
      Date.now = () => fakeNow;

      const { container } = await mountRouted(createElement(TaskManagerPage), api);

      expect(container.querySelectorAll(".tm-row").length).toBeGreaterThan(0);
      const timeEls = container.querySelectorAll(".tm-cell--time");
      const timeEl = timeEls[timeEls.length - 1];
      expect(timeEl).toBeTruthy();
      const clockBefore = timeEl?.textContent;
      expect(clockBefore).toBeTruthy();

      taskLabelReads = 0;
      for (let i = 0; i < 5; i++) {
        fakeNow += 1_000;
        await act(async () => {
          for (const { fn, ms } of timers.values()) {
            if (ms <= 1_000) fn();
          }
        });
      }

      // Only the leaf TaskTime updated; TaskManagerPage and TaskRow did not re-render.
      expect(taskLabelReads).toBe(0);
      const clockAfter = timeEl?.textContent;
      expect(clockAfter).toBeTruthy();
      expect(clockAfter).not.toBe(clockBefore);
    } finally {
      Date.now = origNow;
      globalThis.setInterval = origSetInterval;
      globalThis.clearInterval = origClearInterval;
      window.setInterval = origWinSetInterval;
      window.clearInterval = origWinClearInterval;
    }
  });
});

describe("Slides Rail: editing one slide skips rendering untouched thumbnails", () => {
  test("updating slide 0 reads slide 0 elements and performs 0 reads on untouched slides 1..14", () => {
    const elementReads = new Map<string, number>();
    const makeSlide = (i: number, title: string): SlideView => {
      const id = `s-${i}`;
      const rawElements: SlideView["elements"] = [
        {
          id: `el-${i}`,
          type: "text",
          role: "title",
          x: 80,
          y: 80,
          w: 1760,
          h: 160,
          z: 1,
          text: [{ runs: [{ text: `${title} ${i}` }] }],
        } as unknown as SlideView["elements"][number],
      ];
      const slide = {
        id,
        index: i,
        layout: "title-body" as const,
        hidden: false,
        notes: "",
      };
      Object.defineProperty(slide, "elements", {
        enumerable: true,
        get() {
          elementReads.set(id, (elementReads.get(id) ?? 0) + 1);
          return rawElements;
        },
      });
      return slide as SlideView;
    };

    const baseSlides = Array.from({ length: 15 }, (_, i) => makeSlide(i, "Inicial"));
    const theme = themeOf("sky");
    const peers = new Map();
    const noop = () => {};
    const looks = (user: PeerUser) => ({
      user,
      name: "Ada",
      color: "#3b82f6",
      onColor: "#ffffff",
    });
    const services = makeServices(createFakeApi(seedState()));

    const tree = (deck: DeckView) =>
      createElement(
        AppProviders,
        { services } as Parameters<typeof AppProviders>[0],
        createElement(Rail, {
          deck,
          theme,
          current: "s-0",
          readOnly: false,
          peersBySlide: peers,
          looks,
          onPick: noop,
          onMove: noop,
          onNewAfter: noop,
          onDuplicate: noop,
          onHide: noop,
          onDelete: noop,
          onPresentFrom: noop,
        }),
      );

    const { container, rerender } = render(tree({ theme: "sky", w: SLIDE_W, h: SLIDE_H, slides: baseSlides }));
    expect(container.querySelector('[data-slide="s-0"]')?.textContent).toContain("Inicial 0");

    // Clear read counters after initial mount, then apply 5 edits to slide 0 (new DeckView, unchanged slides 1..14).
    elementReads.clear();
    for (let e = 1; e <= 5; e++) {
      const nextSlides = baseSlides.slice();
      nextSlides[0] = makeSlide(0, `Editado ${e}`);
      rerender(tree({ theme: "sky", w: SLIDE_W, h: SLIDE_H, slides: nextSlides }));
    }

    expect(container.querySelector('[data-slide="s-0"]')?.textContent).toContain("Editado 5 0");
    expect(elementReads.get("s-0")).toBeGreaterThan(0);
    for (let i = 1; i < 15; i++) {
      expect(elementReads.get(`s-${i}`) ?? 0).toBe(0);
    }
  });
});
