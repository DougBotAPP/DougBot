import { afterEach, expect, test } from "bun:test";
import { type AiAccounts, type AiComputer, keys } from "@dougbot/client";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { act, cleanup, fireEvent, within } from "@testing-library/react";
import { chooseAi } from "./ai-picker";
import { ADA_ID, ATLAS_ID, createFakeApi, fakeMachinesOf, ORG_ID, seedState } from "./fake-api";
import { renderApp, screen, settle } from "./render";

afterEach(() => cleanup());

function accountRow(id: string, over: Partial<AiAccounts["accounts"][number]> = {}): AiAccounts["accounts"][number] {
  return {
    id,
    kind: "claude_code",
    label: `Conta ${id}`,
    email: `${id}@acme.com.br`,
    plan: "max",
    status: "active",
    ownerId: "u-walter",
    ownerName: "Walter",
    mine: true,
    usedBy: [],
    usage: {
      source: "probe",
      at: new Date().toISOString(),
      windows: [{ kind: "five_hour", usedPercent: 32, resetsAt: new Date(Date.now() + 3600_000).toISOString() }],
    },
    provider: null,
    keyHint: null,
    machineId: "machine_1",
    computer: "MacBook",
    useOrder: 1,
    standInEffort: null,
    standInModel: null,
    accountRole: "queue",
    policy: null,
    ...over,
  };
}

async function openCockpit(accounts: AiAccounts["accounts"], url = `/org/${ORG_ID}/ai`) {
  const state = seedState();
  const api = createFakeApi(state);
  fakeMachinesOf.get(api)?.setAiAccounts({
    accounts,
    computers: [
      {
        machineId: "machine_1",
        name: "MacBook",
        online: true,
        mine: true,
        canAdd: true,
        keys: true,
        brains: { claude_code: true, codex: true },
      },
    ],
  });
  await renderApp(url, { api });
  await settle(8);
  return state;
}

const mac: AiComputer = {
  machineId: "machine_1",
  name: "MacBook",
  online: true,
  mine: true,
  canAdd: true,
  keys: true,
  brains: { claude_code: true, codex: true },
};
const server = { ...mac, machineId: "server", name: "Servidor meuagente" };
const onMac = accountRow("personal", { label: "Claude Mac", shared: true });
const onServer = accountRow("work", {
  machineId: server.machineId,
  computer: server.name,
  label: "Claude Trabalho",
  shared: true,
});

async function click(element: Element) {
  await act(async () => fireEvent.click(element));
  await settle(5);
}

async function chooseComputer(container: HTMLElement, name: string) {
  const field = within(container).getByRole("combobox", { name: "Computador" });
  await act(async () => fireEvent.keyDown(field, { key: "Enter" }));
  await settle();
  const option = screen().getByRole("option", { name });
  await act(async () => {
    option.focus();
    fireEvent.keyDown(option, { key: "Enter" });
  });
  await settle();
}

async function twoPlaces(computer: AiComputer = server, page = "settings/usage") {
  const state = seedState();
  for (const agent of state.agents) agent.ownerUserId = "u-walter";
  const api = createFakeApi(state);
  const machines = fakeMachinesOf.get(api);
  machines?.pair({ id: mac.machineId, name: mac.name });
  machines?.pair({
    id: computer.machineId,
    name: computer.name,
    online: computer.online,
    pairedBy: computer.mine ? { id: "u-walter", name: "Walter" } : { id: "u-ana", name: "Ana" },
    agents: state.agents,
  });
  const computers = [mac, computer];
  machines?.setAiAccounts({ accounts: [onMac], computers });
  const cockpit = await api.agents.aiCockpit(ORG_ID);
  for (const agent of cockpit.agents) agent.computer = { ...computer };
  state.aiCockpit = cockpit;
  const { services } = await renderApp(`/org/${ORG_ID}/${page}`, { api });
  await settle(8);
  const slots = screen().getByRole("region", { name: "Suas contas e fila de reserva" });
  const connect = async () => {
    await click(within(slots).getByRole("button", { name: "Conectar conta" }));
    return within(screen().getByRole("dialog"));
  };
  const finish = async (account = onServer) => {
    cockpit.accounts = [onMac, account];
    machines?.setAiAccounts({ accounts: cockpit.accounts, computers });
    machines?.endLogin("login_1", { state: "done", account });
    await act(async () => {
      await services.queryClient.invalidateQueries({
        queryKey: keys.accountLogin(ORG_ID, computer.machineId, "login_1"),
      });
    });
    await settle(8);
  };
  const signIn = async (account = onServer) => {
    await chooseComputer(slots, computer.name);
    const dialog = await connect();
    await click(dialog.getByRole("button", { name: "Entrar com Claude" }));
    await finish(account);
    return within(screen().getByRole("dialog", { name: "Conta conectada" }));
  };
  return { state, api, machines, slots, connect, finish, services, cockpit, signIn };
}

