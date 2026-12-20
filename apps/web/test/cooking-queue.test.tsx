import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { act, cleanup, fireEvent, within } from "@testing-library/react";
import { ADA_ID, createFakeApi, ENG_ID, ORG_ID, seedState } from "./fake-api";
import { seedCooking } from "./fixtures/cooking";
import { seedCookingPage } from "./fixtures/cooking-page";
import { renderApp, screen, settle } from "./render";

afterEach(() => {
  cleanup();
  localStorage.clear();
});

const title = "Let's Get Cooking";
const click = async (target: HTMLElement) => {
  await act(async () => fireEvent.click(target));
  await settle(5);
};
const open = async () => {
  const enter = screen().queryByRole("button", { name: title });
  if (enter) await click(enter);
  await click(screen().getByRole("button", { name: "Organizar fila" }));
  return within(screen().getByRole("dialog", { name: title }));
};
const openSelect = async (trigger: HTMLElement) => {
  trigger.focus();
  await act(async () => {
    fireEvent.keyDown(trigger, { key: "Enter" });
    fireEvent.keyUp(trigger, { key: "Enter" });
  });
  await settle(3);
  return within(screen().getByRole("listbox"));
};

describe(title, () => {
  test("a reader can open the queue even without missions or projects", async () => {
    const state = seedState();
    const org = state.me?.organizations[0];
    if (org) org.permissions = ["read"];
    const { router } = await renderApp(`/org/${ORG_ID}/issues`, { api: createFakeApi(state) });
    await settle(6);
    await click(screen().getByRole("button", { name: "Missões" }));
    expect(router.state.location.search).toEqual({ view: "missions" });
    expect(screen().queryByRole("button", { name: "Nova missão" })).toBeNull();
    const dialog = await open();
    expect(dialog.getByText("Organize suas missões por projeto. Adicionar à fila não inicia a execução.")).toBeTruthy();
    expect(dialog.getByText("Sua fila está vazia.")).toBeTruthy();
    expect(dialog.getByRole("combobox", { name: "Projeto" }).hasAttribute("disabled")).toBe(true);
    expect(dialog.getByRole("combobox", { name: "Missão proposta" }).hasAttribute("disabled")).toBe(true);
    expect(dialog.getByRole("button", { name: "Adicionar à fila" }).hasAttribute("disabled")).toBe(true);
  });

  test("the filtered board keeps its project across the round trip", async () => {
    const api = createFakeApi();
    const { portal } = await seedCooking(api, ORG_ID, ADA_ID, ENG_ID);
    const { router } = await renderApp(`/org/${ORG_ID}/issues?project=${portal.id}`, { api });
    await settle(6);
    await click(screen().getByRole("button", { name: "Missões" }));
    const dialog = await open();
    expect(dialog.getByRole("combobox", { name: "Projeto" }).textContent).toBe(portal.name);
    await click(dialog.getByText("Fechar"));
    await click(screen().getByRole("button", { name: "Voltar para Tarefas" }));
    expect(router.state.location.search).toEqual({ project: portal.id });
  });

  test("a rejected removal keeps the mission visible and allows a retry", async () => {
    const api = createFakeApi();
    const { first } = await seedCooking(api, ORG_ID, ADA_ID, ENG_ID);
    const change = api.missions.changeCookingQueue;
    api.missions.changeCookingQueue = async () => {
      throw new Error("Offline");
    };
    await renderApp(`/org/${ORG_ID}/issues?view=missions`, { api });
    await settle(6);
    const dialog = await open();
    const remove = () => dialog.getByRole("button", { name: `Retirar da fila · ${first.title}` });
    await click(remove());
    expect(dialog.getByRole("alert")).toBeTruthy();
    expect(dialog.getByRole("link", { name: first.title })).toBeTruthy();
    api.missions.changeCookingQueue = change;
    await click(remove());
    expect(dialog.queryByRole("alert")).toBeNull();
    expect(dialog.queryByRole("link", { name: first.title })).toBeNull();
  });

  test("orders proposals per project, links to threads and edits only the queue", async () => {
    const state = seedState();
    const api = createFakeApi(state);
    const { portal, desk, first, candidate } = await seedCooking(api, ORG_ID, ADA_ID, ENG_ID);
    const old = await api.issues.createProject(ORG_ID, { name: "Arquivo", color: "graphite" });
    await api.issues.updateProject(ORG_ID, old.id, { archived: true });
    state.calls.length = 0;
    await renderApp(`/org/${ORG_ID}/issues?view=missions`, { api });
    await settle(6);
    const dialog = await open();
    const rows = (name: string) => within(dialog.getByRole("list", { name })).getAllByRole("link");
    expect(rows(portal.name).map((row) => row.textContent)).toEqual([first.title, "Validar o cadastro pelo celular"]);
    expect(rows(portal.name)[0]?.getAttribute("href")).toBe(`/org/${ORG_ID}/threads/${first.threadId}`);
    expect(rows(desk.name)).toHaveLength(1);
    const projects = await openSelect(dialog.getByRole("combobox", { name: "Projeto" }));
    expect(projects.queryByRole("option", { name: old.name })).toBeNull();
    await click(projects.getByRole("option", { name: desk.name }));
    const proposals = await openSelect(dialog.getByRole("combobox", { name: "Missão proposta" }));
    expect(proposals.getAllByRole("option")).toHaveLength(1);
    await click(proposals.getByRole("option", { name: candidate.title }));
    await click(dialog.getByRole("button", { name: "Adicionar à fila" }));
    expect(rows(desk.name)[1]?.textContent).toBe(candidate.title);
    expect(dialog.getByRole("combobox", { name: "Missão proposta" }).hasAttribute("disabled")).toBe(true);
    await click(dialog.getByRole("button", { name: `Retirar da fila · ${first.title}` }));
    expect(rows(portal.name)).toHaveLength(1);
    expect(state.calls.filter((call) => call.method.startsWith("missions."))).toEqual([
      {
        method: "missions.changeCookingQueue",
        args: [ORG_ID, { action: "add", missionId: candidate.id, projectId: desk.id }],
      },
      { method: "missions.changeCookingQueue", args: [ORG_ID, { action: "remove", missionId: first.id }] },
    ]);
  });
});

