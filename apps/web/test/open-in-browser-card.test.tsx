import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import type { Message } from "@dougbot/client";
import { act, cleanup, fireEvent, within } from "@testing-library/react";
import { ATLAS_ID, createFakeApi, ENG_ID, NOW, ORG_ID, seedState } from "./fake-api";
import { renderApp, screen, settle } from "./render";

afterEach(() => {
  cleanup();
  delete document.documentElement.dataset.dougbotExtension;
});

type State = ReturnType<typeof seedState>;

/** Atlas's card in #eng (`meta.actionCard`), as `person_browser_open` posts it. */
const card = (forUserId: string, request: Record<string, unknown> = {}): Message => ({
  id: "m-open",
  channelId: ENG_ID,
  threadId: null,
  author: { type: "agent", id: ATLAS_ID },
  body: "Open loja.example in your browser: server text",
  mentionedAgentIds: [],
  agentRunId: "r-open",
  meta: {
    bodyCode: "action_open_in_browser",
    actionCard: {
      kind: "open_in_browser",
      forUserId,
      params: {
        why: "O site bloqueia o meu navegador: abro no seu?",
        request: {
          id: "11111111-2222-4333-8444-555555555555",
          agentId: ATLAS_ID,
          runId: "r-open",
          url: "https://loja.example/pedidos",
          host: "loja.example",
          state: "waiting",
          until: new Date(Date.now() + 3_600_000).toISOString(),
          ...request,
        },
      },
    },
  },
  createdAt: NOW.toISOString(),
});

const open = async (state: State) => {
  await renderApp(`/org/${ORG_ID}/c/${ENG_ID}`, { api: createFakeApi(state) });
  await settle(5);
};
const click = async (el: HTMLElement, rounds = 6) => {
  await act(async () => fireEvent.click(el));
  await settle(rounds);
};
const cardRow = () =>
  screen()
    .getAllByRole("article")
    .find((a) => a.querySelector(".rq-open, .rq-done")?.textContent?.includes("loja.example")) as HTMLElement;

describe("an agent's open-in-my-browser card (docs/adr/doug-0079-person-browser.md, addendum 2026-12-18)", () => {
  test("with the extension, the button carries the request for its script and says it is opening", async () => {
    document.documentElement.dataset.dougbotExtension = "1";
    const state = seedState();
    state.messages.push(card("u-walter"));
    await open(state);
    const row = cardRow();
    expect(row.textContent).toContain("Abrir loja.example no seu navegador");
    expect(row.textContent).toContain("O site bloqueia o meu navegador: abro no seu?");
    expect(row.textContent).not.toContain("server text");
    const button = within(row).getByRole("button", { name: "Abrir no meu navegador" });
    expect(button.dataset.dougbotOpen).toBe("11111111-2222-4333-8444-555555555555");
    expect(button.dataset.dougbotUrl).toBe("https://loja.example/pedidos");
    expect(button.dataset.dougbotOrg).toBe(ORG_ID);
    expect(button.dataset.dougbotAgent).toBe(ATLAS_ID);
    await click(button);
    expect(within(cardRow()).getByRole("button", { name: "Abrindo no Chrome…" })).toBeTruthy();
  });

  test("the extension arriving after the first draw turns the button", async () => {
    const state = seedState();
    state.messages.push(card("u-walter"));
    await open(state);
    expect(within(cardRow()).getByRole("button", { name: "Instalar a extensão" })).toBeTruthy();
    expect(cardRow().textContent).toContain("Com a extensão do DougBot no Chrome");
    await act(async () => {
      document.documentElement.dataset.dougbotExtension = "1";
      window.dispatchEvent(new Event("dougbot-extension"));
    });
    await settle(2);
    expect(within(cardRow()).getByRole("button", { name: "Abrir no meu navegador" })).toBeTruthy();
  });

  test("Agora não answers no; someone else's card reads whose tap it waits on, with no buttons", async () => {
    const state = seedState();
    state.messages.push(card("u-walter"));
    await open(state);
    await click(within(cardRow()).getByRole("button", { name: "Agora não" }));
    expect(state.calls.some((c) => c.method === "browserOpens.decline")).toBe(true);
    expect(cardRow().textContent).toContain("Você preferiu não abrir loja.example agora.");
    cleanup();

    const other = seedState();
    other.messages.push(card("u-joao"));
    await open(other);
    const row = cardRow();
    expect(row.textContent).toContain("Esperando João abrir loja.example no navegador");
    expect(within(row).queryByRole("button", { name: "Agora não" })).toBeNull();
  });

  test("opened: one line that says so", async () => {
    const state = seedState();
    state.messages.push(card("u-walter", { state: "opened" }));
    await open(state);
    expect(cardRow().textContent).toContain("Aberto no seu navegador: loja.example");
  });
});