test("connecting on an empty server never offers the Mac account or picks a bot before sign-in", async () => {
  const { state, slots, connect, finish } = await twoPlaces();
  await chooseComputer(slots, server.name);
  expect(within(slots).getByText("Nenhuma conta conectada em Servidor meuagente.")).toBeTruthy();
  const dialog = await connect();
  expect(dialog.queryByText(/Claude Mac|personal@acme|Atende outras pessoas/)).toBeNull();
  expect(dialog.getByText(server.name)).toBeTruthy();
  expect(dialog.queryByText(/Ada|Atlas/)).toBeNull();
  await click(dialog.getByRole("button", { name: "Entrar com Claude" }));
  expect(state.calls.find((call) => call.method === "machines.beginAccountLogin")?.args).toEqual([
    ORG_ID,
    server.machineId,
    "claude_code",
  ]);
  await finish();
  const assign = within(screen().getByRole("dialog"));
  expect(assign.getByRole("button", { name: "Atribuir" }).hasAttribute("disabled")).toBe(true);
  expect(assign.getByRole("checkbox", { name: /Ada/i }).getAttribute("aria-checked")).toBe("false");
  expect(state.calls.some((call) => ["agents.setBrain", "agents.batchAiCockpit"].includes(call.method))).toBe(false);
  await click(assign.getByRole("checkbox", { name: /Ada/i }));
  await click(assign.getByRole("checkbox", { name: /Atlas/i }));
  await click(assign.getByRole("button", { name: "Atribuir a 2 agentes" }));
  expect(state.calls.filter((call) => call.method === "agents.batchAiCockpit").map((call) => call.args)).toEqual([
    [ORG_ID, { agentIds: [ADA_ID, ATLAS_ID], patch: { chat: { brain: "claude_code", account: onServer.id } } }],
  ]);
  expect(screen().queryByRole("dialog")).toBeNull();
  expect(within(slots).queryByText(/Claude Mac/)).toBeNull();
});

test("All computers requires a location, even when the Mac already has the selected plan", async () => {
  const { connect, machines, state } = await twoPlaces();
  const dialog = await connect();
  expect(dialog.queryByRole("button", { name: "Entrar com Claude" })).toBeNull();
  expect(dialog.getByText("Escolha um computador")).toBeTruthy();
  const box = screen().getByRole("dialog");
  await chooseComputer(box, mac.name);
  expect(dialog.queryByText(/Claude Mac|Outra conta|Atende outras pessoas/)).toBeNull();
  await click(dialog.getByRole("button", { name: "Entrar com Claude" }));
  await chooseComputer(box, server.name);
  expect(machines?.lastLogin()?.cancelled).toBe(true);
  await chooseAi(box, "ChatGPT");
  await click(dialog.getByRole("button", { name: "Entrar com ChatGPT" }));
  expect(state.calls.filter((call) => call.method === "machines.beginAccountLogin").map((call) => call.args)).toEqual([
    [ORG_ID, mac.machineId, "claude_code"],
    [ORG_ID, server.machineId, "codex"],
  ]);
});

test("a filtered cockpit's header respects an offline server instead of signing in on the Mac", async () => {
  const { slots, state } = await twoPlaces({ ...server, online: false }, "ai");
  await chooseComputer(slots, server.name);
  const header = screen()
    .getAllByRole("button", { name: "Conectar conta" })
    .find((button) => !slots.contains(button));
  if (!header) throw new Error("missing cockpit header action");
  await click(header);
  const dialog = screen().getByRole("dialog");
  expect(dialog.textContent).toContain("Servidor meuagente está offline");
  expect(dialog.textContent).not.toMatch(/MacBook|Claude Mac|Entrar com Claude|Atende outras pessoas/);
  expect(state.calls.some((call) => call.method === "machines.beginAccountLogin")).toBe(false);
});