test("one explicit approval launches only the reviewed proposal and shows the server state after reopening", async () => {
  const state = seedState(),
    api = createFakeApi(state);
  const { first, portal } = await seedCooking(api, ORG_ID, ADA_ID, ENG_ID);
  await renderApp(`/org/${ORG_ID}/issues?view=missions`, { api });
  await settle(6);
  const dialog = await open();
  await click(dialog.getByText("Execução"));
  const review = () => dialog.getByRole("button", { name: `Revisar · ${first.title}` });
  await click(review());
  await click(dialog.getByText("Cancelar"));
  expect(state.calls.filter((c) => c.method === "missions.startCooking")).toHaveLength(0);
  await click(review());
  await click(dialog.getByText("Aprovar e iniciar"));
  const starts = state.calls.filter((c) => c.method === "missions.startCooking");
  expect(starts).toHaveLength(1);
  expect(starts[0]?.args).toMatchObject([
    ORG_ID,
    first.id,
    { projectId: portal.id, expectedRepoDir: "portal", planVersion: 1 },
  ]);
  expect(dialog.getByText("Plano começou")).toBeTruthy();
  await click(dialog.getByText("Fechar"));
  const reopened = await open();
  await click(reopened.getByText("Execução"));
  expect(reopened.getByText("Plano começou")).toBeTruthy();
  expect(reopened.getAllByRole("button", { name: /Revisar · / })).toHaveLength(2);
});

test("a rejected launch stays reviewable and cannot turn into an optimistic start", async () => {
  const api = createFakeApi();
  const { first } = await seedCooking(api, ORG_ID, ADA_ID, ENG_ID);
  let attempts = 0;
  api.missions.startCooking = async () => {
    attempts++;
    throw new Error("Offline");
  };
  await renderApp(`/org/${ORG_ID}/issues?view=missions`, { api });
  await settle(6);
  const dialog = await open();
  await click(dialog.getByText("Execução"));
  await click(dialog.getByRole("button", { name: `Revisar · ${first.title}` }));
  await click(dialog.getByText("Aprovar e iniciar"));
  expect(attempts).toBe(1);
  expect(dialog.getByRole("alert")).toBeTruthy();
  expect(dialog.queryByText("Plano começou")).toBeNull();
  expect(dialog.getByRole("link", { name: first.title })).toBeTruthy();
});

