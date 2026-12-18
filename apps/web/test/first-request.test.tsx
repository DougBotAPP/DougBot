import { afterEach, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { act, cleanup, fireEvent, within } from "@testing-library/react";
import { firstConversation } from "@/components/FirstRequest";
import { ADA_ID, createFakeApi, type FakeState, LODI_ID, ORG_ID, seedDm, seedState, withRightHand } from "./fake-api";
import { renderApp, screen, settle } from "./render";

afterEach(() => {
  cleanup();
  sessionStorage.clear();
  localStorage.clear();
});

const fresh = (ready = true) => {
  const state = withRightHand(seedState(), { setup: { role: null, done: [] } });
  state.aiStatus = { any: ready, agents: [{ agentId: LODI_ID, state: ready ? "ready" : "no_ai" }] };
  return state;
};
const open = async (state: FakeState, id = LODI_ID) => {
  const api = createFakeApi(state);
  await renderApp(`/org/${ORG_ID}/dm/agent/${id}`, { api });
  await settle(10);
  return api;
};
const click = async (button: HTMLElement) => {
  await act(async () => fireEvent.click(button));
  await settle(8);
};
const composer = () => screen().getByRole("combobox", { name: /Mensagem/ }) as HTMLTextAreaElement;
const example = () => screen().queryByRole("group", { name: "Exemplo de pedido" });

test("Doug's example survives the automatic question, adds to the person's text and leaves it unsent through Connect", async () => {
  const state = fresh(false);
  const channelId = seedDm(state, { type: "agent", id: LODI_ID });
  const welcome = state.messages.find((m) => m.channelId === channelId);
  if (welcome) welcome.meta = { bodyCode: "first_task_ask" };
  await open(state);
  expect(document.querySelector(".setup-cl")).toBeNull();
  expect(example()?.textContent).toContain("Ana revisa a proposta");
  expect(screen().queryByRole("button", { name: "Resumo semanal" })).toBeNull();
  await act(async () => fireEvent.change(composer(), { target: { value: "Minhas notas" } }));
  await click(screen().getByRole("button", { name: "Usar no rascunho" }));
  const draft = composer().value;
  expect(draft).toStartWith("Minhas notas\n\nSepare as tarefas");
  expect(document.activeElement).toBe(composer());
  await click(screen().getByRole("button", { name: "Conectar IA" }));
  const dialog = screen().getByRole("dialog");
  await click(within(dialog).getByRole("button", { name: "Fechar" }));
  expect(composer().value).toBe(draft);
  expect(state.calls.filter((c) => c.method === "chat.post")).toHaveLength(0);
});

test("a specialist with a renamed handle gets its own request until the first real post", async () => {
  const state = seedState();
  const agent = state.agents.find((a) => a.id === ADA_ID);
  if (agent) Object.assign(agent, { houseInstructions: true, handle: "rosa-2", name: "ROSA" });
  await open(state, ADA_ID);
  await click(screen().getByRole("button", { name: "Usar no rascunho" }));
  expect(composer().value).toContain("carrossel de três telas");
  expect(state.calls.some((c) => c.method === "chat.post")).toBe(false);
  await act(async () => fireEvent.keyDown(composer(), { key: "Enter" }));
  await settle(8);
  expect(state.calls.filter((c) => c.method === "chat.post")).toHaveLength(1);
  expect(example()).toBeNull();
});

test("the Monday summary needs confirmation, uses the person's time zone and reopens the existing routine", async () => {
  const state = fresh();
  const person = state.members.find((m) => m.userId === state.me?.user.id);
  if (person) person.timezone = "America/Sao_Paulo";
  const api = await open(state);
  await click(screen().getByRole("button", { name: "Resumo semanal" }));
  const dialog = screen().getByRole("dialog", { name: "Resumo de pendências" });
  const summaries = async () => (await api.routines.list(ORG_ID)).filter((r) => r.name === "Resumo de pendências");
  expect(await summaries()).toHaveLength(0);
  await click(within(dialog).getByRole("combobox"));
  await click(screen().getByRole("option", { name: "14:00" }));
  await click(within(dialog).getByRole("button", { name: "Agendar resumo" }));
  const routines = await summaries();
  expect(routines).toHaveLength(1);
  expect(routines[0]).toMatchObject({
    agentId: LODI_ID,
    target: { type: "dm" },
    trigger: {
      type: "schedule",
      rule: { freq: "weekly", byWeekday: ["MO"], times: ["14:00"], timezone: "America/Sao_Paulo" },
    },
    report: "always",
  });
  expect(screen().queryByRole("button", { name: "Resumo semanal" })).toBeNull();
  // Returning after a language change, the saved routine still carries its original words.
  cleanup();
  api.routines.list = async () =>
    routines.map((r) => ({ ...r, name: "Weekly summary", prompt: "Summarize my tasks." }));
  await renderApp(`/org/${ORG_ID}/dm/agent/${LODI_ID}`, { api });
  await settle(10);
  expect(screen().queryByRole("button", { name: "Resumo semanal" })).toBeNull();
  await click(screen().getByRole("link", { name: "Weekly summary" }));
  expect(screen().getByRole("dialog").textContent).toContain("Weekly summary");
});

test("no routine without permission and no example over a newcomer's welcome or an existing DM", async () => {
  const state = fresh();
  const doug = state.agents.find((a) => a.id === LODI_ID);
  if (doug) doug.canManageRoutines = false;
  await open(state);
  expect(example()).toBeTruthy();
  expect(screen().queryByRole("button", { name: "Resumo semanal" })).toBeNull();
  cleanup();
  const joined = fresh();
  const id = seedDm(joined, { type: "agent", id: LODI_ID });
  const welcome = joined.messages.find((m) => m.channelId === id);
  if (welcome) welcome.meta = { bodyCode: "welcome_member", bodyParams: { org: "Acme" } };
  await open(joined);
  expect(example()).toBeNull();
  cleanup();
  seedDm(state, { type: "agent", id: ADA_ID });
  await open(state, ADA_ID);
  expect(example()).toBeNull();
});

test("someone who can manage but cannot talk to an agent gets no example", async () => {
  const state = seedState();
  const agent = state.agents.find((a) => a.id === ADA_ID);
  if (agent) agent.audience = { mode: "owner", userIds: [] };
  await open(state, ADA_ID);
  expect(composer().disabled).toBe(true);
  expect(example()).toBeNull();
});

test("the team receipt keeps Doug’s example only for an automatic setup", () => {
  const state = fresh();
  const id = seedDm(state, { type: "agent", id: LODI_ID });
  const doug = state.agents.find((a) => a.id === LODI_ID);
  const message = state.messages.find((m) => m.channelId === id);
  if (!doug || !message) throw new Error("Missing Doug's DM");
  const actionCard = { kind: "team_proposal", state: "created", params: { agents: [] }, expiresAt: message.createdAt };
  const receipt = { ...message, meta: { actionCard } };
  const ask = { ...message, meta: { bodyCode: "first_task_ask" } };
  expect(firstConversation(doug, [ask, receipt])).toBe(true);
  expect(firstConversation(doug, [receipt, ask])).toBe(true);
  expect(firstConversation(doug, [{ ...receipt, agentRunId: "run-id" }])).toBe(false);
  expect(firstConversation(doug, [{ ...receipt, meta: { actionCard: { ...actionCard, state: "pending" } } }])).toBe(
    false,
  );
});