test("Settings' other connect button honors the filter, permissions and workspace key scope", async () => {
  const { slots } = await twoPlaces({ ...server, canAdd: false, mine: false });
  await chooseComputer(slots, server.name);
  await click(screen().getByRole("button", { name: "Conectar uma IA" }));
  const dialog = screen().getByRole("dialog");
  expect(dialog.textContent).toContain("Só Ana conecta um plano no Servidor meuagente");
  expect(dialog.textContent).not.toMatch(/Entrar com Claude|Claude Mac|Ada|Atlas/);
  await chooseAi(dialog, "Chave de API");
  expect(dialog.textContent).toContain("A chave de API fica no workspace");
  expect(dialog.textContent).not.toContain(server.name);
});

test("a computer disappearing during the flow cannot redirect a login", async () => {
  const { slots, connect, machines, services } = await twoPlaces();
  await chooseComputer(slots, server.name);
  const dialog = await connect();
  machines?.setAiAccounts({ accounts: [onMac], computers: [mac] });
  await act(async () => {
    await services.queryClient.invalidateQueries({ queryKey: keys.aiAccounts(ORG_ID) });
  });
  await settle(5);
  expect(dialog.getByText(/computador escolhido não está mais disponível/)).toBeTruthy();
  expect(dialog.queryByRole("button", { name: "Entrar com Claude" })).toBeNull();
  expect(within(slots).queryByText(/Claude Mac/)).toBeNull();
});

test("skipping keeps the login, and Assign reopens only for eligible agents without a second sign-in", async () => {
  const { slots, signIn, state, cockpit, machines } = await twoPlaces();
  const atlas = cockpit.agents.find((agent) => agent.agentId === ATLAS_ID);
  if (!atlas) throw new Error("missing Atlas");
  atlas.computer = mac;
  const dialog = await signIn();
  expect(dialog.queryByRole("checkbox", { name: /Atlas/ })).toBeNull();
  await click(dialog.getByRole("checkbox", { name: /Ada/ }));
  await click(dialog.getByRole("button", { name: "Agora não" }));
  expect(state.calls.some((call) => call.method === "agents.batchAiCockpit")).toBe(false);
  await click(within(slots).getByRole("button", { name: /Atribuir Claude Trabalho/ }));
  const assign = within(screen().getByRole("dialog", { name: "Atribuir conta" }));
  const ada = assign.getByRole("checkbox", { name: /Ada/ });
  expect(ada.getAttribute("aria-checked")).toBe("false");
  await click(ada);
  await click(assign.getByRole("button", { name: "Atribuir a 1 agente" }));
  expect(machines?.logins()).toHaveLength(1);
  expect(state.calls.find((call) => call.method === "agents.batchAiCockpit")?.args[1]).toMatchObject({
    agentIds: [ADA_ID],
  });
});

test("a private login accepts exactly one agent, never a group or a move", async () => {
  const { signIn, state } = await twoPlaces();
  const dialog = await signIn({ ...onServer, shared: false });
  expect(dialog.queryByRole("checkbox")).toBeNull();
  expect(dialog.queryByRole("button", { name: "Selecionar todos" })).toBeNull();
  await click(dialog.getByRole("radio", { name: /Ada/ }));
  await click(dialog.getByRole("radio", { name: /Atlas/ }));
  await click(dialog.getByRole("button", { name: "Atribuir a 1 agente" }));
  expect(state.calls.find((call) => call.method === "agents.batchAiCockpit")?.args[1]).toEqual({
    agentIds: [ATLAS_ID],
    patch: { chat: { brain: "claude_code", account: onServer.id } },
  });
});

test("no eligible agents still leaves the account connected", async () => {
  const { signIn, cockpit, state } = await twoPlaces();
  for (const agent of cockpit.agents) agent.canUsePlans = false;
  const dialog = await signIn();
  expect(dialog.getByText(/Não há outros agentes disponíveis/)).toBeTruthy();
  expect(dialog.queryByRole("button", { name: "Atribuir" })).toBeNull();
  expect(state.calls.some((call) => call.method === "agents.batchAiCockpit")).toBe(false);
});

