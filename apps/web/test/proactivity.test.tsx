import { afterEach, expect, test } from "bun:test";
import {
  DEFAULT_PROACTIVITY,
  type Initiative,
  type InitiativeAction,
  type ProactivityPatch,
  type ProactivityView,
} from "@dougbot/client/lib/proactivity";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { act, cleanup, fireEvent, within } from "@testing-library/react";
import { createFakeApi, LODI_ID, ORG_ID, seedDm, seedState, withRightHand } from "./fake-api";
import { pick } from "./new-agent-flow";
import { renderApp, screen, settle, showIn } from "./render";

afterEach(() => cleanup());

async function visit(dm = false) {
  const state = seedState();
  withRightHand(state);
  const channelId = seedDm(state, { type: "agent", id: LODI_ID });
  const original = state.messages.at(-1);
  if (!original) throw new Error("Missing DM");
  original.meta = { proactiveId: "closed" };
  const item: Initiative = {
    id: "initiative",
    agentId: LODI_ID,
    agentName: "DOUG",
    channelId,
    messageId: "latest",
    text: `Conferir a entrega da proposta ${"x".repeat(150)}`,
    topic: "deadlines",
    status: "open",
    until: null,
    createdAt: original.createdAt,
  };
  state.messages.push({
    ...original,
    id: "latest",
    body: item.text,
    meta: { proactiveId: item.id },
    createdAt: new Date().toISOString(),
  });
  const api = createFakeApi(state);
  const patches: ProactivityPatch[] = [];
  const actions: InitiativeAction[] = [];
  let view: ProactivityView = {
    prefs: {
      ...DEFAULT_PROACTIVITY,
      topics: { ...DEFAULT_PROACTIVITY.topics, replies: "off" },
      sources: ["tasks", "drive"],
      dailyLimit: 8,
    },
    items: [item],
    stats: { sent: 28, accepted: 12, ignored: 1, snoozed: 2, dismissed: 8, costUsd: 0.72 },
  };
  api.proactivity = {
    get: async () => view,
    update: async (_org, patch) => {
      patches.push(patch);
      view = { ...view, prefs: { ...view.prefs, ...patch } };
      return view;
    },
    act: async (_org, action) => {
      actions.push(action);
      const status =
        action.action === "pause"
          ? "paused"
          : action.action === "resume"
            ? "open"
            : action.action === "snooze"
              ? "snoozed"
              : null;
      view = { ...view, items: status ? [{ ...item, status, until: action.until ?? null }] : [] };
      return view;
    },
  };
  const result = await renderApp(`/org/${ORG_ID}/${dm ? `dm/agent/${LODI_ID}` : "settings/proactivity"}`, { api });
  await settle(8);
  return { actions, patches, item, state, ...result };
}

async function click(el: HTMLElement) {
  await act(async () => fireEvent.click(el));
  await settle(4);
}
async function menu(el: HTMLElement, name: string) {
  await act(async () => {
    el.focus();
    fireEvent.keyDown(el, { key: "Enter" });
  });
  await click(screen().getByRole("menuitem", { name }));
}
test("a personal tab preserves unrelated choices and learning reset requires confirmation", async () => {
  const { patches, state } = await visit();
  expect(screen().getByRole("tab", { name: "Proatividade", selected: true })).toBeTruthy();
  expect(screen().getByText("Custo por sugestão aceita")).toBeTruthy();
  expect(patches).toEqual([]);
  const table = within(screen().getByRole("region", { name: "Assuntos" }));
  expect(table.getByRole("combobox", { name: "Mensagens sem resposta" }).textContent).toContain("Desligado");
  await pick(table.getByRole("combobox", { name: "Prazos e entregas" }), "Resumo diário");
  expect(patches).toEqual([{ topics: { ...DEFAULT_PROACTIVITY.topics, replies: "off", deadlines: "digest" } }]);
  await click(screen().getByRole("switch", { name: "Tarefas" }));
  expect(patches[1]).toEqual({ sources: ["drive"] });
  await click(screen().getByRole("switch", { name: "Permitir que os agentes me chamem" }));
  expect(patches[2]).toEqual({ enabled: false });
  await pick(screen().getByRole("combobox", { name: "Quando passa" }), "Todo dia às 8h");
  expect(state.rondas?.[LODI_ID]?.schedule).toBe("daily");
  await click(screen().getByRole("button", { name: "Reiniciar aprendizado" }));
  expect(patches).toHaveLength(3);
  await click(within(screen().getByRole("dialog")).getByRole("button", { name: "Reiniciar aprendizado" }));
  expect(patches[3]).toEqual({ resetLearning: true });
});
test("follow-ups link to the exact DM and can be paused, resumed or marked helpful", async () => {
  const { item, actions } = await visit();
  const list = within(screen().getByRole("region", { name: "Acompanhamentos" }));
  await click(list.getByText(item.text));
  expect(list.getByRole("link", { name: "Ver conversa" }).getAttribute("href")).toBe(
    `/org/${ORG_ID}/dm/agent/${LODI_ID}?m=latest`,
  );
  const more = () => list.getByRole("button", { name: "Mais opções" });
  await menu(more(), "Pausar");
  expect(list.getByText("Em pausa")).toBeTruthy();
  await menu(more(), "Retomar");
  await menu(more(), "Marcar como útil");
  expect(actions.map((a) => a.action)).toEqual(["pause", "resume", "accept"]);
  expect(list.getByText("Nada para acompanhar por enquanto.")).toBeTruthy();
});
test("only the current DM message offers actions, validates a custom date and drops the row once resolved", async () => {
  const { item, actions } = await visit(true);
  expect(screen().getAllByRole("button", { name: "Resolvido" })).toHaveLength(1);
  await menu(screen().getByRole("button", { name: "Adiar" }), "Escolher data e hora");
  const dialog = within(screen().getByRole("dialog"));
  const field = dialog.getByLabelText("Escolher data e hora");
  const submit = dialog.getByRole("button", { name: "Adiar" }) as HTMLButtonElement;
  await act(async () => fireEvent.change(field, { target: { value: "2001-01-01T10:00" } }));
  expect(submit.disabled).toBe(true);
  const day = new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 10);
  const value = `${day}T13:45`;
  await act(async () => fireEvent.change(field, { target: { value } }));
  await click(submit);
  expect(actions[0]).toEqual({ id: item.id, action: "snooze", until: new Date(value).toISOString() });
  await click(screen().getByRole("button", { name: "Resolvido" }));
  expect(actions[1]).toEqual({ id: item.id, action: "resolve" });
  expect(screen().queryByRole("button", { name: "Adiar" })).toBeNull();
});
test("dismiss is distinct from resolving and leaves the original message in the DM", async () => {
  const { item, actions } = await visit(true);
  await click(screen().getByRole("button", { name: "Dispensar" }));
  expect(actions).toEqual([{ id: item.id, action: "dismiss" }]);
  expect(document.querySelector('[data-message-id="latest"]')?.textContent).toContain(item.text);
  expect(screen().queryByRole("button", { name: "Resolvido" })).toBeNull();
});

test("the selected tab and delivery choices follow the language", async () => {
  const { services } = await visit();
  for (const [locale, title, label, mode] of [
    ["en", "Proactivity", "Ideas and suggestions", "Daily digest"],
    ["es", "Proactividad", "Ideas y sugerencias", "Resumen diario"],
  ] as const) {
    await showIn(services, locale);
    expect(screen().getByRole("tab", { name: title, selected: true })).toBeTruthy();
    expect(screen().getByRole("combobox", { name: label }).textContent).toContain(mode);
  }
});
