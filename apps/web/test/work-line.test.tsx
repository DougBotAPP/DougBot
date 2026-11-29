import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import type { Message, WorkView } from "@dougbot/client";
import { act, cleanup, fireEvent, within } from "@testing-library/react";
import { ADA_ID, createFakeApi, ENG_ID, ORG_ID, seedState } from "./fake-api";
import { renderApp, settle } from "./render";

afterEach(() => cleanup());

const QUESTION = "Envio o lembrete agora ou espero a confirmação de amanhã?";
const work = (over: Partial<WorkView> = {}): WorkView => ({
  id: "w1",
  agentId: ADA_ID,
  channelId: ENG_ID,
  title: "Migrar os lembretes",
  status: "live",
  state: "waiting_input",
  how: "agent",
  anchorMessageId: "anchor",
  threadId: "anchor",
  homeThreadId: null,
  runId: "r1",
  requestedByUserId: "u-walter",
  startedAt: new Date().toISOString(),
  finishedAt: null,
  nextUpdateAt: null,
  estimateAt: null,
  lastUpdate: { text: "Revisei a lista.", at: new Date().toISOString(), seq: 1 },
  question: { text: QUESTION, messageId: "ask" },
  plan: [],
  issue: { id: "i5", number: 5 },
  resultMessageId: null,
  queuePosition: null,
  pausedUntil: null,
  canceledByUserId: null,
  errorCode: null,
  ...over,
});

const message = (id: string, threadId: string | null, body: string, over: Partial<Message> = {}): Message =>
  ({
    id,
    channelId: ENG_ID,
    threadId,
    author: { type: "agent", id: ADA_ID },
    body,
    mentionedAgentIds: [],
    agentRunId: null,
    createdAt: new Date().toISOString(),
    ...over,
  }) as Message;

let rendered: Awaited<ReturnType<typeof renderApp>>;

/** A channel with the work's anchor, optionally with a reply in its thread. */
async function open(view: WorkView, withReply = true) {
  const state = seedState();
  state.messages = state.messages.filter((m) => m.channelId !== ENG_ID);
  state.messages.push(message("anchor", null, "Vou cuidar disso.", { longWork: view }));
  if (withReply) state.messages.push(message("ask", "anchor", QUESTION));
  const api = createFakeApi(state);
  if (withReply) {
    await (
      api.threads as never as { openByReply: (org: string, root: string, at: string) => Promise<void> }
    ).openByReply(ORG_ID, "anchor", new Date().toISOString());
  }
  rendered = await renderApp(`/org/${ORG_ID}/c/${ENG_ID}`, { api });
  await settle(8);
  return document.querySelector(".reply-card") as HTMLElement;
}

describe("Aguardando sua resposta, in the chat", () => {
  test("the card says what it asks, drops the duplicate thread chip, and Tarefa # opens the side panel beside the chat", async () => {
    const line = await open(work());
    expect(line.querySelector(".reply-card__title")?.textContent).toContain("Aguardando sua resposta");
    // What it asks is the card's step line, never the last update beside it.
    expect(line.querySelector(".reply-card__sub")?.textContent).toBe(QUESTION);
    // No duplicate thread chip under a background-work message; replies stay reachable via Tarefa # on the card.
    expect(document.querySelector(".thread-line")).toBeNull();
    const taskBtn = within(line).getByRole("button", { name: "Tarefa #5 · 1 resposta" });
    await act(async () => fireEvent.click(taskBtn));
    await settle(6);
    const panel = document.querySelector(".thread-panel") as HTMLElement;
    expect(panel.textContent).toContain(QUESTION);
    // Still the conversation's page: the panel opens beside it, never the full task page.
    expect(rendered.router.state.location.pathname).toBe(`/org/${ORG_ID}/c/${ENG_ID}`);
  });

  test("on the task's page, Abrir thread lands on the question", async () => {
    const api = createFakeApi(seedState());
    const get = api.issues.get;
    api.issues.get = async (...args) => ({ ...(await get(...args)), backgroundWork: work() });
    rendered = await renderApp(`/org/${ORG_ID}/issues/131`, { api });
    await settle(8);
    const line = document.querySelector(".ac-workline") as HTMLElement;
    expect(line.querySelector(".ac-workline__question")?.textContent).toBe(QUESTION);
    await act(async () => fireEvent.click(within(line).getByRole("button", { name: "Abrir thread" })));
    await settle(2);
    expect(rendered.router.state.location.pathname).toBe(`/org/${ORG_ID}/threads/anchor`);
    expect(rendered.router.state.location.search).toMatchObject({ m: "ask" });
  });

  test("working with no replies: Tarefa #5 opens the side thread panel and no duplicate chip is rendered", async () => {
    const busy = await open(work({ state: "working", question: null }), false);
    expect(document.querySelector(".thread-line")).toBeNull();
    expect(within(busy).queryByRole("button", { name: "Abrir thread" })).toBeNull();
    expect(busy.querySelector(".reply-card__title")?.textContent).toBe("Em segundo plano");
    expect(busy.querySelector(".reply-card__sub")?.textContent).toBe("Revisei a lista.");
    // Parar, always in sight while it works.
    expect(within(busy).getByRole("button", { name: "Parar" })).toBeTruthy();
    await act(async () => fireEvent.click(within(busy).getByRole("button", { name: "Tarefa #5" })));
    await settle(6);
    const panel = document.querySelector(".thread-panel") as HTMLElement;
    expect(panel).toBeTruthy();
    expect(rendered.router.state.location.pathname).toBe(`/org/${ORG_ID}/c/${ENG_ID}`);
  });

  test("without a task yet, Abrir thread stays as the way into the side panel", async () => {
    const untitled = await open(work({ state: "working", question: null, issue: null }), false);
    expect(within(untitled).getByRole("button", { name: "Abrir thread" })).toBeTruthy();
  });
});