const workspace = async () => {
  const state = seedState();
  const api = createFakeApi(state);
  const { first, portal } = await seedCookingPage(api, ORG_ID, ADA_ID, ENG_ID);
  state.calls.length = 0;
  const enter = async () => {
    const { router } = await renderApp(`/org/${ORG_ID}/cooking?project=${portal.id}`, { api });
    await settle(8);
    return router;
  };
  return { api, first, portal, enter, state };
};
const fill = async (field: HTMLElement, value: string) => {
  await act(async () => fireEvent.change(field, { target: { value } }));
  await settle(3);
};

test("center scopes selection, approval and a temporary review to the current project", async () => {
  const { first, portal, enter, state } = await workspace();
  const router = await enter();
  await click(screen().getByRole("button", { name: first.title }));
  expect(router.state.location.search).toMatchObject({ project: portal.id, mission: first.id });
  await click(screen().getByRole("button", { name: "Revisar plano" }));
  expect(state.calls.some((c) => c.method === "missions.startCooking")).toBe(false);
  await click(screen().getByRole("button", { name: "Aprovar e iniciar" }));
  await click(screen().getByRole("button", { name: "Consultar estagiário" }));
  const intern = within(screen().getByRole("dialog", { name: "Consultar estagiário" }));
  await fill(intern.getByRole("textbox"), "Como conferir o foco?");
  await click(intern.getByText("Consultar", { exact: true }));
  expect(intern.getByText("Pixel Ninja · Consulta encerrada")).toBeTruthy();
  await click(intern.getByText("Fechar"));
  await click(screen().getByRole("button", { name: "Pausar" }));
  expect(screen().queryByRole("button", { name: "Consultar estagiário" })).toBeNull();
  await click(screen().getByRole("button", { name: "Retomar" }));
  expect(screen().getByRole("button", { name: "Pausar" })).toBeTruthy();
});

test("a lost add response reconciles the queue without creating a duplicate or locking further requests", async () => {
  const { api, enter, state } = await workspace();
  const change = api.missions.changeCookingQueue;
  api.missions.changeCookingQueue = async (org, input) => {
    await change(org, input);
    throw new Error("response lost");
  };
  await enter();
  await click(screen().getByRole("button", { name: "Novo pedido" }));
  const input = () => screen().getByRole("textbox", { name: "O que você quer desenvolver?" });
  await fill(input(), "Cobrir o fluxo de cadastro");
  await click(screen().getByRole("button", { name: "Pedir plano" }));
  await settle(8);
  const created = state.calls.filter((c) => c.method === "missions.create");
  expect(created).toHaveLength(1);
  expect(created[0]?.args[1]).toMatchObject({
    executor: "agent",
    commandApproval: "always",
    folder: "portal do cliente",
    agentId: ADA_ID,
  });
  await click(screen().getByRole("button", { name: "Nova missão" }));
  await fill(input(), "Outro pedido");
  expect(screen().getByRole("button", { name: "Pedir plano" }).hasAttribute("disabled")).toBe(false);
});

