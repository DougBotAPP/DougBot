import { afterEach, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import type {
  WidgetAskResponse,
  WidgetBridgeApi,
  WidgetSnapshot,
  WidgetSurfaceState,
} from "../electron/shared/home-widgets";
import { WidgetSurface } from "../src/widget/WidgetSurface";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.();
});

function snapshot(): WidgetSnapshot {
  return {
    id: "w1",
    title: "Teste",
    titleText: "Teste",
    specRev: 1,
    manifestRev: 1,
    permissionRev: 1,
    status: "ok",
    failureCode: null,
    failureDetail: null,
    spec: {
      version: 1,
      title: "Teste",
      icon: "widgets",
      accent: "violet",
      skin: "agent",
      platforms: ["desktop"],
      kind: "local",
      template: "custom",
      stateSchema: {},
      actions: { ask: { kind: "ask", placeholder: "Pergunte" } },
      blocks: [{ type: "button", action: "ask", label: "Perguntar" }],
    } as unknown as WidgetSnapshot["spec"],
    data: {},
    stateSchema: {},
    state: {},
    stateRev: 0,
    summary: "",
    updatedAt: new Date().toISOString(),
    refreshAfter: new Date().toISOString(),
    answer: null,
    theme: "dark",
    permission: "granted",
    permissionRequired: false,
    locked: false,
    questionCount: 3,
    questionLimit: 30,
  };
}

function stateWithSnapshot(): WidgetSurfaceState {
  return {
    widgetId: "w1",
    orgId: "o1",
    server: "http://127.0.0.1:8487",
    title: "Teste",
    icon: "widgets",
    active: true,
    status: "ready",
    snapshot: snapshot(),
    state: {},
    stateRev: 0,
    queueCount: 0,
    syncing: false,
    offline: false,
    error: null,
    syncedAt: null,
    size: "m",
    theme: "dark",
    answer: null,
    questionCount: 3,
    questionLimit: 30,
  };
}

interface Harness {
  container: HTMLDivElement;
  calls: Array<{ cmd: string; args: Record<string, unknown> }>;
  setManagementResult: (value: Record<string, unknown>) => void;
  setAskResult: (value: WidgetAskResponse | Record<string, never>) => void;
}

async function renderSurface(): Promise<Harness> {
  let managementResult: Record<string, unknown> = { widget: {}, refreshed: true };
  let askResult: WidgetAskResponse | Record<string, never> = {
    answer: "Resposta",
    at: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    used: 4,
    limit: 30,
  };
  const calls: Array<{ cmd: string; args: Record<string, unknown> }> = [];
  const bridge: WidgetBridgeApi = {
    invoke: async (cmd, args = {}) => {
      calls.push({ cmd, args });
      if (cmd === "state") return stateWithSnapshot();
      if (cmd === "management") return managementResult;
      if (cmd === "ask") return askResult;
      return {};
    },
    onState: () => () => {},
  };
  (window as unknown as { __dougbotWidget?: WidgetBridgeApi }).__dougbotWidget = bridge;
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const unmount = async () => {
    await act(async () => root.unmount());
    container.remove();
    delete (window as unknown as { __dougbotWidget?: WidgetBridgeApi }).__dougbotWidget;
  };
  cleanups.push(unmount);
  await act(async () => {
    root.render((<WidgetSurface />) as ReactNode);
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 25));
  });
  return {
    container,
    calls,
    setManagementResult: (value) => {
      managementResult = value;
    },
    setAskResult: (value) => {
      askResult = value;
    },
  };
}