test("a partial assignment keeps only the skipped agent selected for retry", async () => {
  const { api, signIn } = await twoPlaces();
  const attempts: string[][] = [];
  api.agents.batchAiCockpit = async (_orgId, input) => {
    attempts.push(input.agentIds);
    return attempts.length === 1
      ? { updatedIds: [ADA_ID], skipped: [{ agentId: ATLAS_ID, reason: "not_found" }] }
      : { updatedIds: input.agentIds, skipped: [] };
  };
  const dialog = await signIn();
  await click(dialog.getByRole("button", { name: "Selecionar todos" }));
  await click(dialog.getByRole("button", { name: "Atribuir a 2 agentes" }));
  expect(dialog.getByText(/Não foi possível atribuir a conta a Atlas/)).toBeTruthy();
  expect(dialog.queryByRole("checkbox", { name: /Ada/ })).toBeNull();
  await click(dialog.getByRole("button", { name: "Atribuir a 1 agente" }));
  expect(attempts).toEqual([[ADA_ID, ATLAS_ID], [ATLAS_ID]]);
  expect(screen().queryByRole("dialog")).toBeNull();
});

test("a failed login can be retried on the same server without touching any agent", async () => {
  const { connect, state, machines, slots } = await twoPlaces();
  await chooseComputer(slots, server.name);
  const dialog = await connect();
  machines?.endLogin("login_1", { state: "failed", duplicate: { label: "Trabalho" } });
  await click(dialog.getByRole("button", { name: "Entrar com Claude" }));
  await settle(8);
  expect(dialog.queryByText(/Claude Mac|Atende outras pessoas|Conta conectada/)).toBeNull();
  await click(dialog.getByRole("button", { name: "Tentar de novo" }));
  await click(dialog.getByRole("button", { name: "Entrar com Claude" }));
  expect(
    state.calls.filter((call) => call.method === "machines.beginAccountLogin").map((call) => call.args[1]),
  ).toEqual([server.machineId, server.machineId]);
  expect(state.calls.some((call) => ["agents.setBrain", "agents.batchAiCockpit"].includes(call.method))).toBe(false);
});

test("an assignment failure keeps the selection and retries without another sign-in", async () => {
  const { api, signIn, machines } = await twoPlaces();
  const attempts: string[][] = [];
  api.agents.batchAiCockpit = async (_orgId, input) => {
    attempts.push(input.agentIds);
    if (attempts.length === 1) throw new Error("offline");
    return { updatedIds: input.agentIds, skipped: [] };
  };
  const dialog = await signIn();
  await click(dialog.getByRole("checkbox", { name: /Ada/ }));
  await click(dialog.getByRole("button", { name: "Atribuir a 1 agente" }));
  expect(dialog.getByText("Algo deu errado. Tente de novo.")).toBeTruthy();
  expect(dialog.getByRole("checkbox", { name: /Ada/ }).getAttribute("aria-checked")).toBe("true");
  await click(dialog.getByRole("button", { name: "Atribuir a 1 agente" }));
  expect(attempts).toEqual([[ADA_ID], [ADA_ID]]);
  expect(machines?.logins()).toHaveLength(1);
  expect(screen().queryByRole("dialog")).toBeNull();
});

test("a large team can search, combine selections and clear them, even with long names", async () => {
  const longName = `Servidor-${"agentes".repeat(10)}`;
  const { cockpit, signIn, state } = await twoPlaces({ ...server, name: longName });
  const [first] = cockpit.agents;
  if (!first) throw new Error("missing first agent");
  cockpit.agents.push(
    ...Array.from({ length: 10 }, (_, index) => ({
      ...first,
      agentId: `support-${index}`,
      name: index ? `Suporte ${index}` : `Coordenação-${"internacional".repeat(5)}`,
      handle: `atendimento-${index}`,
    })),
  );
  const dialog = await signIn({ ...onServer, computer: longName, email: `${"trabalho".repeat(7)}@acme.com.br` });
  const search = dialog.getByPlaceholderText("Buscar agentes");
  const filter = async (value: string) => {
    await act(async () => fireEvent.change(search, { target: { value } }));
    await settle();
  };
  await click(dialog.getByRole("button", { name: "Selecionar todos" }));
  await click(dialog.getByRole("button", { name: "Limpar seleção" }));
  await filter("Ada");
  expect(dialog.queryByRole("button", { name: "Selecionar todos" })).toBeNull();
  await click(dialog.getByRole("checkbox", { name: /Ada/ }));
  await filter("Ninguém");
  expect(dialog.getByText(/Nenhum agente encontrado/)).toBeTruthy();
  await filter("coordenacao");
  await click(dialog.getByRole("checkbox", { name: /Coordenação/ }));
  await filter("");
  await click(dialog.getByRole("button", { name: "Atribuir a 2 agentes" }));
  expect(state.calls.find((call) => call.method === "agents.batchAiCockpit")?.args[1]).toMatchObject({
    agentIds: [ADA_ID, "support-0"],
  });
});