describe("the last update, once", () => {
  const UPDATE = "Montei um script para varrer todas as páginas.";
  test("in a legacy work's thread its update is the message under the anchor: the line doesn't repeat it", async () => {
    const state = seedState();
    state.messages = state.messages.filter((m) => m.channelId !== ENG_ID);
    const view = work({
      state: "working",
      question: null,
      lastUpdate: { text: UPDATE, at: new Date().toISOString(), seq: 1 },
    });
    state.messages.push(message("anchor", null, "Vou cuidar disso.", { longWork: view }));
    state.messages.push(message("u1", "anchor", UPDATE, { meta: { workUpdate: { id: "w1", seq: 1 } } }));
    rendered = await renderApp(`/org/${ORG_ID}/threads/anchor`, { api: createFakeApi(state) });
    await settle(8);
    const line = document.querySelector(".reply-card") as HTMLElement;
    expect(line.querySelector(".reply-card__title")?.textContent).toContain("Em segundo plano");
    expect(line.querySelector(".reply-card__sub")).toBeNull();
    const shown = Array.from(document.querySelectorAll(".ac-msg")).filter((m) => m.textContent?.includes(UPDATE));
    expect(shown).toHaveLength(1);
  });

  test("in a work's thread with no update replies, the card keeps showing the last update", async () => {
    const state = seedState();
    state.messages = state.messages.filter((m) => m.channelId !== ENG_ID);
    const view = work({
      state: "working",
      question: null,
      lastUpdate: { text: UPDATE, at: new Date().toISOString(), seq: 1 },
    });
    state.messages.push(message("anchor", null, "Vou cuidar disso.", { longWork: view }));
    rendered = await renderApp(`/org/${ORG_ID}/threads/anchor`, { api: createFakeApi(state) });
    await settle(8);
    const line = document.querySelector(".reply-card") as HTMLElement;
    expect(line.querySelector(".reply-card__sub")?.textContent).toBe(UPDATE);
  });
});

test("an anchor in a thread its updates no longer go to keeps the last update on its line", async () => {
  const UPDATE = "Montei um script para varrer todas as páginas.";
  const state = seedState();
  state.messages = state.messages.filter((m) => m.channelId !== ENG_ID);
  // Moved out of that thread (`move_here`): its updates land at the top of the channel now.
  const view = work({
    state: "working",
    question: null,
    threadId: null,
    lastUpdate: { text: UPDATE, at: new Date().toISOString(), seq: 1 },
  });
  state.messages.push(message("root", null, "QA do site"));
  state.messages.push(message("anchor", "root", "Vou cuidar disso.", { longWork: view }));
  rendered = await renderApp(`/org/${ORG_ID}/threads/root`, { api: createFakeApi(state) });
  await settle(8);
  const line = document.querySelector(".reply-card") as HTMLElement;
  expect(line.querySelector(".reply-card__sub")?.textContent).toBe(UPDATE);
});

