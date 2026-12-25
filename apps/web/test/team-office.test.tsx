import { afterEach, expect, spyOn, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { type Agent, keys, type ManagedTask } from "@dougbot/client";
import { elapsed, remaining, taskStatus } from "@dougbot/client/lib/team-office";
import { act, cleanup, fireEvent, within } from "@testing-library/react";
import { ADA_ID, ATLAS_ID, createFakeApi, ENG_ID, fakeBrowserOf, ORG_ID, seedState, withRightHand } from "./fake-api";
import { FakeSocket } from "./fake-socket";
import { renderApp, screen, settle } from "./render";

const native = globalThis.IntersectionObserver;
afterEach(() => {
  cleanup();
  localStorage.clear();
  globalThis.IntersectionObserver = native;
});

const time = (min: number) => new Date(Date.now() + min * 60_000).toISOString();
const task = (over: Partial<ManagedTask> = {}): ManagedTask => ({
  runId: "report",
  agentId: ADA_ID,
  channelId: ENG_ID,
  channelName: "eng",
  channelKind: "channel",
  threadId: null,
  label: "Conferir métricas de conversão",
  status: "running",
  startedAt: time(-12),
  createdAt: time(-13),
  estimateAt: time(6),
  background: false,
  routine: null,
  plan: { done: 3, total: 5 },
  requester: null,
  brain: "model",
  machine: null,
  steps: 2,
  canStop: false,
  pendingMessageIds: [],
  now: {
    tool: "browser_do",
    detail: "Comparando os resultados",
    connector: null,
    service: null,
    serviceIcon: null,
    at: time(-1),
  },
  ...over,
});
const salesId = "00000000-0000-4000-8000-0000000000b7";
function office() {
  const state = withRightHand(
    seedState({
      taskManager: {
        tasks: [
          task(),
          task({
            agentId: ATLAS_ID,
            runId: "api",
            label: "Validar a nova API de pagamentos",
            estimateAt: null,
            plan: null,
            brain: "codex",
            now: {
              tool: "shell",
              detail: "bun test payments",
              connector: null,
              service: null,
              serviceIcon: null,
              at: time(-1),
            },
          }),
          task({
            agentId: salesId,
            runId: "sales",
            label: "Enviar proposta comercial",
            status: "waiting_approval",
            plan: null,
            now: null,
            work: { state: "you", card: "sales-card", since: time(-3) },
          }),
        ],
        ended: [],
        activity: {
          [ADA_ID]: [0, 1, 1, 5, 4, 0, 2, 3, 6, 9, 7, 5, 2, 1, 4, 3, 1, 1, 1, 1, 3, 6, 7, 3, 1, 5, 6, 2, 4, 7],
          [ATLAS_ID]: [0, 2, 4, 0, 0, 1, 9, 0, 1, 4, 3, 6, 1, 2, 4, 5, 0, 7, 3, 2, 4, 2, 1, 2, 8, 7, 12, 9, 1, 4],
        },
      },
      taskSteps: {
        report: {
          run: { createdAt: time(-12), finishedAt: null },
          steps: [
            {
              seq: 1,
              kind: "tool_call",
              data: { name: "browser_do", toolUseId: "u1", detail: "Painel de aquisição" },
              createdAt: time(-8),
            },
            { seq: 2, kind: "tool_result", data: { toolUseId: "u1", content: "Abriu a página." }, createdAt: time(-7) },
            { seq: 3, kind: "tool_call", data: { name: "list_issues", toolUseId: "u2" }, createdAt: time(-1) },
          ],
        },
      },
    }),
  );
  const ada = state.agents.find((a) => a.id === ADA_ID) as Agent;
  ada.role = "Dados";
  state.agents.push({ ...ada, id: salesId, handle: "bia", name: "Bia", role: "Comercial" });
  return state;
}
const path = `/org/${ORG_ID}/team?view=office`;
const click = async (el: Element) => {
  await act(async () => fireEvent.click(el));
  await settle(4);
};
const desks = () => within(document.querySelector(".office") as HTMLElement);
const panel = () => within(document.querySelector(".office-panel") as HTMLElement);

test("Equipe › Escritório shows the work, searches tasks without accents and filters the compact list", async () => {
  await renderApp(path, { api: createFakeApi(office()) });
  await settle(8);
  expect(desks().getByText("Sem previsão")).toBeTruthy();
  expect(desks().getByText(/Restam ≈ 6 min/)).toBeTruthy();
  expect(desks().getByText("Bia")).toBeTruthy();
  expect(desks().getAllByText("Livre").length).toBeGreaterThan(0);
  expect(document.querySelectorAll(".office-monitor")).toHaveLength(2);
  await click(desks().getByRole("radio", { name: "Lista compacta" }));
  expect(document.querySelectorAll(".office-monitor")).toHaveLength(0);
  await click(desks().getByRole("radio", { name: /Em espera/ }));
  expect(desks().getAllByRole("article")).toHaveLength(1);
  await act(async () =>
    fireEvent.change(desks().getByLabelText("Buscar agente ou tarefa"), { target: { value: "metricas" } }),
  );
  expect(desks().getByText("Nenhum agente encontrado")).toBeTruthy();
  await click(desks().getByRole("radio", { name: /Todos/ }));
  expect(desks().getAllByRole("article")).toHaveLength(1);
  expect(desks().getByText("Ada")).toBeTruthy();
});

test("only the chosen run loads steps, with plan, navigation and review at the card", async () => {
  const state = office();
  await renderApp(path, { api: createFakeApi(state) });
  await settle(8);
  const runs = () => state.calls.filter((c) => c.method === "working.taskSteps").map((c) => c.args[1]);
  expect(runs()).toEqual([]);
  await click(desks().getByText("Conferir métricas de conversão"));
  expect(runs()).toEqual(["report"]);
  expect(panel().getByText("3 de 5 etapas")).toBeTruthy();
  expect(panel().getByText("Execução")).toBeTruthy();
  await click(panel().getByLabelText("Próximo agente"));
  expect(panel().getByText("Atlas")).toBeTruthy();
  await click(panel().getByLabelText("Próximo agente"));
  expect(panel().getByText("Revisar pedido")).toBeTruthy();
  await click(panel().getByLabelText("Agente anterior"));
  expect(panel().getByText("Atlas")).toBeTruthy();
  await click(panel().getByLabelText("Fechar"));
  expect(document.querySelector(".office-panel")).toBeNull();
});

test("switches between concurrent runs and opens a pending decision at its exact card", async () => {
  const state = office();
  state.taskManager?.tasks.push(
    task({
      runId: "ask",
      label: "Publicar relatório",
      status: "waiting_approval",
      work: { state: "you", card: "approval-card", since: time(-3) },
    }),
  );
  const { router } = await renderApp(path, { api: createFakeApi(state) });
  await settle(8);
  await click(desks().getByText("Conferir métricas de conversão"));
  const field = panel().getByRole("combobox", { name: "Tarefa em foco" });
  field.focus();
  await act(async () => fireEvent.keyDown(field, { key: "Enter" }));
  await click(screen().getByRole("option", { name: /Publicar relatório/ }));
  expect(panel().getByRole("heading", { name: "Publicar relatório" })).toBeTruthy();
  expect(state.calls.filter((c) => c.method === "working.taskSteps").at(-1)?.args[1]).toBe("ask");
  await click(panel().getByText("Revisar pedido"));
  expect(router.state.location.pathname).toBe(`/org/${ORG_ID}/c/${ENG_ID}`);
  expect(router.state.location.search).toMatchObject({ m: "approval-card" });
});

test("a finished run keeps its final steps open and discards its ETA, even before presence catches up", async () => {
  const state = office();
  state.agentStatuses = [
    {
      agentId: ADA_ID,
      presence: "busy",
      working: true,
      status: null,
      activeAt: time(0),
      work: {
        runId: "report",
        state: "working",
        since: time(-12),
        ask: null,
        channelId: ENG_ID,
        channelKind: "channel",
        channelName: "eng",
        threadId: null,
        messageId: null,
        forAgentId: null,
        routine: false,
        count: 1,
      },
    },
  ];
  const { services } = await renderApp(path, { api: createFakeApi(state) });
  await settle(8);
  await click(desks().getByText("Conferir métricas de conversão"));
  state.taskManager = {
    tasks: [],
    activity: {},
    ended: [{ ...task(), status: "done", finishedAt: time(0), stoppedBy: null }],
  };
  await act(async () => {
    await services.queryClient.invalidateQueries({ queryKey: keys.taskManager(ORG_ID) });
  });
  await settle(5);
  expect(panel().getByText("Livre")).toBeTruthy();
  expect(panel().queryByText(/Restam/)).toBeNull();
  expect(panel().getByText(/Última tarefa/)).toBeTruthy();
  expect(state.calls.filter((c) => c.method === "working.taskSteps").length).toBeGreaterThan(1);
});

test("a private desk exposes only a count and cannot load steps or a picture", async () => {
  const state = office();
  state.taskManager = {
    tasks: [],
    hidden: { byAgent: { [ADA_ID]: 1 }, working: 1, total: 1 },
    activity: {},
    ended: [{ ...task(), status: "done", finishedAt: time(-2), stoppedBy: null }],
  };
  await renderApp(path, { api: createFakeApi(state) });
  await settle(8);
  await click(desks().getByText("1 trabalho que você não vê"));
  expect(panel().getByText("Privado")).toBeTruthy();
  expect(screen().queryByText("Conferir métricas de conversão")).toBeNull();
  expect(state.calls.filter((c) => ["working.taskSteps", "desktop.picture"].includes(c.method))).toHaveLength(0);
});

test("the mosaic asks only for visible, authorized running screens, without waking them", async () => {
  const state = office();
  const api = createFakeApi(state);
  const fake = fakeBrowserOf.get(api);
  if (!fake) throw new Error("Missing browser fixture");
  for (const id of [ADA_ID, ATLAS_ID]) fake.desktops.set(id, { available: true, reason: null, running: true });
  fake.forbidden.add(ATLAS_ID);
  const status = spyOn(api.desktop, "status");
  const focus = spyOn(document, "hasFocus").mockReturnValue(true);
  const intersect: ((visible: boolean) => void)[] = [];
  globalThis.IntersectionObserver = class {
    constructor(private callback: IntersectionObserverCallback) {}
    observe(el: Element) {
      if (el.matches(".office-monitor"))
        intersect.push((visible) =>
          this.callback(
            [{ isIntersecting: visible } as IntersectionObserverEntry],
            this as unknown as IntersectionObserver,
          ),
        );
    }
    disconnect() {}
    unobserve() {}
  } as unknown as typeof IntersectionObserver;
  try {
    const opened: string[] = [];
    await renderApp(path, {
      api,
      createSocket: (url) => {
        const socket = new FakeSocket(url);
        if (!url.includes("/api/desktop")) return socket;
        opened.push(url);
        const events = new EventTarget();
        return Object.assign(socket, { addEventListener: events.addEventListener.bind(events) });
      },
    });
    await settle(8);
    const pictures = () => state.calls.filter((c) => c.method === "desktop.picture");
    expect(pictures()).toHaveLength(0);
    await act(async () => {
      for (const show of intersect) show(true);
    });
    await settle(8);
    expect(status.mock.calls.some(([, id, , quiet]) => id === ADA_ID && quiet)).toBe(true);
    expect(pictures().map((c) => c.args[1])).toEqual([ADA_ID]);
    expect(desks().getAllByLabelText("Ver tela")).toHaveLength(1);
    await act(async () => {
      for (const show of intersect) show(false);
    });
    expect(desks().queryByLabelText("Ver tela")).toBeNull();
    await act(async () => {
      for (const show of intersect) show(true);
    });
    await settle(4);
    expect(opened).toHaveLength(0);
    await click(desks().getByLabelText("Ver tela"));
    expect(screen().getByRole("dialog")).toBeTruthy();
    expect(opened).toHaveLength(1);
    expect(opened[0]).toContain("mode=watch");
  } finally {
    focus.mockRestore();
    status.mockRestore();
  }
});

test("waits, queued turns and invalid or expired estimates never become made-up progress", () => {
  expect(taskStatus(task({ held: "computer_busy", status: "waiting_input" }))).toBe("queued");
  expect(remaining(task({ status: "waiting_approval" }), Date.now())).toBeNull();
  expect(remaining(task({ estimateAt: "invalid" }), Date.now())).toBeNull();
  expect(remaining(task({ estimateAt: time(-1) }), Date.now())).toBeLessThan(0);
  expect(elapsed(task({ startedAt: time(1) }), Date.now())).toBe(0);
});
