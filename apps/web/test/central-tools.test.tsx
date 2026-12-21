import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import type {
  CentralCouncil,
  CouncilBoard,
  CouncilMember,
  DougCentralDay,
  DougCentralDayTask,
  DougCentralTaskRef,
  StartCouncil,
} from "@dougbot/client";
import { formatShortDate, toYmd } from "@dougbot/client/lib/format";
import { LOCALE_CODES } from "@dougbot/i18n/locale";
import { act, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { createFakeApi, ORG_ID, seedState } from "./fake-api";
import { BETA_ID, GAMA_ID, withDougCentral } from "./fake-doug-central";
import { pick } from "./new-agent-flow";
import { renderApp, screen, settle, showIn } from "./render";

afterEach(() => {
  cleanup();
  sessionStorage.clear();
});

const click = (el: Element) => act(async () => fireEvent.click(el));
const type = (el: Element, value: string) => act(async () => fireEvent.change(el, { target: { value } }));
const button = (name: string | RegExp) => screen().getByRole("button", { name });
const box = (name: RegExp) => screen().getByRole("checkbox", { name });
const question = () => screen().getByRole("textbox", { name: "O que você quer decidir?" });
const start = () => button("Consultar conselho");
const share = () => box(/Permitir que as IAs/);
const switchTo = async (name: string) => {
  await click(screen().getByRole("radio", { name }));
  await settle();
};

function member(orgId: string, agentId: string, name: string, model = "Sonnet"): CouncilMember {
  return { orgId, agentId, name, model, role: "Design" };
}

const rosa = member(ORG_ID, "a", "ROSA");
const joao = member(ORG_ID, "b", "João");
const iga = member(BETA_ID, "a", "Iga", "Gemini");
const dina = member(GAMA_ID, "d", "Dina");
const other = member("other-account", "a", "Outra conta");

function report(status: CentralCouncil["status"], participants = [rosa, iga]): CentralCouncil {
  return {
    id: status,
    status,
    createdAt: new Date().toISOString(),
    question: "Como organizar a entrega?",
    members: participants.map((m) => ({ ...m, answer: null, revision: null })),
    conclusion: null,
    agreement: null,
    disagreement: null,
  };
}

function fixture() {
  const state = seedState();
  const api = createFakeApi(state);
  withDougCentral(api, state);
  const day: DougCentralDay = { tasks: [], events: [], unavailable: [] };
  const board: CouncilBoard = { councils: [], candidates: [rosa, joao, iga, dina, other] };
  const days: string[][] = [];
  const completed: DougCentralTaskRef[] = [];
  const asked: StartCouncil[] = [];
  const cancelled: string[] = [];
  api.dougCentralDay = {
    read: async (from, to) => {
      days.push([from, to]);
      return structuredClone(day);
    },
    completeTask: async (input) => {
      completed.push(input);
      day.tasks = day.tasks.filter((task) => task.id !== input.id || task.orgId !== input.orgId);
      return input;
    },
  };
  api.dougCouncil = {
    read: async () => structuredClone(board),
    start: async (input) => {
      asked.push(input);
      const participants = input.members.map((seat) => {
        const match = board.candidates.find((m) => m.agentId === seat.agentId && m.orgId === seat.orgId);
        if (!match) throw new Error("unknown seat");
        return match;
      });
      const next = { ...report("queued", participants), question: input.question };
      board.councils.unshift(next);
      return next;
    },
    cancel: async (id) => {
      cancelled.push(id);
      const current = board.councils.find((c) => c.id === id);
      if (!current) throw new Error("unknown consultation");
      current.status = "cancelled";
      return structuredClone(current);
    },
  };
  return {
    api,
    dayApi: api.dougCentralDay,
    councilApi: api.dougCouncil,
    day,
    board,
    days,
    completed,
    asked,
    cancelled,
  };
}

function task(orgId: string, number: number, title: string, dueDate: string | null = null): DougCentralDayTask {
  return { orgId, id: `task-${number}`, number, title, status: "todo", priority: "normal", dueDate, canComplete: true };
}

describe("Doug Central · My day", () => {
  test("opens at local midnight, navigates dates, and scopes tasks, events, conflicts and failures together", async () => {
    const { api, day, days } = fixture();
    const now = new Date();
    const at = (offset: number, hour = 0) => new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset, hour);
    const iso = (offset: number, hour = 0) => at(offset, hour).toISOString();
    day.tasks = [
      { ...task(ORG_ID, 1, "Validar layout", toYmd(at(-1))), priority: "high", status: "in_review" },
      task(BETA_ID, 1, "Preparar orçamento", toYmd(now)),
      task(BETA_ID, 2, "Enviar ata", toYmd(at(2))),
      task(ORG_ID, 3, "Pesquisar fornecedores"),
      task(other.orgId, 4, "Tarefa de fora"),
    ];
    const meeting = {
      orgId: ORG_ID,
      id: "call",
      title: "Reunião de vendas",
      start: iso(0, 9),
      end: iso(0, 11),
      allDay: false,
    };
    day.events = [
      { ...meeting, id: "betacall", title: "Reunião de criação", orgId: BETA_ID, start: iso(0, 10) },
      { ...meeting, id: "all", title: "Conferência", start: iso(0), end: iso(1), allDay: true },
      { ...meeting, id: "next", title: "Revisão", start: iso(0, 11), end: iso(0, 12) },
      meeting,
      { ...meeting, orgId: other.orgId, title: "Evento de fora" },
    ];
    day.unavailable = [GAMA_ID, other.orgId];
    const { router } = await renderApp("/central", { api });
    expect(days).toHaveLength(0);
    await switchTo("Meu dia");
    await waitFor(() => expect(screen().getByText("Dia inteiro")).toBeTruthy());
    expect(router.state.location.search).toEqual({ view: "day" });
    expect(days[0]).toEqual([iso(0), iso(1)]);
    const agenda = within(screen().getByRole("region", { name: "Agenda" }));
    expect(agenda.getAllByRole("link").map((el) => el.querySelector("strong")?.textContent)).toEqual([
      "Conferência",
      "Reunião de vendas",
      "Reunião de criação",
      "Revisão",
    ]);
    expect(agenda.getByRole("link", { name: /Reunião de vendas/ }).getAttribute("href")).toContain(
      `/org/${ORG_ID}/calendar?open=call`,
    );
    expect(agenda.getByText("09:00")).toBeTruthy();
    expect(agenda.getAllByText("Conflito de horário")).toHaveLength(2);
    expect(screen().getByText(/lista pode estar incompleta/).textContent).toContain("Gama");
    for (const name of ["Atrasadas", "Hoje", "Próximas", "Sem data"])
      expect(screen().getByRole("heading", { name })).toBeTruthy();
    expect(screen().getByText("Em revisão")).toBeTruthy();
    expect(screen().getByText("Prioridade alta")).toBeTruthy();
    expect(
      screen().getByText(formatShortDate("pt-BR", iso(-1, 12), at(-1).getFullYear() !== now.getFullYear())),
    ).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/de fora|other-account/);
    await pick(screen().getByRole("combobox", { name: "Filtrar por workspace" }), "Acme");
    expect(screen().queryByText("Conflito de horário")).toBeNull();
    expect(screen().queryByText(/lista pode estar incompleta|Reunião de criação|Preparar orçamento/)).toBeNull();
    await click(button("Próximo dia"));
    await waitFor(() => expect(days.at(-1)).toEqual([iso(1), iso(2)]));
    await click(button("Hoje"));
    await click(button("Dia anterior"));
    await waitFor(() => expect(days.at(-1)).toEqual([iso(-1), iso(0)]));
    expect(screen().getByRole("combobox", { name: "Filtrar por workspace" }).textContent).toContain("Acme");
  });

  test("My day joins both priority labels using each language's own spacing", async () => {
    const { api, day } = fixture();
    day.tasks = [
      { ...task(ORG_ID, 1, "Conferir agenda"), priority: "high" },
      { ...task(ORG_ID, 2, "Revisar pauta"), priority: "low" },
      task(ORG_ID, 3, "Enviar ata"),
    ];
    const { services } = await renderApp("/central?view=day", { api });
    await waitFor(() => screen().getByText("Prioridade alta"));
    for (const locale of LOCALE_CODES) {
      await showIn(services, locale);
      const { t } = services.i18n;
      const label = (level: "high" | "low" | "normal") =>
        t("common.joinSentences", {
          a: t("issues.form.priority"),
          b: t(`issues.priorityLower.${level}`),
        });
      expect(screen().getByText(label("high"))).toBeTruthy();
      expect(screen().getByText(label("low"))).toBeTruthy();
      expect(screen().queryByText(label("normal"))).toBeNull();
    }
  }, 20_000);

  test("a failed completion leaves the task available, a success only removes that workspace's copy", async () => {
    const { api, day, dayApi, completed } = fixture();
    day.tasks = [task(ORG_ID, 9, "Ligar"), { ...task(BETA_ID, 9, "Apenas ler"), canComplete: false }];
    const complete = dayApi.completeTask;
    dayApi.completeTask = async () => {
      throw new Error("private error");
    };
    await renderApp("/central?view=day", { api });
    const check = () => box(/Concluir Ligar/);
    await waitFor(check);
    expect(box(/Concluir Apenas ler/).hasAttribute("disabled")).toBe(true);
    expect(
      screen()
        .getByRole("link", { name: /Apenas ler/ })
        .getAttribute("href"),
    ).toBe(`/org/${BETA_ID}/issues/9`);
    await click(check());
    await waitFor(() => expect(screen().getByText("Não foi possível concluir a tarefa.")).toBeTruthy());
    const filter = () => screen().getByRole("combobox", { name: "Filtrar por workspace" });
    await pick(filter(), "Acme");
    let finish = () => {};
    dayApi.completeTask = async (input) => {
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
      return complete(input);
    };
    await click(check());
    await waitFor(() =>
      expect(screen().getByRole("link", { name: /Ligar/ }).closest("li")?.getAttribute("aria-busy")).toBe("true"),
    );
    await act(async () => finish());
    await waitFor(() => screen().getByText("Você está em dia com suas tarefas."));
    expect(completed).toEqual([{ orgId: ORG_ID, id: "task-9" }]);
    expect(screen().getByText("Tarefa concluída")).toBeTruthy();
    await pick(filter(), "Todos os workspaces");
    expect(screen().queryByRole("link", { name: /Ligar/ })).toBeNull();
    expect(box(/Apenas ler/)).toBeTruthy();
  });

  test("a slow or incomplete day cannot claim there is nothing to do", async () => {
    const { api, day, dayApi } = fixture();
    let fail: (reason: Error) => void = () => {};
    const read = dayApi.read;
    dayApi.read = () =>
      new Promise((_resolve, reject) => {
        fail = reject;
      });
    await renderApp("/central?view=day", { api });
    await waitFor(() => expect(screen().getByRole("region", { name: "Meu dia" })).toBeTruthy());
    const empty = () => screen().queryByText(/Você está em dia com suas tarefas/);
    expect(empty()).toBeNull();
    await act(async () => fail(new Error("network")));
    await waitFor(() => button("Tentar de novo"));
    day.unavailable = [ORG_ID];
    dayApi.read = read;
    await click(button("Tentar de novo"));
    await waitFor(() => screen().getByText(/lista pode estar incompleta/));
    expect(empty()).toBeNull();
    day.unavailable = [];
    await click(button("Tentar de novo"));
    await waitFor(() => expect(empty()).toBeTruthy());
    expect(screen().getByText("Nenhum compromisso para este dia.")).toBeTruthy();
  });
});