test("board drafts preserve long notes and never launch the request", async () => {
  const { enter, state } = await workspace();
  await enter();
  await click(screen().getByRole("radio", { name: "Quadro" }));
  await click(screen().getByText("Busca por referência"));
  const dialog = within(screen().getByRole("dialog", { name: "Editar cartão" }));
  await fill(dialog.getByRole("textbox", { name: "Notas" }), "x".repeat(2400));
  await click(dialog.getByText("Usar como rascunho"));
  expect(
    (screen().getByRole("textbox", { name: "O que você quer desenvolver?" }) as HTMLTextAreaElement).value,
  ).toContain("x".repeat(2400));
  expect(screen().getByRole("button", { name: "Pedir plano" }).hasAttribute("disabled")).toBe(true);
  expect(state.calls.some((c) => c.method === "missions.create")).toBe(false);
});
test("a policy with missing members can be cleared explicitly", async () => {
  const { api, enter } = await workspace();
  const original = api.missions.cookingQueue;
  api.missions.cookingQueue = async (org) => {
    const data = await original(org);
    return { ...data, policies: data.policies?.map((p) => ({ ...p, agentIds: ["unavailable"] })) };
  };
  await enter();
  await click(screen().getByRole("button", { name: "Equipe e fila" }));
  const dialog = within(screen().getByRole("dialog", { name: "Equipe e fila" }));
  expect(dialog.getByRole("alert")).toBeTruthy();
  const save = dialog.getByRole("button", { name: "Salvar equipe e fila" });
  expect(save.hasAttribute("disabled")).toBe(true);
  await click(dialog.getByText("Limpar seleção"));
  expect(save.hasAttribute("disabled")).toBe(false);
});

test("move a planning card and keep project notes outside the board", async () => {
  const { enter, api, portal } = await workspace();
  await enter();
  await click(screen().getByRole("radio", { name: "Quadro" }));
  const options = await openSelect(screen().getByRole("combobox", { name: /Mover para.*Busca por referência/ }));
  await click(options.getByRole("option", { name: "Planejado" }));
  const board = () => api.missions.cookingBoard(ORG_ID, portal.id);
  expect((await board()).cards.find((c) => c.title === "Busca por referência")?.stage).toBe("planned");
  await click(screen().getByRole("radio", { name: "Notas" }));
  await click(screen().getByRole("button", { name: "Notas" }));
  const editor = within(screen().getByRole("dialog", { name: "Notas do projeto" }));
  await fill(editor.getByRole("textbox"), "Nota que pertence ao projeto");
  await click(editor.getByText("Salvar"));
  expect((await board()).cards.find((c) => c.id === portal.id)).toMatchObject({
    title: "Notas",
    kind: "note",
    notes: "Nota que pertence ao projeto",
  });
  expect((await board()).revision).toBe(2);
  await click(screen().getByRole("radio", { name: "Quadro" }));
  expect(screen().queryByText("Nota que pertence ao projeto")).toBeNull();
});

test("an editor opened against an older revision cannot overwrite concurrent work", async () => {
  const { api, enter, portal } = await workspace();
  await enter();
  await click(screen().getByRole("radio", { name: "Quadro" }));
  await click(screen().getByText("Busca por referência"));
  const dialog = within(screen().getByRole("dialog", { name: "Editar cartão" }));
  const note = dialog.getByRole("textbox", { name: "Notas" }) as HTMLTextAreaElement;
  await fill(note, "Minha edição");
  await api.missions.saveCookingBoard(ORG_ID, await api.missions.cookingBoard(ORG_ID, portal.id));
  await click(dialog.getByText("Salvar"));
  expect(dialog.getByRole("alert").textContent).toContain("O quadro mudou");
  expect(note.value).toBe("Minha edição");
  expect(dialog.getByText("Salvar").closest("button")?.disabled).toBe(true);
});

