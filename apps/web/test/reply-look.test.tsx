import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import type { Message, WorkView } from "@dougbot/client";
import { act, cleanup, fireEvent, within } from "@testing-library/react";
import { ADA_ID, createFakeApi, ENG_ID, ORG_ID, seedState } from "./fake-api";
import { renderApp, settle } from "./render";

afterEach(() => cleanup());

/**
 * The four ways a reply shows its work, side by side in one conversation (ADR doug-0046 addendum 2026-11-27): long work
 * at it and done in a card, a quick reply's one line, a reply that delivered files in the done card. Also what CI's
 * geometry check lays out at 1280 and 320, with worst-case words: a long step and long file names.
 */
const now = Date.now();
const ago = (ms: number) => new Date(now - ms).toISOString();
const plan = (doing: number): WorkView["plan"] =>
  [
    "Li a concepção do projeto",
    "Buscando filmes de referência com cenas de perseguição noturna em ruas molhadas",
    "Montar a lista com trechos",
    "Salvar no Drive",
  ].map((text, i) => ({ id: `p${i}`, text, state: i < doing ? "done" : i === doing ? "doing" : "todo" }));
const work = (over: Partial<WorkView>): WorkView => ({
  id: "w1",
  agentId: ADA_ID,
  channelId: ENG_ID,
  title: "Filmes de referência",
  status: "live",
  state: "working",
  how: "agent",
  anchorMessageId: "long",
  threadId: "long",
  homeThreadId: null,
  runId: "r1",
  requestedByUserId: "u-walter",
  startedAt: ago(60_000),
  finishedAt: null,
  nextUpdateAt: new Date(now + 10 * 60_000 + 20_000).toISOString(),
  estimateAt: new Date(now + 8 * 60_000 + 20_000).toISOString(),
  lastUpdate: null,
  question: null,
  plan: plan(1),
  issue: { id: "i97", number: 97 },
  resultMessageId: null,
  queuePosition: null,
  pausedUntil: null,
  canceledByUserId: null,
  errorCode: null,
  ...over,
});

const reply = (id: string, minutesAgo: number, over: Partial<Message>): Message =>
  ({
    id,
    channelId: ENG_ID,
    threadId: null,
    author: { type: "agent", id: ADA_ID },
    body: "Entendido. Vou trazer os filmes de referência da concepção.",
    mentionedAgentIds: [],
    agentRunId: null,
    createdAt: ago(minutesAgo * 60_000),
    ...over,
  }) as Message;

async function open() {
  const state = seedState();
  // The default: the steps folded (the switch that shows them under every reply off).
  const org = state.me?.organizations[0];
  if (org) org.showActivity = false;
  state.messages = state.messages.filter((m) => m.channelId !== ENG_ID);
  state.messages.push(
    reply("quick", 9, {
      body: "Pronto: o lembrete de amanhã está marcado para 9h.",
      agentRunId: "r-quick",
      meta: { work: { steps: 2, calls: [{ name: "run_code" }, { name: "create_issue" }], durationMs: 6000 } },
    }),
    reply("files", 8, {
      body: "Juntei os três arquivos da concepção.",
      agentRunId: "r-files",
      meta: {
        work: { steps: 4, calls: [{ name: "run_code", n: 3 }, { name: "create_artifact" }], durationMs: 420_000 },
        proof: [
          { kind: "file", label: "Filmes de referência com cenas noturnas.pdf", ref: "f1" },
          { kind: "file", label: "Trechos.xlsx", ref: "f2" },
          { kind: "task", label: "#97", ref: "97" },
        ],
      },
    }),
    reply("done", 7, {
      longWork: work({
        id: "w2",
        anchorMessageId: "done",
        threadId: "done",
        status: "done",
        state: null,
        plan: plan(4),
        startedAt: ago(14 * 60_000),
        finishedAt: ago(7 * 60_000),
        resultMessageId: "quick",
      }),
    }),
    reply("long", 1, { longWork: work({}) }),
  );
  await renderApp(`/org/${ORG_ID}/c/${ENG_ID}`, { api: createFakeApi(state) });
  await settle(8);
  const row = (id: string) => document.querySelector(`[data-message-id="${id}"]`) as HTMLElement;
  return { row };
}

describe("card or line under a reply", () => {
  test("long work at it: a card with what's left, the bar, the step, Passos, Tarefa and Parar", async () => {
    await open();
    const cards = document.querySelectorAll(".reply-card");
    expect(cards).toHaveLength(1);
    const working = document.querySelector(".work-chat-line--working") as HTMLElement;
    expect(working.querySelector(".work-chat-line__text")?.textContent).toBe(
      "Buscando filmes de referência com cenas de perseguição noturna em ruas molhadas",
    );
    expect(working.querySelector(".work-chat-line__meta")?.textContent).toBe("faltam ~8 min");
    expect(working.textContent).not.toContain("Em segundo plano");
    expect(within(working).getByRole("button", { name: "Passos · 1 de 4" })).toBeTruthy();
    expect(within(working).getByRole("button", { name: "Abrir tarefa #97" })).toBeTruthy();
    expect(within(working).getByRole("button", { name: "Parar" })).toBeTruthy();
    expect(within(working).queryByRole("button", { name: "Abrir thread" })).toBeNull();
    await act(async () => fireEvent.click(within(working).getByRole("button", { name: "Passos · 1 de 4" })));
    expect(working.querySelectorAll(".reply-card__plan-step")).toHaveLength(4);
    expect(document.querySelector(".active-work-strip")).toBeTruthy();
  });

  test("done: quiet Pronto line with #97 and Ver resultado; a reply that delivered files keeps its card", async () => {
    await open();
    const doneWork = document.querySelector(".work-chat-line--done") as HTMLElement;
    expect(doneWork.querySelector(".work-chat-line__text")?.textContent).toBe("Pronto em 7 min");
    expect(within(doneWork).getByRole("button", { name: "Abrir tarefa #97" })).toBeTruthy();
    expect(within(doneWork).getByRole("button", { name: "Ver resultado" })).toBeTruthy();
    const [files] = Array.from(document.querySelectorAll(".reply-card--done")) as HTMLElement[];
    expect(files?.querySelector(".reply-card__title")?.textContent).toBe("Pronto em 7 min");
    expect(files?.querySelectorAll(".proof-line__chip")).toHaveLength(3);
    expect(within(files as HTMLElement).getByRole("button", { name: "Passos · 4" })).toBeTruthy();
  });

  test("a quick reply: no card, one quiet line", async () => {
    await open();
    const lines = document.querySelectorAll(".reply-line");
    expect(lines).toHaveLength(1);
    expect(lines[0]?.textContent).toBe("Feito · 2 passos");
  });
});