describe("Doug Central · Council", () => {
  test("arrow keys move between tools without losing the overview draft or fetching a hidden board", async () => {
    const { api, councilApi } = fixture();
    let reads = 0;
    const read = councilApi.read;
    councilApi.read = () => {
      reads++;
      return read();
    };
    await renderApp("/central", { api });
    const command = () => screen().getByRole("textbox", { name: "Mensagem para os Dougs" }) as HTMLTextAreaElement;
    await waitFor(command);
    await type(command(), "Rascunho");
    const arrow = async (name: string, key: string) => {
      await act(async () => fireEvent.keyDown(screen().getByRole("radio", { name }), { key }));
      await settle();
    };
    await arrow("Geral", "ArrowRight");
    expect(screen().getByRole("region", { name: "Meu dia" })).toBeTruthy();
    expect(reads).toBe(0);
    await arrow("Meu dia", "ArrowRight");
    await waitFor(question);
    expect(reads).toBe(1);
    await arrow("Conselho", "ArrowRight");
    expect(command().value).toBe("Rascunho");
  });

  test("order defines the moderator, sharing needs fresh consent and only that consultation can be stopped", async () => {
    const { api, asked, cancelled } = fixture();
    await renderApp("/central?view=council", { api });
    await waitFor(question);
    expect(screen().queryByText(/Outra conta/)).toBeNull();
    expect(screen().queryByRole("textbox", { name: "Mensagem para os Dougs" })).toBeNull();
    await type(question(), "  Antecipamos a entrega?  ");
    await click(box(/Iga.*Beta.*Gemini/));
    expect(start().hasAttribute("disabled")).toBe(true);
    expect(box(/Iga.*Relator/).getAttribute("aria-checked")).toBe("true");
    await click(box(/Rosa.*Acme/));
    expect(share().getAttribute("aria-checked")).toBe("false");
    expect(start().hasAttribute("disabled")).toBe(true);
    await click(share());
    expect(start().hasAttribute("disabled")).toBe(false);
    await click(box(/João/));
    expect(box(/Dina/).hasAttribute("disabled")).toBe(true);
    expect(share().getAttribute("aria-checked")).toBe("false");
    await click(share());
    await click(box(/João/));
    expect(share().getAttribute("aria-checked")).toBe("false");
    await click(share());
    await type(question(), "  Adiantamos o lançamento?  ");
    expect(share().getAttribute("aria-checked")).toBe("false");
    expect(asked).toHaveLength(0);
    await click(share());
    await click(start());
    await waitFor(() => screen().getByText("Na fila"));
    expect(asked).toEqual([
      {
        question: "Adiantamos o lançamento?",
        members: [
          { orgId: BETA_ID, agentId: "a", model: iga.model },
          { orgId: ORG_ID, agentId: "a", model: rosa.model },
        ],
        shareOpinions: true,
      },
    ]);
    expect(screen().queryByRole("button", { name: "Consultar conselho" })).toBeNull();
    await switchTo("Geral");
    await switchTo("Conselho");
    await click(button("Parar consulta"));
    await waitFor(() => screen().getByText("Cancelado"));
    expect(cancelled).toEqual(["queued"]);
    expect((question() as HTMLTextAreaElement).value).toBe("");
  });

  test("the account keeps the draft across views, enforces 2000 characters and sends a same-workspace question without sharing", async () => {
    const { api, asked, councilApi } = fixture();
    await renderApp("/central", { api });
    await switchTo("Conselho");
    await waitFor(question);
    await click(box(/Rosa/));
    await click(box(/João/));
    expect(screen().queryByRole("checkbox", { name: /Permitir/ })).toBeNull();
    await type(question(), "   ");
    expect(start().hasAttribute("disabled")).toBe(true);
    const long = "Q".repeat(2000);
    await type(question(), `${long}X`);
    expect(question().getAttribute("aria-invalid")).toBe("true");
    expect(start().hasAttribute("disabled")).toBe(true);
    await type(question(), long);
    await switchTo("Meu dia");
    await switchTo("Conselho");
    expect((question() as HTMLTextAreaElement).value).toBe(long);
    expect(start().hasAttribute("disabled")).toBe(false);
    const startReal = councilApi.start;
    councilApi.start = async () => {
      throw new Error("private provider error");
    };
    await click(start());
    await waitFor(() => screen().getByText(/Não foi possível iniciar a consulta/));
    expect((question() as HTMLTextAreaElement).value).toBe(long);
    councilApi.start = startReal;
    await click(start());
    await waitFor(() => screen().getByText("Na fila"));
    expect(asked[0]?.shareOpinions).toBe(false);
    expect(asked[0]?.question).toHaveLength(2000);
  });

  test("live progress, failed cancellation and partial report with anonymous discussion shown as inert text", async () => {
    const { api, board, councilApi } = fixture();
    const current = report("running");
    const markup = "<img src=x onerror=alert(1)>";
    current.members[0] = { ...rosa, answer: markup, revision: null };
    board.councils.push(
      current,
      { ...report("done", [rosa, other]), question: "Pergunta de outra conta", conclusion: "Sigilo" },
      { ...report("done"), id: "older", question: "Anterior", conclusion: "Resposta anterior" },
    );
    councilApi.cancel = async () => {
      throw new Error("private failure");
    };
    const { services } = await renderApp("/central?view=council", { api });
    await waitFor(() => screen().getByText("Consultando em segundo plano"));
    expect(document.body.textContent).not.toMatch(/Pergunta de outra conta|Sigilo/);
    expect(screen().getByText("Aguardando parecer")).toBeTruthy();
    expect(screen().getByText(markup).querySelector("img")).toBeNull();
    expect(button(/Pareceres.*1\/2/).getAttribute("aria-expanded")).toBe("true");
    await click(button("Parar consulta"));
    await waitFor(() => screen().getByText("Não foi possível parar a consulta."));
    current.status = "partial";
    current.agreement = "Precisamos revisar.";
    current.disagreement = "Sobre o custo.";
    current.conclusion = "Vamos testar primeiro.";
    current.members[0] = { ...rosa, answer: markup, revision: "Após a conversa." };
    await act(async () => services.queryClient.invalidateQueries({ queryKey: ["doug-central"] }));
    await waitFor(() => screen().getByText("Resultado parcial"));
    expect(screen().queryByRole("button", { name: "Parar consulta" })).toBeNull();
    for (const text of [current.agreement, current.disagreement, current.conclusion])
      expect(screen().getByText(text)).toBeTruthy();
    const opinions = button(/Pareceres.*1\/2/);
    expect(opinions.getAttribute("aria-expanded")).toBe("false");
    await click(opinions);
    expect(opinions.getAttribute("aria-expanded")).toBe("true");
    expect(screen().getByText("Após o debate")).toBeTruthy();
    expect(screen().getByText("Após a conversa.")).toBeTruthy();
    expect(screen().getAllByText("Sem resposta").length).toBeGreaterThan(0);
    await click(button(/Anterior/));
    expect(button(/Anterior/).getAttribute("aria-expanded")).toBe("true");
  });

  test("a failed read can be retried and an incomplete local roster still shows past results", async () => {
    const { api, board, councilApi } = fixture();
    board.candidates = [rosa, other];
    board.councils = [report("failed")];
    const read = councilApi.read;
    councilApi.read = async () => {
      throw new Error("private failure");
    };
    await renderApp("/central?view=council", { api });
    await waitFor(() => button("Tentar de novo"));
    councilApi.read = read;
    await click(button("Tentar de novo"));
    await waitFor(() => screen().getByText(/pelo menos dois agentes/));
    expect(screen().getByText("Sem respostas")).toBeTruthy();
    expect(screen().queryByRole("button", { name: "Consultar conselho" })).toBeNull();
  });

  test("a long directory is searchable by model, name and workspace, without concealing recipients", async () => {
    const { api, board, day } = fixture();
    const huge = "Longo".repeat(45);
    board.candidates.push(
      ...Array.from({ length: 28 }, (_, i) => member(BETA_ID, `m${i}`, `Agente ${i} ${huge}`, huge)),
    );
    day.tasks.push(...Array.from({ length: 31 }, (_, i) => task(BETA_ID, i + 1, huge)));
    day.events.push({
      orgId: ORG_ID,
      id: "event",
      title: huge,
      start: new Date().toISOString(),
      end: new Date(Date.now() + 120_000).toISOString(),
      allDay: false,
    });
    const { services } = await renderApp("/central?view=council", { api });
    await waitFor(question);
    await click(box(/Rosa/));
    const search = screen().getByLabelText("Buscar agentes");
    await type(search, "comunicacao Gemini iga");
    expect(box(/Rosa/).getAttribute("aria-checked")).toBe("true");
    expect(screen().getAllByRole("checkbox")).toHaveLength(2);
    await click(box(/Iga/));
    await click(share());
    board.candidates = board.candidates.filter((m) => m.name !== iga.name);
    await act(async () => services.queryClient.invalidateQueries({ queryKey: ["doug-central"] }));
    await waitFor(() => expect(screen().queryByRole("checkbox", { name: /Permitir/ })).toBeNull());
    await type(search, "");
    await click(box(/Dina/));
    expect(share().getAttribute("aria-checked")).toBe("false");
    await switchTo("Meu dia");
    await waitFor(() => expect(screen().getAllByRole("checkbox")).toHaveLength(31));
    await showIn(services, "de");
    expect(screen().getAllByRole("radio")).toHaveLength(3);
  });
});