test("agent limits apply across projects and remain distinct from project capacity", async () => {
  const { api, enter, portal } = await workspace();
  await enter();
  await click(screen().getByRole("button", { name: "Equipe e fila" }));
  await click(screen().getByRole("button", { name: "Limites por agente" }));
  const panel = within(screen().getByRole("dialog", { name: "Limites por agente" }));
  const choices = await openSelect(panel.getByRole("combobox", { name: "Máximo de projetos simultâneos" }));
  await click(choices.getByRole("option", { name: "4" }));
  await click(panel.getByText("Salvar limite"));
  const queue = await api.missions.cookingQueue(ORG_ID);
  expect(queue.agentLimits?.[0]?.maxProjects).toBe(4);
  expect(queue.policies?.find((p) => p.projectId === portal.id)?.concurrency).toBe(2);
});
test("project search finds linked paths and unbound projects can choose a folder without a task", async () => {
  const { api, enter } = await workspace();
  const empty = await api.issues.createProject(ORG_ID, { name: "Novo site", color: "teal" });
  await enter();
  const search = screen().getByRole("textbox", { name: "Buscar projeto, pasta ou missão" });
  await fill(search, "sites/portal");
  expect(screen().queryByRole("button", { name: "Novo site" })).toBeNull();
  await fill(search, "Novo site");
  await click(screen().getByRole("button", { name: "Novo site" }));
  await click(screen().getByRole("button", { name: "Vincular pasta" }));
  const panel = within(screen().getByRole("dialog", { name: "Pasta de trabalho" }));
  await click(panel.getByText("apps/suporte"));
  await click(panel.getByText("Vincular pasta"));
  expect((await api.missions.cookingQueue(ORG_ID)).bindings).toContainEqual({
    projectId: empty.id,
    folderId: "central de atendimento",
  });
});
test("intern specialties are visible before a mission but cannot run without one", async () => {
  const { enter } = await workspace();
  await enter();
  await click(screen().getByRole("button", { name: "Estagiários" }));
  const panel = within(screen().getByRole("dialog", { name: "Consultar estagiário" }));
  expect(panel.getByRole("status").textContent).toContain("inicie uma missão");
  await fill(panel.getByRole("textbox"), "Conferir o foco");
  expect(panel.getByText("Consultar", { exact: true }).closest("button")?.disabled).toBe(true);
});

test("Tools opens the development workspace directly with no project or task selected", async () => {
  const { router } = await renderApp(`/org/${ORG_ID}/tools`, { api: createFakeApi(seedState()) });
  await settle(8);
  await click(within(document.querySelector(".tools-page") as HTMLElement).getByRole("link", { name: title }));
  expect(router.state.location.pathname).toBe(`/org/${ORG_ID}/cooking`);
  expect(screen().getByRole("button", { name: "Novo projeto" })).toBeTruthy();
});
test("temporary roles and request stay in their project, cap at three and reach only the queued plan", async () => {
  const { enter, api, portal } = await workspace();
  await enter();
  await click(screen().getByRole("button", { name: "Novo pedido" }));
  const request = () => screen().getByRole("textbox", { name: "O que você quer desenvolver?" }) as HTMLTextAreaElement;
  await fill(request(), "Validar cadastro com QA");
  await click(screen().getByRole("button", { name: /Equipe temporária/ }));
  const panel = within(screen().getByRole("dialog", { name: "Equipe desta missão" }));
  await click(panel.getByText("Sugerir QA e revisão"));
  await click(panel.getByRole("checkbox", { name: /Pixel Ninja/ }));
  expect(panel.getByRole("checkbox", { name: /Doutor Firewall/ }).hasAttribute("disabled")).toBe(true);
  await click(panel.getByText("Usar equipe"));
  await click(screen().getByRole("button", { name: /Central de atendimento/ }));
  await click(screen().getByRole("button", { name: "Novo pedido" }));
  expect(request().value).toBe("");
  expect(screen().getByRole("button", { name: /Só o líder/ })).toBeTruthy();
  await click(screen().getByRole("button", { name: /Portal do cliente/ }));
  expect(request().value).toBe("Validar cadastro com QA");
  await click(screen().getByRole("button", { name: "Pedir plano" }));
  const queue = await api.missions.cookingQueue(ORG_ID);
  expect(
    queue.items.find((item) => item.projectId === portal.id && item.title === "Validar cadastro com QA")?.crew,
  ).toEqual(["qa", "review", "frontend"]);
});
test("older servers do not advertise temporary crew or receive the new field", async () => {
  const { enter, api, state } = await workspace();
  const get = api.missions.cookingQueue;
  api.missions.cookingQueue = async (org) => ({ ...(await get(org)), crewEnabled: false });
  await enter();
  await click(screen().getByRole("button", { name: "Novo pedido" }));
  expect(screen().queryByRole("button", { name: /Equipe temporária/ })).toBeNull();
  await fill(screen().getByRole("textbox", { name: "O que você quer desenvolver?" }), "Validar cadastro");
  await click(screen().getByRole("button", { name: "Pedir plano" }));
  const payload = state.calls.find((c) => c.method === "missions.changeCookingQueue")?.args[1];
  expect(payload).toMatchObject({ action: "add" });
  expect(payload).not.toHaveProperty("crew");
});