async function flush(ms = 20) {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

function buttonByText(container: ParentNode, text: string): HTMLButtonElement {
  const found = [...container.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
    (b.textContent ?? "").includes(text),
  );
  if (!found) throw new Error(`button not found: ${text}`);
  return found;
}

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

function noticeText(container: ParentNode): string {
  const warns = [...container.querySelectorAll(".w-alert--warn .w-alert__txt span")];
  return warns.map((node) => node.textContent ?? "").join(" | ");
}

test("floating refresh shows the API result notice and closes the management panel", async () => {
  const view = await renderSurface();
  const menu = view.container.querySelector<HTMLButtonElement>('button[aria-label="Gerir widget"]');
  expect(menu).toBeTruthy();
  await act(async () => menu?.click());
  await act(async () => buttonByText(view.container, "Atualizar").click());
  await flush();

  expect(view.calls.some((c) => c.cmd === "management" && c.args.action === "refresh")).toBe(true);
  expect(view.container.querySelector(".manage__title")).toBeNull();
  expect(noticeText(view.container)).toContain("Widget atualizado");

  await flush();
  view.setManagementResult({ widget: {}, refreshed: false });
  await act(async () => menu?.click());
  await act(async () => buttonByText(view.container, "Atualizar").click());
  await flush();
  expect(noticeText(view.container)).toContain("Atualização solicitada");
});

test("ask toast shows used and daily limit, with fallback when the response has no numbers", async () => {
  const view = await renderSurface();
  await act(async () => buttonByText(view.container, "Perguntar ao DougBot").click());
  const input = view.container.querySelector<HTMLInputElement>('input[aria-label="Pergunta para o DougBot"]');
  expect(input).toBeTruthy();
  await act(async () => {
    if (input) setInputValue(input, "Quantos pedidos?");
  });
  const form = view.container.querySelector<HTMLFormElement>("form.widget-form");
  expect(form).toBeTruthy();
  await act(async () => {
    form?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  await flush();

  expect(view.calls.some((c) => c.cmd === "ask" && c.args.question === "Quantos pedidos?")).toBe(true);
  expect(noticeText(view.container)).toContain("Pergunta respondida · 4 de 30 hoje");

  await flush();
  view.setAskResult({});
  await act(async () => buttonByText(view.container, "Perguntar ao DougBot").click());
  const input2 = view.container.querySelector<HTMLInputElement>('input[aria-label="Pergunta para o DougBot"]');
  await act(async () => {
    if (input2) setInputValue(input2, "Outra pergunta");
  });
  const form2 = view.container.querySelector<HTMLFormElement>("form.widget-form");
  await act(async () => {
    form2?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  await flush();
  expect(noticeText(view.container)).toContain("Pergunta respondida");
  expect(noticeText(view.container)).not.toContain("de 30 hoje");
});

test("contagem and reuniao widgets render hoisted pt-BR dates and stop ticking once elapsed", async () => {
  const mkState = (template: string, data: Record<string, unknown>, size: WidgetSurfaceState["size"] = "m") => ({
    ...stateWithSnapshot(),
    size,
    snapshot: {
      ...snapshot(),
      spec: { ...snapshot().spec, template } as unknown as WidgetSnapshot["spec"],
      data,
    },
  });

  const renderWith = async (initial: WidgetSurfaceState) => {
    const bridge: WidgetBridgeApi = {
      invoke: async (cmd) => (cmd === "state" ? initial : {}),
      onState: () => () => {},
    };
    (window as unknown as { __dougbotWidget?: WidgetBridgeApi }).__dougbotWidget = bridge;
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);
    cleanups.push(async () => {
      await act(async () => root.unmount());
      container.remove();
      delete (window as unknown as { __dougbotWidget?: WidgetBridgeApi }).__dougbotWidget;
    });
    await act(async () => {
      root.render((<WidgetSurface />) as ReactNode);
    });
    await flush();
    return container;
  };

  // contagem renders long & short pt-BR dates using hoisted Intl.DateTimeFormat
  const targetIso = new Date(Date.now() + 5 * 86_400_000 + 3600_000).toISOString();
  const c1 = await renderWith(mkState("contagem", { targetDate: targetIso }, "m"));
  expect(c1.textContent).toContain("dias");
  expect(c1.textContent).toContain("para");

  const c2 = await renderWith(mkState("contagem", { targetDate: targetIso }, "p"));
  expect(c2.textContent).toContain("dias ·");

  // reuniao > 24h away shows `when` (not countdown); < 24h shows `Em ...`; past shows `when`
  const far = await renderWith(
    mkState("reuniao", { when: "Amanhã 14:00", startsAt: new Date(Date.now() + 30 * 3600_000).toISOString() }),
  );
  expect(far.textContent).toContain("Amanhã 14:00");

  const soon = await renderWith(
    mkState("reuniao", { when: "Agora", startsAt: new Date(Date.now() + 125_000).toISOString() }),
  );
  expect(soon.textContent).toMatch(/Em 2:0\d/);

  const past = await renderWith(
    mkState("reuniao", { when: "Em andamento", startsAt: new Date(Date.now() - 5_000).toISOString() }),
  );
  expect(past.textContent).toContain("Em andamento");
});
