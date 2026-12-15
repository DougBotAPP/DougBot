import { afterEach, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { act, cleanup, fireEvent, within } from "@testing-library/react";
import {
  ADA_ID,
  createFakeApi,
  LODI_ID,
  meWithRole,
  ORG_ID,
  seedState,
  withChatPrefs,
  withRightHand,
} from "./fake-api";
import { renderApp, screen, settle } from "./render";

afterEach(() => {
  cleanup();
  sessionStorage.clear();
});
const setup = () =>
  withRightHand(withChatPrefs(seedState({ authConfig: { cloud: false } }), {}), { approvalsLevelOwn: false });
const open = async (state = setup(), api = createFakeApi(state)) => {
  const result = await renderApp(`/org/${ORG_ID}/settings`, { api });
  await settle(9);
  return { ...result, state };
};
const list = () => within(screen().getByRole("navigation", { name: "Seções das configurações" }));
const click = async (el: Element) => {
  await act(async () => void fireEvent.click(el));
  await settle(7);
};
const search = async (value: string) => {
  await act(async () => void fireEvent.change(screen().getByLabelText("Buscar configuração"), { target: { value } }));
  await settle(3);
};

test("the self-hosted entry has five groups, including devices and skills without Dev mode", async () => {
  const { router } = await open();
  expect(
    list()
      .getAllByRole("button")
      .map((b) => b.querySelector(".vd-menu__title")?.textContent),
  ).toEqual(["Minha conta", "Empresa", "IA e computadores", "Apps e habilidades", "Pessoas e permissões"]);
  await click(list().getByRole("button", { name: /^Apps e habilidades/ }));
  expect(
    list()
      .getByRole("link", { name: /Habilidades/ })
      .getAttribute("href"),
  ).toEndWith("/settings/skills");
  await click(screen().getByRole("button", { name: "VPS" }));
  await click(list().getByRole("link", { name: /Computadores/ }));
  expect(router.state.location.pathname).toEndWith("/settings/devices");
  await click(screen().getByRole("button", { name: "Todos os ajustes" }));
  expect(screen().getByLabelText("Buscar configuração")).toBeTruthy();
});

test("approval search opens the very same editors for the team and the agent and a separate personal delegation", async () => {
  const { state, router } = await open();
  await click(screen().getByRole("button", { name: "Aprovar" }));
  const cover = list().getByRole("link", { name: /Quem aprova por mim/ });
  expect(cover.getAttribute("href")).toEndWith("/settings/approvals");
  expect(cover.textContent).not.toContain("arriscado");
  await click(list().getByRole("button", { name: /Quando os agentes/ }));
  const team = screen().getByRole("dialog");
  expect(team.textContent).toContain("Quando os agentes perguntam");
  await click(within(team).getByRole("radio", { name: /Sempre perguntar/ }));
  expect(state.calls.filter((c) => c.method === "orgs.setApprovalsLevel").map((c) => c.args)).toEqual([
    [ORG_ID, { level: "always", everyAgent: undefined }],
  ]);
  await click(list().getByRole("button", { name: /Quando Doug/ }));
  const agent = screen().getByRole("dialog");
  expect(agent.textContent).toContain("Quando Doug pergunta");
  await click(within(agent).getByRole("radio", { name: /Só o arriscado/ }));
  expect(state.calls.filter((c) => c.method === "agents.update").map((c) => c.args)).toEqual([
    [ORG_ID, LODI_ID, { approvalsLevel: "risky" }],
  ]);
  await click(list().getByRole("link", { name: /Quem aprova por mim/ }));
  expect(router.state.location.pathname).toEndWith("/settings/approvals");
});

test("search respects membership and tool visibility and understands common words without accents", async () => {
  const state = setup();
  meWithRole(state, ["read"]);
  const org = state.me?.organizations[0];
  if (org) org.hiddenTools = ["whatsapp", "team"];
  await open(state);
  await search("aprovacao");
  expect(list().getByRole("link", { name: /Quem aprova por mim/ })).toBeTruthy();
  expect(list().queryByText(/Quando os agentes/)).toBeNull();
  await search("empresa");
  expect(list().queryByText("Dados da empresa")).toBeNull();
  await search("WhatsApp");
  expect(list().getByRole("status")).toBeTruthy();
  await search("gmail");
  expect(list().getByRole("link").getAttribute("href")).toEndWith("/settings/connectors");
  await search("gasto");
  expect(list().getByRole("link").getAttribute("href")).toEndWith("/settings/usage");
});

test("personal and team workspaces find notifications, personal delegation and voice under the same words", async () => {
  const state = setup();
  const org = state.me?.organizations[0];
  if (org) org.mode = "personal";
  await open(state);
  for (const [q, dest] of [
    ["aviso", "notifications"],
    ["ferias", "approvals"],
    ["voz", "voice"],
  ] as const) {
    await search(q);
    expect(list().getByRole("link").getAttribute("href")).toEndWith(`/settings/${dest}`);
  }
});

test("a number inherited from an agent never offers a button that writes the agent's model", async () => {
  const state = setup();
  const api = createFakeApi(state);
  const a = {
    id: "number1",
    agentId: ADA_ID,
    phone: "5511900000184",
    label: "Atendimento",
    manage: true,
    ownAi: false,
  };
  const writes: unknown[][] = [];
  (api as { whatsapp?: unknown }).whatsapp = {
    setBrain: async (...args: unknown[]) => {
      writes.push(args);
      a.ownAi = true;
    },
    overview: async () => ({
      on: true,
      manage: true,
      accounts: [a, { ...a, id: "number2", phone: "5511900009999", manage: false }],
    }),
    brain: async () => ({
      ...(await api.agents.brain(ORG_ID, ADA_ID)),
      own: a.ownAi,
      canEdit: true,
      apiModel: "auto",
      line: null,
    }),
  };
  await open(state, api);
  await search("zap");
  expect(list().getAllByRole("button")).toHaveLength(1);
  await click(list().getByRole("button", { name: /0184/ }));
  const dialog = screen().getByRole("dialog");
  expect(dialog.textContent).toContain("outras conversas");
  expect(dialog.querySelector(".mp-trigger")).toBeNull();
  expect(dialog.querySelector(".mp-label")).toBeTruthy();
  expect(within(dialog).getByRole("combobox").textContent).toContain("A IA do próprio agente");
  await click(within(dialog).getByRole("combobox"));
  await click(screen().getByRole("option", { name: "Uma IA só deste número" }));
  expect(writes).toEqual([[ORG_ID, a.id, {}]]);
  await click(within(dialog).getByRole("button", { name: /0184/ }));
  const panel = document.querySelector(".mp") as HTMLElement;
  expect(panel.querySelector(".mp__scope")?.textContent).toContain("0184");
  await click(within(panel).getByRole("button", { name: "Claude" }));
  await click(within(panel).getByRole("option", { name: /Opus/ }));
  expect(writes[1]).toMatchObject([ORG_ID, a.id, { brain: { brain: "claude_code", model: "opus" } }]);
  expect(state.calls.some((c) => c.method === "agents.update" || c.method === "agents.setBrain")).toBe(false);
});