test("the lead can choose the crew without receiving manual selections", async () => {
  const { enter, api, state } = await workspace();
  await enter();
  await click(screen().getByRole("button", { name: "Novo pedido" }));
  await click(screen().getByRole("button", { name: /Equipe temporária/ }));
  const panel = within(screen().getByRole("dialog", { name: "Equipe desta missão" }));
  await click(panel.getByText("Sugerir QA e revisão"));
  await click(panel.getByText("Líder escolhe"));
  expect(panel.queryAllByRole("checkbox", { checked: true })).toHaveLength(0);
  await click(panel.getByText("Usar equipe"));
  await fill(screen().getByRole("textbox", { name: "O que você quer desenvolver?" }), "Investigue o erro");
  await click(screen().getByRole("button", { name: "Pedir plano" }));
  const payload = state.calls.find((c) => c.method === "missions.changeCookingQueue")?.args[1];
  expect(payload).toMatchObject({ action: "add", autoCrew: true });
  expect(payload).not.toHaveProperty("crew");
  expect((await api.missions.cookingQueue(ORG_ID)).items.some((r) => r.autoCrew)).toBe(true);
});

test("the review names subscription use and the live mission names consulted temporary roles", async () => {
  const { enter, api, first } = await workspace();
  const get = api.missions.cookingQueue;
  api.missions.cookingQueue = async (org) => {
    const result = await get(org);
    return {
      ...result,
      items: result.items.map((r) => ({ ...r, autoCrew: true })),
      executions: result.executions.map((r) => ({ ...r, autoCrew: true, consulted: ["qa"] })),
    };
  };
  await enter();
  await click(screen().getByRole("button", { name: first.title }));
  await click(screen().getByRole("button", { name: "Revisar plano" }));
  const panel = within(screen().getByRole("dialog", { name: "Revisar plano" }));
  expect(panel.getByText(/usando sua assinatura/)).toBeTruthy();
  await click(panel.getByText("Aprovar e iniciar"));
  expect(screen().getByText(/Bug-Wan · Qualidade · Consultado/)).toBeTruthy();
});

test("recovering an unlinked proposal never applies the current draft's specialist permissions", async () => {
  const { enter, api, state } = await workspace();
  const change = api.missions.changeCookingQueue;
  let dropped = false;
  api.missions.changeCookingQueue = async (org, command) => {
    if (!dropped && command.action === "add") {
      dropped = true;
      throw new Error("Offline");
    }
    return change(org, command);
  };
  await enter();
  await click(screen().getByRole("button", { name: "Novo pedido" }));
  await fill(screen().getByRole("textbox", { name: "O que você quer desenvolver?" }), "Pedido anterior");
  await click(screen().getByRole("button", { name: "Pedir plano" }));
  await click(screen().getByRole("button", { name: /Equipe temporária/ }));
  const panel = within(screen().getByRole("dialog", { name: "Equipe desta missão" }));
  await click(panel.getByText("Líder escolhe"));
  await click(panel.getByText("Usar equipe"));
  await click(screen().getByRole("button", { name: "Vincular proposta" }));
  const payload = state.calls.find((c) => c.method === "missions.changeCookingQueue")?.args[1];
  expect(payload).toMatchObject({ action: "add" });
  expect(payload).not.toHaveProperty("autoCrew");
  expect(payload).not.toHaveProperty("crew");
});