test("a team of 100 can be selected in one action, reviewed and edited without losing the search", async () => {
  const { cockpit, signIn, state } = await twoPlaces();
  const [first] = cockpit.agents;
  if (!first) throw new Error("missing first agent");
  const team = Array.from({ length: 100 }, (_, index) => ({
    ...first,
    agentId: `sales-${index}`,
    name: `Bot ${index}`,
    handle: `bot-${index}`,
    role: "Pré-vendas",
  }));
  cockpit.agents.push(...team);
  const dialog = await signIn();
  const filter = async (value: string) => {
    const search = dialog.getByPlaceholderText("Buscar agentes");
    await act(async () => fireEvent.change(search, { target: { value } }));
    await settle();
  };
  expect(dialog.queryByRole("button", { name: "Selecionar todos" })).toBeNull();
  await filter("pre-vendas");
  await click(dialog.getByRole("button", { name: "Selecionar os 100" }));
  expect(dialog.getByRole("button", { name: "Atribuir a 100 agentes" })).toBeTruthy();
  await filter("Ada");
  expect(dialog.getByRole("checkbox", { name: /Ada/ }).hasAttribute("disabled")).toBe(true);
  await click(dialog.getByRole("button", { name: "100 selecionados" }));
  expect(dialog.queryByRole("checkbox", { name: /Ada/ })).toBeNull();
  await click(dialog.getByRole("checkbox", { name: /@bot-99/ }));
  await click(dialog.getByRole("button", { name: "Voltar" }));
  expect(dialog.getByDisplayValue("Ada")).toBeTruthy();
  await click(dialog.getByRole("checkbox", { name: /Ada/ }));
  await filter("@bot-99");
  expect(dialog.getByRole("checkbox", { name: /@bot-99/ }).getAttribute("aria-checked")).toBe("false");
  await click(dialog.getByRole("button", { name: "Atribuir a 100 agentes" }));
  expect(state.calls.find((call) => call.method === "agents.batchAiCockpit")?.args[1]).toMatchObject({
    agentIds: [ADA_ID, ...team.slice(0, 99).map((agent) => agent.agentId)],
  });
}, 15000);

test("only still-eligible agents can be saved after account rules change", async () => {
  const { api, services, cockpit, signIn, state } = await twoPlaces();
  const dialog = await signIn();
  await click(dialog.getByRole("button", { name: "Selecionar todos" }));
  api.agents.aiCockpit = async () => ({
    ...cockpit,
    accounts: [onMac, { ...onServer, policy: { allowedAgentIds: [ATLAS_ID] } }],
  });
  await act(async () => {
    await services.queryClient.invalidateQueries({ queryKey: keys.aiCockpit(ORG_ID) });
  });
  await settle(5);
  expect(dialog.queryByRole("checkbox", { name: /Ada/ })).toBeNull();
  await click(dialog.getByRole("button", { name: "Atribuir a 1 agente" }));
  expect(state.calls.find((call) => call.method === "agents.batchAiCockpit")?.args[1]).toMatchObject({
    agentIds: [ATLAS_ID],
  });
});

