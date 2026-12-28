import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { ApiError, keys, type Message, type OlderPages, type WorkView } from "@dougbot/client";
import { act, cleanup, fireEvent, within } from "@testing-library/react";
import { pinFileClock } from "./clock";
import { ADA_ID, createFakeApi, ENG_ID, ORG_ID, seedState } from "./fake-api";
import { fakeSockets } from "./fake-socket";
import { renderApp, settle } from "./render";

pinFileClock();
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
  startedAt: new Date(Date.now() - 4 * 60_000).toISOString(),
  finishedAt: null,
  nextUpdateAt: null,
  estimateAt: null,
  lastUpdate: { text: "Revisei a lista.", at: new Date().toISOString(), seq: 1 },
  question: { text: QUESTION, messageId: "ask" },
  plan: [],
  issue: { id: "i131", number: 131 },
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

/** A channel with the work's anchor, optionally with a legacy reply in its thread. */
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
  return document.querySelector(".work-chat-line") as HTMLElement;
}

describe("long work in the chat (ADR doug-0101)", () => {
  test("waiting on you: quiet line omits 'Em segundo plano', #131 opens IssueDialog in place, legacy replies stay reachable", async () => {
    const line = await open(work());
    expect(line).toBeTruthy();
    expect(document.querySelector(".reply-card")).toBeNull();
    expect(line.textContent).toContain("Aguardando você");
    expect(line.textContent).not.toContain("Em segundo plano");
    expect(line.textContent).not.toContain("próximo update");
    expect(line.textContent).not.toContain(QUESTION);
    expect(document.querySelector(".thread-line")).toBeNull();

    // Clicking the discreet #131 link opens the IssueDialog over the chat without opening the thread panel or changing URL.
    const taskBtn = within(line).getByRole("button", { name: "Abrir tarefa #131" });
    await act(async () => fireEvent.click(taskBtn));
    await settle(6);
    expect(document.querySelector(".thread-panel")).toBeNull();
    expect(document.querySelector('[role="dialog"]')).toBeTruthy();
    expect(rendered.router.state.location.pathname).toBe(`/org/${ORG_ID}/c/${ENG_ID}`);

    // Close dialog, then verify legacy thread replies still remain accessible via `1 resposta`.
    const close = document.querySelector('[role="dialog"] button[aria-label]') as HTMLElement | null;
    if (close) await act(async () => fireEvent.click(close));
    await settle(2);
    const repliesBtn = within(line).getByRole("button", { name: "1 resposta" });
    await act(async () => fireEvent.click(repliesBtn));
    await settle(6);
    const panel = document.querySelector(".thread-panel") as HTMLElement;
    expect(panel.textContent).toContain(QUESTION);
  });

  test("on the task's page, Ver no chat opens the origin conversation rather than anchor thread", async () => {
    const api = createFakeApi(seedState());
    const get = api.issues.get;
    api.issues.get = async (...args) => ({ ...(await get(...args)), backgroundWork: work() });
    rendered = await renderApp(`/org/${ORG_ID}/issues/131`, { api });
    await settle(8);
    const line = document.querySelector(".ac-workline") as HTMLElement;
    expect(line.querySelector(".ac-workline__question")?.textContent).toBe(QUESTION);
    await act(async () => fireEvent.click(within(line).getByRole("button", { name: "Ver no chat" })));
    await settle(2);
    expect(rendered.router.state.location.pathname).toBe(`/org/${ORG_ID}/c/${ENG_ID}`);
    expect(rendered.router.state.location.search).toMatchObject({ m: "ask" });
  });

  test("working without legacy replies: quiet line, discreet #131, Parar, and ActiveWorkStrip above composer", async () => {
    const busy = await open(work({ state: "working", question: null }), false);
    expect(document.querySelector(".thread-line")).toBeNull();
    expect(within(busy).queryByRole("button", { name: "Abrir thread" })).toBeNull();
    expect(busy.querySelector(".work-chat-line__text")?.textContent).toBe("Revisei a lista.");
    expect(within(busy).getByRole("button", { name: "Parar a Ada" })).toBeTruthy();
    expect(within(busy).getByRole("button", { name: "Abrir tarefa #131" }).textContent).toBe("#131");

    const strip = document.querySelector(".active-work-strip") as HTMLElement;
    expect(strip).toBeTruthy();
    expect(strip.textContent).toContain("Ada");
    expect(strip.textContent).toContain("Revisei a lista.");
    expect(within(strip).getByRole("button", { name: "Abrir tarefa #131" })).toBeTruthy();
    expect(within(strip).getByRole("button", { name: "Parar a Ada" })).toBeTruthy();
  });

  test("when an approval card already lives in the origin chat, WorkApproval never duplicates it under the anchor", async () => {
    const state = seedState();
    state.messages = state.messages.filter((m) => m.channelId !== ENG_ID);
    const view = work({ state: "waiting_approval", question: null });
    state.messages.push(message("anchor", null, "Vou cuidar disso.", { longWork: view }));
    state.messages.push(message("ap-chat", null, "Preciso do seu ok.", { meta: { approvalId: "ap-w" } }));
    const base = state.approvals[0] as (typeof state.approvals)[number];
    state.approvals = [
      {
        ...base,
        id: "ap-w",
        runId: "r1",
        agentId: ADA_ID,
        channelId: ENG_ID,
        threadId: null,
        messageId: "ap-chat",
        status: "pending",
        canDecide: true,
        createdAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      },
    ];
    rendered = await renderApp(`/org/${ORG_ID}/c/${ENG_ID}`, { api: createFakeApi(state) });
    await settle(8);
    const messages = document.querySelector(".channel__messages") as HTMLElement;
    expect(within(messages).getAllByRole("button", { name: /^Aprovar/ })).toHaveLength(1);
    const line = document.querySelector(".work-chat-line") as HTMLElement;
    expect(line.textContent).toContain("Aguardando você");
  });

  test("legacy fallback: an approval card still inside the anchor thread renders once under the line and decides", async () => {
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
    const api = createFakeApi(state);
    await (
      api.threads as never as { openByReply: (org: string, root: string, at: string) => Promise<void> }
    ).openByReply(ORG_ID, "anchor", new Date().toISOString());
    rendered = await renderApp(`/org/${ORG_ID}/c/${ENG_ID}`, { api });
    await settle(8);
    const messages = document.querySelector(".channel__messages") as HTMLElement;
    const approve = within(messages).getAllByRole("button", { name: /^Aprovar/ });
    expect(approve).toHaveLength(1);
    await act(async () => fireEvent.click(approve[0] as HTMLElement));
    await settle(6);
    expect(state.approvals[0]?.status).toBe("approved");
    expect(within(document.body).queryByRole("button", { name: /^Aprovar/ })).toBeNull();
    const line = document.querySelector(".work-chat-line") as HTMLElement;
    await act(async () => fireEvent.click(within(line).getByRole("button", { name: "1 resposta" })));
    await settle(6);
    const panel = document.querySelector(".thread-panel") as HTMLElement;
    expect(panel.textContent).toContain("Aprovado por você");
    expect(within(panel).queryByRole("button", { name: /^Aprovar/ })).toBeNull();
  });
});