test("waiting on your approval, its card shows under the line too: approved there, the thread's card is approved as well", async () => {
  const state = seedState();
  state.messages = state.messages.filter((m) => m.channelId !== ENG_ID);
  const view = work({ state: "waiting_approval", question: null });
  state.messages.push(message("anchor", null, "Vou cuidar disso.", { longWork: view }));
  state.messages.push(message("card", "anchor", "Preciso do seu ok.", { meta: { approvalId: "ap-w" } }));
  const base = state.approvals[0] as (typeof state.approvals)[number];
  state.approvals = [
    {
      ...base,
      id: "ap-w",
      runId: "r1",
      agentId: ADA_ID,
      channelId: ENG_ID,
      threadId: "anchor",
      messageId: "card",
      status: "pending",
      canDecide: true,
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    },
  ];
  rendered = await renderApp(`/org/${ORG_ID}/c/${ENG_ID}`, { api: createFakeApi(state) });
  await settle(8);
  // One card in the conversation, right under the line: no thread opened to decide.
  const approve = within(document.body).getAllByRole("button", { name: /^Aprovar/ });
  expect(approve).toHaveLength(1);
  await act(async () => fireEvent.click(approve[0] as HTMLElement));
  await settle(6);
  expect(state.approvals[0]?.status).toBe("approved");
  // The card stays where it was clicked, saying how it ended.
  expect(within(document.body).queryByRole("button", { name: /^Aprovar/ })).toBeNull();
  // The thread holds the same request: decided there too, nothing left to approve.
  const line = document.querySelector(".reply-card") as HTMLElement;
  await act(async () => fireEvent.click(within(line).getByRole("button", { name: "Tarefa #5" })));
  await settle(6);
  const panel = document.querySelector(".thread-panel") as HTMLElement;
  expect(panel.textContent).toContain("Aprovado por você");
  expect(within(panel).queryByRole("button", { name: /^Aprovar/ })).toBeNull();
});

describe("the card under the anchor (ADR doug-0046 addendum 2026-11-27)", () => {
  const plan: WorkView["plan"] = [
    { id: "p1", text: "Li a concepção do projeto", state: "done" },
    { id: "p2", text: "Buscando filmes de referência", state: "doing" },
    { id: "p3", text: "Montar a lista com trechos", state: "todo" },
    { id: "p4", text: "Salvar no Drive", state: "todo" },
  ];
  test("at work: what's left, the bar, the step it is on, Passos opening the plan, Tarefa (with replies) and Parar, no duplicate chip", async () => {
    const card = await open(
      work({
        state: "working",
        question: null,
        plan,
        estimateAt: new Date(Date.now() + 8 * 60_000).toISOString(),
        nextUpdateAt: new Date(Date.now() + 10 * 60_000 + 20_000).toISOString(),
      }),
    );
    expect(document.querySelector(".thread-line")).toBeNull();
    expect(card.querySelector(".reply-card__side")?.textContent).toBe("faltam ~8 min");
    expect(card.querySelector(".reply-card__bar")?.getAttribute("aria-valuenow")).toBe("25");
    expect(card.querySelector(".reply-card__sub")?.textContent).toBe(
      "Buscando filmes de referência · próximo update em ~10 min",
    );
    expect(within(card).getByRole("button", { name: "Tarefa #5 · 1 resposta" })).toBeTruthy();
    expect(within(card).getByRole("button", { name: "Parar" })).toBeTruthy();
    const fold = within(card).getByRole("button", { name: "Passos · 1 de 4" });
    await act(async () => fireEvent.click(fold));
    expect(card.querySelectorAll(".reply-card__plan-step")).toHaveLength(4);
    expect(card.querySelector(".reply-card__plan-step--doing")?.textContent).toBe("Buscando filmes de referência");
  });

  test("done: ready in its time, the task it closed, the steps folded and Ver resultado", async () => {
    const card = await open(
      work({
        status: "done",
        state: null,
        question: null,
        plan: plan.map((p) => ({ ...p, state: "done" as const })),
        startedAt: new Date(Date.now() - 7 * 60_000).toISOString(),
        finishedAt: new Date().toISOString(),
        resultMessageId: "ask",
      }),
      false,
    );
    expect(card.querySelector(".reply-card__title")?.textContent).toBe("Pronto em 7 min");
    expect(card.querySelector(".reply-card__side")?.textContent).toBe("Tarefa #5 fechada");
    expect(card.querySelector(".reply-card__bar")).toBeNull();
    expect(within(card).queryByRole("button", { name: "Parar" })).toBeNull();
    expect(within(card).getByRole("button", { name: "Passos · 4" }).getAttribute("aria-expanded")).toBe("false");
    expect(within(card).getByRole("button", { name: "Ver resultado" })).toBeTruthy();
  });
});