test("the web order keeps Gemini and can add Business without replacing the primary", async () => {
  const state = await openCockpit([
    accountRow("gem", {
      label: "Gemini",
      kind: "antigravity",
      movable: false,
      plan: null,
      usage: {
        source: "probe",
        at: new Date().toISOString(),
        windows: [
          { kind: "seven_day", usedPercent: 100 },
          { kind: "other", label: "Claude and GPT models · 7d", usedPercent: 35 },
        ],
      },
    }),
    accountRow("plus", { label: "ChatGPT", kind: "codex", movable: true, useOrder: 2, plan: "plus" }),
    accountRow("claude", {
      label: "Claude",
      movable: true,
      useOrder: 3,
      policy: { maxWindowPercent: 80 },
      usage: {
        source: "probe",
        at: new Date().toISOString(),
        windows: [
          { kind: "five_hour", usedPercent: 67, resetsAt: new Date(Date.now() + 3600_000).toISOString() },
          { kind: "seven_day", usedPercent: 90, resetsAt: new Date(Date.now() + 3 * 86400_000).toISOString() },
        ],
      },
    }),
    accountRow("team", { label: "ChatGPT", kind: "codex", movable: true, useOrder: null, plan: "team" }),
  ]);
  expect(state.calls.some((c) => c.method === "machines.refreshAccountUsage")).toBe(true);
  const row = (id: string) => within(document.querySelector<HTMLElement>(`[data-account-id="${id}"]`) as HTMLElement);
  expect(row("team").getByText("Fora da fila")).toBeTruthy();
  expect(row("claude").getByText(/Teto atingido · Semana/)).toBeTruthy();
  expect(row("gem").getByText(/Só Claude and GPT/)).toBeTruthy();
  await click(row("team").getByRole("button", { name: /Incluir na fila/ }));
  expect(state.calls.filter((c) => c.method === "machines.setAccountPolicy").at(-1)?.args).toEqual([
    ORG_ID,
    "team",
    { accountRole: "queue" },
  ]);
  expect(row("team").getByText("Reserva #3")).toBeTruthy();
  await click(row("plus").getByRole("button", { name: /Descer/ }));
  expect(state.calls.filter((c) => c.method === "machines.setStandInOrder").at(-1)?.args).toEqual([
    ORG_ID,
    ["gem", "claude", "plus", "team"],
  ]);
  expect(row("gem").getByRole("button", { name: /Descer/ })).toBeTruthy();
});

test("surgical cockpit renders slot badges, guardrail inspector, escalation ladder, and batch actions", async () => {
  const state = await openCockpit([
    accountRow("c1", { label: "Claude Principal", useOrder: 1 }),
    accountRow("r1", { label: "Claude Reserva", useOrder: 2, standInModel: "haiku" }),
    accountRow("iso", { label: "Claude Pessoal", useOrder: null, accountRole: "isolated" }),
  ]);

  expect(screen().getByText("Controle de planos e IAs")).toBeTruthy();
  expect(screen().getByText("Conta #1 · Titular")).toBeTruthy();
  expect(screen().getByText("Reserva #1")).toBeTruthy();
  expect(screen().getByText("Isolada · Dedicada")).toBeTruthy();
  expect(screen().getByLabelText("Escada ativa da fila")).toBeTruthy();

  // Open Guardrail Inspector for Conta #1 and adjust usage ceiling to 70% + uncheck Routines.
  const [firstRulesBtn] = screen().getAllByRole("button", { name: "Regras" });
  if (!firstRulesBtn) throw new Error("missing rules button");
  await act(async () => {
    fireEvent.click(firstRulesBtn);
  });
  await settle(4);

  const inspector = screen().getByTestId("slot-inspector-c1");
  await act(async () => {
    fireEvent.click(within(inspector).getByRole("button", { name: "70%" }));
  });
  await settle(4);

  expect(screen().getByText("Teto 70% (30% livre fora)")).toBeTruthy();
  const originCheck = within(inspector).getByLabelText("Rotinas e crons");
  await act(async () => {
    fireEvent.click(originCheck);
  });
  await settle(4);

  const policyCalls = state.calls.filter((c) => c.method === "machines.setAccountPolicy");
  expect(policyCalls.length).toBeGreaterThanOrEqual(2);
  expect(policyCalls[0]?.args[1]).toBe("c1");

  // Select all editable agents and run a batch update from Agent × Context matrix.
  const selectAll = screen().getByLabelText("Selecionar todos os agentes editáveis");
  await act(async () => {
    fireEvent.click(selectAll);
  });
  await settle(4);

  const batchContext = screen().getByRole("combobox", { name: "Limite de contexto" });
  await act(async () => {
    fireEvent.keyDown(batchContext, { key: "Enter" });
  });
  await settle(4);
  const listbox = within(screen().getByRole("listbox"));
  const opt200 = listbox.getByRole("option", { name: "Limite 200k" });
  await act(async () => {
    opt200.focus();
    fireEvent.keyDown(opt200, { key: "Enter" });
  });
  await settle(4);

  await act(async () => {
    fireEvent.click(screen().getByRole("button", { name: "Aplicar em 2" }));
  });
  await settle(4);

  const batchCalls = state.calls.filter((c) => c.method === "agents.batchAiCockpit");
  expect(batchCalls).toHaveLength(1);
  expect(batchCalls[0]?.args[1]).toMatchObject({
    agentIds: expect.any(Array),
    patch: { contextTokens: 200_000 },
  });
});

