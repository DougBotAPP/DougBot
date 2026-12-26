import { afterEach, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import type { ThreadInfo } from "@dougbot/client";
import { act, cleanup, fireEvent, within } from "@testing-library/react";
import { ADA_ID, createFakeApi, ENG_ID, LODI_ID, ORG_ID, seedDm, seedState, withRightHand } from "./fake-api";
import { renderApp, screen, settle } from "./render";

afterEach(() => {
  cleanup();
  localStorage.clear();
});

const click = async (el: Element) => {
  await act(async () => fireEvent.click(el));
  await settle(4);
};

function makeThread(channelId: string, overrides: Partial<ThreadInfo> & { id: string; rootText: string }): ThreadInfo {
  const now = new Date().toISOString();
  return {
    channelId,
    channelName: channelId,
    channelKind: channelId.startsWith("dm-") ? "dm" : "channel",
    title: null,
    rootAuthor: { type: "agent", id: LODI_ID },
    state: "open",
    createdBy: "u-walter",
    closedBy: null,
    closedAt: null,
    archivedBy: null,
    archivedAt: null,
    context: null,
    replyCount: 1,
    lastActivityAt: now,
    lastMessage: null,
    participants: [
      { type: "person", id: "u-walter" },
      { type: "agent", id: LODI_ID },
    ],
    working: false,
    needsYou: false,
    openedByReplyAt: now,
    suggestedResolved: false,
    canManage: true,
    createdAt: now,
    ...overrides,
  };
}

test("parallel conversations open in a side panel (not a popover), omit quiet 'Aberta' noise, show last-reply previews, filter and drill down with Back", async () => {
  const state = seedState();
  withRightHand(state);
  const channelId = seedDm(state, { type: "agent", id: LODI_ID });
  const api = createFakeApi(state);
  const rootId = `m-${channelId}`;

  const sharedBgRoot =
    "Isso vai levar um tempo, então sigo em segundo plano. Te aviso aqui. O próximo update deve sair em ~10 min.";

  const allThreads: ThreadInfo[] = [
    makeThread(channelId, {
      id: rootId,
      rootText: sharedBgRoot,
      replyCount: 3,
      needsYou: true,
      lastMessage: {
        author: { type: "agent", id: LODI_ID },
        excerpt: "Relatório de tráfego pronto para aprovação final",
        createdAt: new Date().toISOString(),
      },
    }),
    makeThread(channelId, {
      id: "th-working",
      rootText: sharedBgRoot,
      replyCount: 2,
      working: true,
      worker: LODI_ID,
      lastMessage: {
        author: { type: "agent", id: LODI_ID },
        excerpt: "Renderizando corte do vídeo promocional",
        createdAt: new Date().toISOString(),
      },
    }),
    makeThread(channelId, {
      id: "th-quiet",
      rootText: "Checklist de publicação da semana",
      replyCount: 0,
      lastMessage: {
        author: { type: "person", id: "u-walter" },
        excerpt: "Checklist de publicação da semana",
        createdAt: new Date().toISOString(),
      },
    }),
    makeThread(channelId, {
      id: "th-extra",
      rootText: `Revisão de contratos sem espaços: ${"supercalifragilisticexpialidocious".repeat(3)}`,
      replyCount: 8,
      lastMessage: {
        author: { type: "agent", id: LODI_ID },
        excerpt: "Cláusula 4 ajustada conforme combinado",
        createdAt: new Date().toISOString(),
      },
    }),
  ];
  const archivedThreads: ThreadInfo[] = [
    makeThread(channelId, {
      id: "th-archived",
      rootText: "Campanha antiga de outubro",
      state: "archived",
      replyCount: 5,
    }),
  ];

  api.threads.inChannel = async (_orgId, _channelId, filter) => ({
    threads: filter?.tab === "archived" ? archivedThreads : allThreads,
    nextCursor: null,
  });
  api.threads.get = async (_orgId, id) => {
    const found = [...allThreads, ...archivedThreads].find((th) => th.id === id);
    if (!found) throw new Error("not found");
    return found;
  };

  await renderApp(`/org/${ORG_ID}/dm/agent/${LODI_ID}`, { api });
  await settle(10);

  const trigger = screen().getByRole("button", { name: "Conversas paralelas" });
  expect(trigger.getAttribute("aria-pressed")).toBe("false");
  await click(trigger);

  // Opens as a side panel, never a floating popover dialog.
  expect(screen().queryByRole("dialog", { name: "Conversas paralelas" })).toBeNull();
  const side = screen().getByRole("complementary", { name: "Conversas paralelas" });
  expect(side.classList.contains("thread-panel")).toBe(true);
  expect(trigger.getAttribute("aria-pressed")).toBe("true");

  // Quiet open threads do not spam "Aberta"; actionable states do appear.
  expect(within(side).queryByText("Aberta")).toBeNull();
  expect(within(side).getByText("Esperando você")).toBeTruthy();
  expect(within(side).getByText("Trabalhando")).toBeTruthy();

  // Last-message preview distinguishes threads with identical background-work roots.
  expect(within(side).getByText(/Relatório de tráfego pronto para aprovação final/)).toBeTruthy();
  expect(within(side).getByText(/Renderizando corte do vídeo promocional/)).toBeTruthy();

  // Accent-insensitive search filters by preview and title.
  const search = within(side).getByRole("searchbox", { name: "Buscar threads" });
  await act(async () => fireEvent.change(search, { target: { value: "relatorio" } }));
  await settle(3);
  expect(side.querySelectorAll(".threads-panel__item")).toHaveLength(1);

  // Clicking a card opens the thread with a back button returning to the list and keeping the search.
  await click(side.querySelector(".threads-panel__item") as HTMLElement);
  await settle(4);
  const threadAside = screen().getByRole("complementary", { name: "Thread" });
  const back = within(threadAside).getByRole("button", { name: "Voltar para Conversas paralelas" });
  await click(back);

  const restored = screen().getByRole("complementary", { name: "Conversas paralelas" });
  expect((within(restored).getByRole("searchbox", { name: "Buscar threads" }) as HTMLInputElement).value).toBe(
    "relatorio",
  );

  // Clearing search and switching tabs shows Com trabalho and Arquivadas.
  await click(within(restored).getByRole("button", { name: "Limpar busca" }));
  expect(restored.querySelectorAll(".threads-panel__item")).toHaveLength(4);

  await click(within(restored).getByRole("radio", { name: /Com trabalho/ }));
  expect(restored.querySelectorAll(".threads-panel__item")).toHaveLength(2);

  await click(within(restored).getByRole("radio", { name: /Arquivadas/ }));
  expect(within(restored).getByText("Campanha antiga de outubro")).toBeTruthy();
  expect(within(restored).getByText("Arquivada")).toBeTruthy();

  // Esc closes the side panel cleanly.
  await act(async () => fireEvent.keyDown(document.activeElement as Element, { key: "Escape" }));
  await settle(3);
  expect(screen().queryByRole("complementary", { name: "Conversas paralelas" })).toBeNull();
  expect(trigger.getAttribute("aria-pressed")).toBe("false");
});

test("group channel header menu opens Threads in the side panel", async () => {
  const state = seedState();
  const api = createFakeApi(state);
  api.threads.inChannel = async (_orgId, _channelId, filter) => ({
    threads:
      filter?.tab === "archived"
        ? []
        : [
            makeThread(ENG_ID, {
              id: "m-1",
              channelName: "eng",
              rootText: "Deploy da versão 2.4",
              participants: [
                { type: "person", id: "u-walter" },
                { type: "agent", id: ADA_ID },
              ],
            }),
          ],
    nextCursor: null,
  });

  await renderApp(`/org/${ORG_ID}/c/${ENG_ID}`, { api });
  await settle(10);

  const more = within(document.querySelector(".channel__header") as HTMLElement).getByRole("button", { name: "Mais" });
  more.focus();
  await act(async () => {
    fireEvent.keyDown(more, { key: "Enter" });
    fireEvent.keyUp(more, { key: "Enter" });
  });
  await settle(3);
  await click(within(screen().getByRole("menu")).getByRole("menuitem", { name: "Threads" }));
  await act(() => new Promise((r) => setTimeout(r, 20)));
  await settle(4);

  const side = screen().getByRole("complementary", { name: "Threads em #eng" });
  expect(within(side).getByText("Deploy da versão 2.4")).toBeTruthy();
  expect(within(side).getByRole("link", { name: "Ver todas em Threads" })).toBeTruthy();
});

test("settle actions archive finished threads, stop stuck runs, support multi-select, and settle from inside an open thread", async () => {
  const state = seedState();
  withRightHand(state);
  const channelId = seedDm(state, { type: "agent", id: LODI_ID });
  const api = createFakeApi(state);

  let activeList: ThreadInfo[] = [
    makeThread(channelId, {
      id: "th-done-1",
      rootText: "Relatório já entregue",
      replyCount: 2,
    }),
    makeThread(channelId, {
      id: "th-done-2",
      rootText: "Ajuste de copy finalizado",
      replyCount: 1,
    }),
    makeThread(channelId, {
      id: "th-stuck",
      rootText: "Exportação travada em segundo plano",
      replyCount: 1,
      working: true,
      worker: LODI_ID,
    }),
    makeThread(channelId, {
      id: "th-pick",
      rootText: "Dúvida antiga para revisar",
      replyCount: 3,
    }),
  ];
  let archivedList: ThreadInfo[] = [];
  const canceledRuns: string[] = [];
  const actions: { id: string; action: string }[] = [];

  api.threads.inChannel = async (_orgId, _channelId, filter) => ({
    threads: filter?.tab === "archived" ? archivedList : activeList,
    nextCursor: null,
  });
  api.threads.get = async (_orgId, id) => {
    const found = [...activeList, ...archivedList].find((th) => th.id === id);
    if (!found) throw new Error("not found");
    return found;
  };
  api.threads.act = async (_orgId, id, action) => {
    actions.push({ id, action });
    const found = [...activeList, ...archivedList].find((th) => th.id === id);
    if (!found) throw new Error("not found");
    const updated: ThreadInfo = {
      ...found,
      state: action === "archive" ? "archived" : "open",
      working: action === "archive" ? false : found.working,
    };
    if (action === "archive") {
      activeList = activeList.filter((th) => th.id !== id);
      archivedList = [updated, ...archivedList.filter((th) => th.id !== id)];
    } else if (action === "unarchive") {
      archivedList = archivedList.filter((th) => th.id !== id);
      activeList = [updated, ...activeList.filter((th) => th.id !== id)];
    }
    return updated;
  };
  api.agents.activeRuns = async () => [
    {
      runId: "run-stuck-1",
      agentId: LODI_ID,
      channelId,
      threadId: "th-stuck",
      status: "running",
      startedAt: new Date().toISOString(),
    } as never,
  ];
  api.agents.cancelRun = async (_orgId, runId) => {
    canceledRuns.push(runId);
  };

  await renderApp(`/org/${ORG_ID}/dm/agent/${LODI_ID}`, { api });
  await settle(10);

  await click(screen().getByRole("button", { name: "Conversas paralelas" }));
  const side = () => screen().getByRole("complementary", { name: "Conversas paralelas" });

  // 1) One-click settle right on a quiet card.
  const firstCard = side().querySelector('article:has(button[data-thread-id="th-done-1"])') as HTMLElement;
  await click(within(firstCard).getByRole("button", { name: "Resolver" }));
  await settle(4);
  expect(actions).toContainEqual({ id: "th-done-1", action: "archive" });

  // 2) Open the Limpar menu -> "Parar e resolver em andamento (1)" cancels stuck run and archives it.
  const openSettleMenu = async () => {
    const btn = within(side()).getByRole("button", { name: "Limpar" });
    await act(async () => fireEvent.pointerDown(btn, { button: 0, ctrlKey: false }));
    await settle(3);
    return screen().getByRole("menu");
  };

  const menu1 = await openSettleMenu();
  await click(within(menu1).getByRole("menuitem", { name: /Parar e resolver em andamento \(1\)/ }));
  await settle(6);
  expect(canceledRuns).toEqual(["run-stuck-1"]);
  expect(actions).toContainEqual({ id: "th-stuck", action: "archive" });

  // 3) Selection mode: select one card, Esc cancels selection without closing the panel, then re-enter and confirm.
  const menu2 = await openSettleMenu();
  await click(within(menu2).getByRole("menuitem", { name: "Selecionar conversas" }));
  await settle(2);
  expect(within(side()).getByRole("button", { name: "Resolver (0)" })).toBeTruthy();

  await act(async () => fireEvent.keyDown(document.activeElement as Element, { key: "Escape" }));
  await settle(2);
  expect(side()).toBeTruthy();
  expect(within(side()).queryByRole("button", { name: "Resolver (0)" })).toBeNull();

  const menu3 = await openSettleMenu();
  await click(within(menu3).getByRole("menuitem", { name: "Selecionar conversas" }));
  await click(within(side()).getByRole("button", { name: /Dúvida antiga para revisar/ }));
  await click(within(side()).getByRole("button", { name: "Resolver (1)" }));
  await settle(4);
  expect(actions).toContainEqual({ id: "th-pick", action: "archive" });

  // 4) Open the last remaining thread and settle it directly from ThreadHeader -> returns to the list.
  await click(side().querySelector('button[data-thread-id="th-done-2"]') as HTMLElement);
  await settle(6);
  const threadAside = screen().getByRole("complementary", { name: "Thread" });
  await click(within(threadAside).getByRole("button", { name: "Resolver Ajuste de copy finalizado" }));
  await settle(6);
  expect(actions).toContainEqual({ id: "th-done-2", action: "archive" });
  expect(screen().getByRole("complementary", { name: "Conversas paralelas" })).toBeTruthy();
});
