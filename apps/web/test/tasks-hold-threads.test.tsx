import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { addDays } from "@dougbot/client/lib/calendar";
import { toYmd } from "@dougbot/client/lib/format";
import { act, cleanup, fireEvent, within } from "@testing-library/react";
import { ADA_ID, createFakeApi, ENG_ID, ORG_ID, seedState } from "./fake-api";
import { renderApp, screen, settle } from "./render";

/**
 * A task holds the thread it came from, and threads are no place of their own (ADR doug-0018): "Criar tarefa" on a
 * message, the same task when asked again, Threads out of the sidebar and its old address on Tarefas.
 */

afterEach(() => cleanup());

const openMenu = async (trigger: HTMLElement) => {
  trigger.focus();
  await act(async () => {
    fireEvent.keyDown(trigger, { key: "Enter" });
    fireEvent.keyUp(trigger, { key: "Enter" });
  });
  await act(() => new Promise((r) => setTimeout(r, 0)));
  return screen().getByRole("menu");
};

const toasts = () =>
  screen()
    .queryAllByRole("status")
    .map((s) => s.textContent ?? "");

const click = async (target: HTMLElement) => {
  await act(async () => fireEvent.click(target));
  await settle(5);
};

const make = async () => {
  const bar = screen().getByRole("toolbar", { name: "Ações da mensagem de João" });
  const menu = await openMenu(within(bar).getByRole("button", { name: "Mais ações da mensagem" }));
  await click(within(menu).getByRole("menuitem", { name: "Criar tarefa" }));
};

describe("tasks hold threads", () => {
  test("Criar tarefa on a message makes a task once; asked again, the same task comes back", async () => {
    const state = seedState();
    const api = createFakeApi(state);
    await renderApp(`/org/${ORG_ID}/c/${ENG_ID}`, { api });
    await settle(8);
    await make();
    expect(toasts().some((t) => /Tarefa #\d+ criada\. A conversa continua aqui e aparece na tarefa\./.test(t))).toBe(
      true,
    );
    const made = await api.issues.list(ORG_ID);
    const task = made.find((i) => i.source.type === "message");
    expect(task?.conversation?.channelId).toBe(ENG_ID);
    await make();
    expect(toasts().some((t) => t.includes(`Esta conversa já é a tarefa #${task?.number}.`))).toBe(true);
    expect((await api.issues.list(ORG_ID)).length).toBe(made.length);
  });

  test("assign and set a due date on the receipt, then undo both without leaving the message or detaching it", async () => {
    const api = createFakeApi(seedState());
    await renderApp(`/org/${ORG_ID}/c/${ENG_ID}`, { api });
    await settle(8);
    await make();
    const made = (await api.issues.list(ORG_ID)).find((task) => task.source.type === "message");
    if (!made) throw new Error("Missing task");
    await click(screen().getByRole("button", { name: "Atribuir" }));
    const dialog = within(screen().getByRole("dialog", { name: `Tarefa #${made.number}` }));
    const who = dialog.getByRole("combobox", { name: "Responsável" });
    await act(async () => fireEvent.keyDown(who, { key: "Enter" }));
    await settle(3);
    await click(screen().getByRole("option", { name: /Ada/ }));
    await click(dialog.getByRole("button", { name: "Amanhã" }));
    await click(dialog.getByRole("button", { name: "Salvar" }));
    expect(await api.issues.get(ORG_ID, made.number)).toMatchObject({
      assignees: [{ type: "agent", id: ADA_ID }],
      dueDate: toYmd(addDays(new Date(), 1)),
      conversation: made.conversation,
      source: made.source,
      status: "todo",
    });
    expect(screen().getByRole("toolbar", { name: "Ações da mensagem de João" })).toBeTruthy();
    await click(screen().getByRole("button", { name: "Desfazer" }));
    expect(await api.issues.get(ORG_ID, made.number)).toMatchObject({
      assignees: [],
      dueDate: null,
      conversation: made.conversation,
    });
    await make();
    expect(screen().queryByRole("button", { name: "Atribuir" })).toBeNull();
  });

  test("a deadline alone does not touch the assignment", async () => {
    const api = createFakeApi(seedState());
    await renderApp(`/org/${ORG_ID}/c/${ENG_ID}`, { api });
    await settle(8);
    await make();
    await click(screen().getByRole("button", { name: "Prazo" }));
    const dialog = within(screen().getByRole("dialog"));
    await click(dialog.getByRole("button", { name: "Hoje" }));
    await click(dialog.getByRole("button", { name: "Salvar" }));
    const made = (await api.issues.list(ORG_ID)).find((task) => task.source.type === "message");
    expect(made).toMatchObject({ assignees: [], dueDate: toYmd(new Date()) });
  });

  test("Threads is no sidebar tool, and its old address opens Tarefas", async () => {
    await renderApp(`/org/${ORG_ID}/threads`, { api: createFakeApi(seedState()) });
    await settle(8);
    const nav = screen().getByRole("navigation", { name: "Navegação do workspace" });
    expect(within(nav).queryByRole("link", { name: "Threads" })).toBeNull();
    expect(screen().getByRole("heading", { level: 1, name: "Tarefas" })).toBeTruthy();
  });
});