test("the ladder says which work a chat-only account is next for", async () => {
  await openCockpit([
    accountRow("c1", { label: "Plus pessoal", useOrder: 1, policy: { allowedOrigins: ["chat"] } }),
    accountRow("r1", { label: "Claude Reserva", useOrder: 2 }),
  ]);
  const ladder = screen().getByLabelText("Escada ativa da fila");
  expect(ladder.textContent).toContain("Próxima só para Chat humano");
  expect(ladder.textContent).toContain("Próxima só para Rotinas e crons e Repasses entre bots");
  expect(ladder.textContent).not.toContain("Próxima na fila");
});

test("the reserves in Settings offer the models the agents' own settings do", async () => {
  const state = seedState();
  const api = createFakeApi(state);
  fakeMachinesOf.get(api)?.setAiAccounts({ accounts: [accountRow("gpt", { kind: "codex" })], computers: [mac] });
  const cockpit = await api.agents.aiCockpit(ORG_ID);
  for (const agent of cockpit.agents)
    for (const option of agent.options)
      if (option.kind === "codex")
        option.models = ["GPT-6 Sol", "GPT-6.1 Sol", "GPT-6.2 Astra"].map((label) => ({
          value: label.toLowerCase().replaceAll(" ", "-"),
          label,
          modelId: label.toLowerCase().replaceAll(" ", "-"),
        }));
  state.aiCockpit = cockpit;
  await renderApp(`/org/${ORG_ID}/settings/usage`, { api });
  await settle(8);
  await click(screen().getByRole("button", { name: "Regras" }));
  const select = within(screen().getByTestId("slot-inspector-gpt")).getByRole("combobox", { name: /Modelo/ });
  await act(async () => fireEvent.keyDown(select, { key: "Enter" }));
  const options = within(screen().getByRole("listbox")).getAllByRole("option");
  expect(options.map((o) => o.textContent)).toEqual(expect.arrayContaining(["GPT-6.1 Sol", "GPT-6.2 Astra"]));
});

test("deep-link ?agent= opens ChangeAiDialog setup wizard directly", async () => {
  await openCockpit(
    [accountRow("c1", { label: "Claude Principal", useOrder: 1 })],
    `/org/${ORG_ID}/ai?agent=${ADA_ID}`,
  );
  expect(screen().getByRole("dialog")).toBeTruthy();
});

test("cockpit lets admins toggle blockPaidApis and run the 0-token queue simulator", async () => {
  const state = await openCockpit([accountRow("c1", { label: "Claude Principal", useOrder: 1 })]);

  const blockSwitch = screen().getByRole("switch", {
    name: "Bloquear APIs pagas (somente assinaturas e modelos gratuitos)",
  });
  await act(async () => {
    fireEvent.click(blockSwitch);
  });
  await settle(6);

  const policyCalls = state.calls.filter((c) => c.method === "orgs.updateGuardrailPolicies");
  expect(policyCalls).toHaveLength(1);
  expect(policyCalls[0]?.args[1]).toMatchObject({
    aiSources: { allowSubscriptions: true, allowFreeModels: true, blockPaidApis: true },
  });

  const simBtn = screen().getByRole("button", { name: "Simular (0 tokens)" });
  await act(async () => {
    fireEvent.click(simBtn);
  });
  await settle(6);

  const simCalls = state.calls.filter((c) => c.method === "agents.simulateAiCockpit");
  expect(simCalls).toHaveLength(1);
  expect(screen().getByText("Ordem avaliada")).toBeTruthy();
});