for (const auto of [false, true]) {
  test(`v6 supports all specialists with scoped directions (auto=${auto})`, async () => {
    const { enter, api, state } = await workspace();
    const get = api.missions.cookingQueue;
    api.missions.cookingQueue = async (org) => ({ ...(await get(org)), crewModels: ["astra"] });
    await enter();
    await click(screen().getByRole("button", { name: "Novo pedido" }));
    await click(screen().getByRole("button", { name: /Equipe temporária/ }));
    const panel = within(screen().getByRole("dialog", { name: "Equipe desta missão" }));
    await click(panel.getByText("Todos"));
    expect(panel.queryAllByRole("checkbox", { checked: true })).toHaveLength(6);
    await click(panel.getByRole("button", { name: /Perfil · Pixel/ }));
    await fill(panel.getByPlaceholderText(/Ex. cubra/), "Confira o foco");
    if (auto) await click(panel.getByRole("button", { name: "Automático" }));
    await click(panel.getByRole("button", { name: /Aplicar equipe/ }));
    await fill(screen().getByRole("textbox", { name: "O que você quer desenvolver?" }), "Melhorar o menu");
    await click(screen().getByRole("button", { name: "Pedir plano" }));
    const payload = state.calls.find((c) => c.method === "missions.changeCookingQueue")?.args[1];
    expect(payload).toMatchObject({
      action: "add",
      crewSettings: [{ specialty: "frontend", direction: "Confira o foco" }],
      ...(auto ? { autoCrew: true } : { crew: ["frontend", "backend", "qa", "tests", "review", "risks"] }),
    });
    expect(payload).not.toHaveProperty(auto ? "crew" : "autoCrew");
  });
}

test("search jumps to a mission while preserving the draft", async () => {
  const { enter, first } = await workspace();
  const router = await enter();
  expect(screen().queryByRole("textbox", { name: "O que você quer desenvolver?" })).toBeNull();
  await click(screen().getByRole("button", { name: "Novo pedido" }));
  const input = () => screen().getByRole("textbox", { name: "O que você quer desenvolver?" }) as HTMLTextAreaElement;
  await fill(input(), "Minha ideia");
  await fill(screen().getByRole("textbox", { name: "Buscar projeto, pasta ou missão" }), first.title);
  await click(screen().getByRole("button", { name: new RegExp(`${first.title}.*Na fila`) }));
  expect(router.state.location.search).toMatchObject({ mission: first.id });
  await click(screen().getByRole("button", { name: "Nova missão" }));
  expect(input().value).toBe("Minha ideia");
});

for (const target of ["model", "effort", "both", "off"]) {
  test(`Jev opt-in per field: ${target}`, async () => {
    const { enter, api, state } = await workspace();
    const get = api.missions.cookingQueue;
    api.missions.cookingQueue = async (org) => ({ ...(await get(org)), crewModels: ["astra"], crewJev: true });
    await enter();
    await click(screen().getByRole("button", { name: "Novo pedido" }));
    await click(screen().getByRole("button", { name: /Equipe temporária/ }));
    const panel = within(screen().getByRole("dialog", { name: "Equipe desta missão" }));
    await click(panel.getByText("Todos"));
    await click(panel.getByRole("button", { name: /Perfil · Pixel/ }));
    const choose = async (name: string, value: string) => {
      const options = await openSelect(panel.getByRole("combobox", { name }));
      await click(options.getByRole("option", { name: value }));
    };
    expect(panel.queryByText(/Jev pode/)).toBeNull();
    await choose("Modelo", "Jev");
    await choose("Esforço", "Jev");
    expect(panel.getByText(/Jev pode/)).toBeTruthy();
    if (target === "effort" || target === "off") await choose("Modelo", "astra");
    if (target === "model" || target === "off") await choose("Esforço", "Alto");
    await click(panel.getByRole("button", { name: /Aplicar equipe/ }));
    await fill(screen().getByRole("textbox", { name: "O que você quer desenvolver?" }), "Testar");
    await click(screen().getByRole("button", { name: "Pedir plano" }));
    const payload = state.calls.find((c) => c.method === "missions.changeCookingQueue")?.args[1];
    expect(payload).toMatchObject({
      crewSettings: [
        {
          specialty: "frontend",
          ...(target === "off" ? {} : { jev: target }),
          ...(target === "off" || target === "effort" ? { model: "astra" } : {}),
          ...(target === "off" || target === "model" ? { effort: "high" } : {}),
        },
      ],
    });
    await click(screen().getByRole("button", { name: "Nova missão" }));
    expect(screen().getByRole("button", { name: /Só o líder/ })).toBeTruthy();
    if (target === "off") expect(JSON.stringify(payload)).not.toContain('"jev"');
  });
}