describe("quiet work line with plan & completion (ADR doug-0101)", () => {
  const plan: WorkView["plan"] = [
    { id: "p1", text: "Li a concepção do projeto", state: "done" },
    { id: "p2", text: "Buscando filmes de referência", state: "doing" },
    { id: "p3", text: "Montar a lista com trechos", state: "todo" },
    { id: "p4", text: "Salvar no Drive", state: "todo" },
  ];

  test("at work: step on the line, remaining time, expandable Passos, #131 and Parar", async () => {
    const line = await open(
      work({
        state: "working",
        question: null,
        plan,
        estimateAt: new Date(Date.now() + 8 * 60_000 + 20_000).toISOString(),
        nextUpdateAt: new Date(Date.now() + 10 * 60_000 + 20_000).toISOString(),
      }),
      false,
    );
    expect(document.querySelector(".thread-line")).toBeNull();
    expect(line.querySelector(".work-chat-line__text")?.textContent).toBe("Buscando filmes de referência");
    expect(line.querySelector(".work-chat-line__meta")?.textContent).toBe("faltam ~8 min");
    expect(line.textContent).not.toContain("próximo update");
    expect(within(line).getByRole("button", { name: "Abrir tarefa #131" })).toBeTruthy();
    expect(within(line).getByRole("button", { name: "Parar a Ada" })).toBeTruthy();
    const fold = within(line).getByRole("button", { name: "Passos · 1 de 4" });
    await act(async () => fireEvent.click(fold));
    expect(line.querySelectorAll(".reply-card__plan-step")).toHaveLength(4);
    expect(line.querySelector(".reply-card__plan-step--doing")?.textContent).toBe("Buscando filmes de referência");
  });

  test("done: Pronto em 7 min, #131, folded steps, Ver resultado and ActiveWorkStrip gone", async () => {
    const line = await open(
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
    expect(line.querySelector(".work-chat-line__text")?.textContent).toBe("Pronto em 7 min");
    expect(document.querySelector(".active-work-strip")).toBeNull();
    expect(within(line).queryByRole("button", { name: "Parar a Ada" })).toBeNull();
    expect(within(line).getByRole("button", { name: "Passos · 4" }).getAttribute("aria-expanded")).toBe("false");
    expect(within(line).getByRole("button", { name: "Abrir tarefa #131" })).toBeTruthy();
    expect(within(line).getByRole("button", { name: "Ver resultado" })).toBeTruthy();
  });

  test("paused after computer drop: shows paused/retrying line and ActiveWorkStrip, never Pronto/Concluído", async () => {
    const line = await open(
      work({
        status: "live",
        state: "waiting_computer",
        retrying: true,
        question: null,
      }),
      false,
    );
    expect(line.className).toContain("work-chat-line--waiting");
    expect(line.querySelector(".work-chat-line__text")?.textContent).toBe(
      "Pausado · retomo quando o computador voltar",
    );
    expect(line.textContent).not.toContain("Concluído");
    expect(line.textContent).not.toContain("Pronto");
    const strip = document.querySelector(".active-work-strip") as HTMLElement;
    expect(strip).toBeTruthy();
    expect(strip.textContent).toContain("Pausado · retomo quando o computador voltar");
  });
});

describe("completed background work clears from ActiveWorkStrip even when anchor is in older pages (calm mode)", () => {
  const calmAnchorWork = (over: Partial<WorkView> = {}) =>
    work({
      title: "",
      status: "live",
      state: "working",
      question: null,
      startedAt: new Date(Date.now() - 181 * 60_000).toISOString(),
      lastUpdate: {
        text: "Vídeo final montado e subindo. Falta só a checagem de entrada da revisão.",
        at: new Date(Date.now() - 2 * 60_000).toISOString(),
        seq: 4,
      },
      plan: [
        { id: "p1", text: "Baixar e ler brutos, LUT e mapa", state: "done" },
        { id: "p2", text: "Escolher tomadas pela copy e cortar na forma de onda", state: "doing" },
      ],
      ...over,
    });

  async function openCalmWithOlderAnchor(
    options: {
      activeRuns?: { runId: string; agentId: string; channelId: string; threadId: string | null; status: string }[];
      serverAnchor?: WorkView;
    } = {},
  ) {
    const state = seedState();
    if (state.me) {
      state.me.organizations = state.me.organizations.map((o) => ({
        ...o,
        showActivity: false,
        agentStyle: "simple",
      }));
    }
    state.messages = state.messages.filter((m) => m.channelId !== ENG_ID);
    const liveView = calmAnchorWork();
    const anchorTime = new Date(Date.now() - 181 * 60_000).toISOString();
    const olderAnchor = message("anchor", null, "Vou cuidar disso.", {
      longWork: liveView,
      createdAt: anchorTime,
    });
    const latestMsg = message("m-recent", null, "Aprendi a fazer isso.", {
      createdAt: new Date(Date.now() - 60_000).toISOString(),
    });
    state.messages.push(latestMsg);
    const api = createFakeApi(state);
    const baseMessages = api.chat.messages;
    api.chat.messages = async (orgId, channelId, opts) => {
      if (opts?.after && Date.parse(opts.after) <= Date.parse(anchorTime)) {
        return [{ ...olderAnchor, longWork: options.serverAnchor ?? liveView }];
      }
      return baseMessages(orgId, channelId, opts);
    };
    api.agents.activeRuns = async () =>
      (options.activeRuns ?? [
        { runId: "r1", agentId: ADA_ID, channelId: ENG_ID, threadId: null, status: "running" },
      ]) as Awaited<ReturnType<typeof api.agents.activeRuns>>;
    const sockets = fakeSockets();
    rendered = await renderApp(`/org/${ORG_ID}/c/${ENG_ID}`, {
      api,
      createSocket: sockets.factory,
    });
    await act(async () => {
      rendered.services.queryClient.setQueryData<OlderPages>(keys.olderPages(ORG_ID, ENG_ID), {
        pages: [olderAnchor],
        done: false,
      });
      sockets.last().open();
    });
    await settle(6);
    const pushEvent = (event: Record<string, unknown>) =>
      act(async () => {
        sockets.last().push({ type: "event", channelId: ENG_ID, event: { channelId: ENG_ID, ...event } });
      });
    const confirmSubscribed = () =>
      act(async () => {
        sockets.last().push({ type: "subscribed", channelId: ENG_ID });
      });
    return { api, liveView, pushEvent, confirmSubscribed, sockets };
  }

  test("agent.work(done) clears an active work whose anchor lives in olderPages", async () => {
    const { liveView, pushEvent } = await openCalmWithOlderAnchor();
    const strip = document.querySelector(".active-work-strip") as HTMLElement;
    expect(strip).toBeTruthy();
    expect(strip.textContent).toContain("Escolher tomadas pela copy e cortar na forma de onda");

    await pushEvent({
      type: "agent.work",
      threadId: null,
      agentId: ADA_ID,
      runId: "r1",
      work: {
        ...liveView,
        status: "done",
        state: null,
        finishedAt: new Date().toISOString(),
        resultMessageId: "m-end",
      },
    });
    await settle(4);
    expect(document.querySelector(".active-work-strip")).toBeNull();
  });

  test("message.created with meta.workEnd clears an active work in olderPages even if agent.work was missed", async () => {
    const { pushEvent } = await openCalmWithOlderAnchor();
    expect(document.querySelector(".active-work-strip")).toBeTruthy();

    await pushEvent({
      type: "message.created",
      messageId: "m-video",
      message: message("m-video", null, "Vídeo final entregue!", {
        agentRunId: "r1",
        meta: { workEnd: { id: "w1", status: "done" } },
      }),
    });
    await settle(4);
    expect(document.querySelector(".active-work-strip")).toBeNull();
  });

  test("reconciling against active-runs clears a stale olderPages work when both agent.work and workEnd were missed", async () => {
    const doneView = calmAnchorWork({ status: "done", state: null, finishedAt: new Date().toISOString() });
    const { confirmSubscribed } = await openCalmWithOlderAnchor({ activeRuns: [], serverAnchor: doneView });
    expect(document.querySelector(".active-work-strip")).toBeTruthy();
    await confirmSubscribed();
    await settle(6);
    expect(document.querySelector(".active-work-strip")).toBeNull();
  });

  test("clicking Stop on an already-finished work (409) silently refreshes and clears the strip without an error toast", async () => {
    const doneView = calmAnchorWork({ status: "done", state: null, finishedAt: new Date().toISOString() });
    const { api } = await openCalmWithOlderAnchor({ activeRuns: [], serverAnchor: doneView });
    api.agents.cancelRun = async () => {
      throw new ApiError(409, "run_finished", "Run already finished");
    };
    const strip = document.querySelector(".active-work-strip") as HTMLElement;
    expect(strip).toBeTruthy();
    const stopBtn = within(strip).getByRole("button", { name: /Parar trabalho/ });
    await act(async () => fireEvent.click(stopBtn));
    await settle(6);
    expect(document.querySelector(".active-work-strip")).toBeNull();
    expect(rendered.services.toasts.get().filter((x) => x.tone === "error")).toHaveLength(0);
  });
});
