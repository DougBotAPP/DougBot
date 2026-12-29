import { afterEach, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { exhaust, product } from "@dougbot/ui/testing/property";
import { act, cleanup, fireEvent, within } from "@testing-library/react";
import { createFakeApi, LODI_ID, ORG_ID, seedDm, seedLegacyState, seedState, withRightHand } from "./fake-api";
import { renderApp, screen, settle } from "./render";

afterEach(() => {
  cleanup();
  localStorage.clear();
});
const click = async (el: HTMLElement) => {
  await act(async () => fireEvent.click(el));
  await settle(5);
};
const button = (name: string) => screen().getByRole("button", { name });
const open = async (state = seedState()) => {
  withRightHand(state);
  const channelId = seedDm(
    state,
    { type: "agent", id: LODI_ID },
    {
      body: "Plano de lançamento com prazos e responsáveis. ".repeat(10),
    },
  );
  const api = createFakeApi(state);
  const visit = async () => {
    await renderApp(`/org/${ORG_ID}/dm/agent/${LODI_ID}`, { api });
    await settle(10);
  };
  await visit();
  const id = `m-${channelId}`;
  const message = within(document.querySelector(`article[data-message-id="${id}"]`) as HTMLElement);
  return { state, id, message, visit };
};

test("a reply quotes Doug in the same conversation and keeps a draft", async () => {
  const { state, message, id } = await open();
  const box = document.querySelector(".ac-composer textarea") as HTMLTextAreaElement;
  await act(async () => fireEvent.change(box, { target: { value: "Vamos começar" } }));
  await click(message.getByRole("button", { name: "Responder" }));
  expect(document.querySelector(".composer-quote")?.textContent).toContain("Respondendo a Doug");
  expect(document.activeElement).toBe(box);
  expect(screen().queryByRole("complementary", { name: "Thread" })).toBeNull();
  await click(button("Enviar"));
  const sent = state.calls.find((c) => c.method === "chat.post")?.args[2] as { threadId?: string };
  expect(sent).toMatchObject({ body: "Vamos começar", replyTo: id });
  expect(sent.threadId ?? null).toBeNull();
  expect(document.querySelector(".composer-quote")).toBeNull();
});

for (const seed of [seedState, seedLegacyState]) {
  test(`an explicit side conversation can be reopened from the DM header after reload (${seed.name})`, async () => {
    const { message, visit, state, id } = await open(seed());
    const more = message.getByRole("button", { name: "Mais ações da mensagem" });
    await act(async () => {
      more.focus();
      fireEvent.keyDown(more, { key: "Enter" });
      fireEvent.keyUp(more, { key: "Enter" });
    });
    await settle(3);
    await click(screen().getByRole("menuitem", { name: "Responder em paralelo" }));
    const panel = () => within(screen().getByRole("complementary", { name: "Thread" }));
    const box = panel().getByRole("combobox");
    await act(async () => fireEvent.change(box, { target: { value: "Organize os prazos" } }));
    await click(panel().getByRole("button", { name: "Enviar" }));
    expect(state.calls.find((c) => c.method === "chat.post")?.args[2]).toMatchObject({
      threadId: id,
      openThread: true,
    });
    await click(panel().getByRole("button", { name: "Fechar a thread" }));
    cleanup();
    await visit();
    await click(button("Conversas paralelas"));
    await click(screen().getByRole("button", { name: /Plano de lançamento/ }));
    expect(panel().getByText("Organize os prazos")).toBeTruthy();
    expect(state.calls.filter((c) => c.method === "chat.post")).toHaveLength(1);
  });
}

test("Doug's quick guide can be skipped, replayed and finished without losing the chat", async () => {
  const { visit } = await open();
  const guide = () => screen().queryByRole("region", { name: "Guia rápido" });
  expect(guide()?.textContent).toContain("Comece com um pedido");
  await click(button("Pular guia"));
  cleanup();
  await visit();
  expect(guide()).toBeNull();
  await click(button("Guia rápido"));
  await click(button("Avançar"));
  expect(guide()?.textContent).toContain("Mostre suas referências");
  await click(within(guide() as HTMLElement).getByRole("button", { name: "Voltar" }));
  for (let i = 0; i < 3; i++) await click(button("Avançar"));
  expect(guide()?.textContent).toContain("Responder em paralelo");
  await click(button("Avançar"));
  expect(
    within(guide() as HTMLElement)
      .getByRole("link", { name: "Tarefas" })
      .getAttribute("href"),
  ).toBe(`/org/${ORG_ID}/issues`);
  expect(
    within(guide() as HTMLElement)
      .getByRole("link", { name: "Drive" })
      .getAttribute("href"),
  ).toBe(`/org/${ORG_ID}/drive`);
  await click(button("Concluir"));
  expect(guide()).toBeNull();
  expect(document.activeElement).toBe(button("Guia rápido"));
});

test("2e2df9b679: escaping another field leaves the composer's reply intact", async () => {
  const { message, state } = await open();
  await click(message.getByRole("button", { name: "Responder" }));
  const quote = () => document.querySelector(".composer-quote");
  const before = quote();
  expect(before).toBeTruthy();
  exhaust(product(["input", "textarea", "select"] as const, [1, 2, 4]), ([tag, n]) => {
    const field = document.body.appendChild(document.createElement(tag));
    try {
      field.focus();
      for (let i = 0; i < n; i++) fireEvent.keyDown(field, { key: "Escape" });
      expect(quote() === before).toBe(true);
      expect(state.calls.some((c) => c.method === "agents.cancelRun")).toBe(false);
    } finally {
      field.remove();
    }
  });
  const box = document.querySelector(".ac-composer textarea") as HTMLTextAreaElement;
  box.focus();
  await act(async () => fireEvent.keyDown(box, { key: "Escape" }));
  expect(quote()).toBeNull();
});
