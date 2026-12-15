import { afterAll, beforeAll, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

/**
 * Regression for Douggy Widgets consent targeting: with two widgets sharing one connector, inline and background
 * Allow/Deny must act on the widget of that conversation/message, never on the first widget of the connector.
 */
const APP = readFileSync(join(import.meta.dir, "../public/douggy-widgets/assets/app.js"), "utf8");
const ORG = "org1";
const CONNECTOR_AGENDA = {
  id: "agenda",
  app: "Agenda do trabalho",
  scope: "read",
  hosts: ["agenda.exemplo.com"],
  what: "Ler eventos do calendário.",
  cta: "Permitir leitura",
  allowTitle: "Permitir leitura da Agenda do trabalho?",
};
const CONNECTOR_PEDIDOS = {
  id: "pedidos",
  app: "Planilha de pedidos",
  scope: "read_write",
  hosts: ["planilha.exemplo.com"],
  what: "Ler pedidos.",
  cta: "Permitir leitura e alteração",
  allowTitle: "Permitir leitura e alteração da Planilha de pedidos?",
  bgTitle: "Deixar este widget usar o conector em segundo plano?",
  bgConnector: "Planilha de pedidos · só leitura",
  bgService: "planilha.exemplo.com",
  bgWarn: "Permita só se confiar neste widget.",
};

type View = Record<string, unknown> & { id: string; title: string; permission: string; spec: Record<string, unknown> };
const now = new Date().toISOString();
function widget(id: string, title: string, template: "reuniao" | "pedidos", permission = "pending"): View {
  const live = true;
  const connector = template === "reuniao" ? CONNECTOR_AGENDA : CONNECTOR_PEDIDOS;
  return {
    id,
    orgId: ORG,
    ownerUserId: "u1",
    title,
    name: title,
    icon: template === "reuniao" ? "calendar" : "table",
    prompt: "",
    spec: {
      version: 1,
      title,
      icon: template === "reuniao" ? "calendar" : "table",
      accent: "lime",
      platforms: ["ios", "android", "web"],
      kind: "live",
      template,
      skin: template === "reuniao" ? "paper" : "warn",
      example: true,
      connector,
      dataSchema: {},
      stateSchema: {},
      actions: {},
      blocks: [{ id: "t", type: "text", style: "title", text: title }],
    },
    specRev: 1,
    rev: 1,
    manifest: { uses: [{ connectorId: connector.id, scope: connector.scope }], ai: false, actions: [] },
    data: template === "reuniao" ? { eventTitle: "Revisão", when: "Hoje · 15:00" } : { items: [] },
    summary: "",
    sources: [],
    status: "needs_ai",
    failureCode: "permission",
    failureDetail: "Permissão necessária",
    schedule: "hour",
    permission,
    permissionRev: 1,
    permissionRequired: true,
    pending: null,
    example: live,
    state: {},
    stateRev: 1,
    questionCount: 0,
    questionLimit: 30,
    answer: null,
    history: [{ rev: 1, at: now, note: "Criado" }],
    installations: [],
    routine: {
      schedule: "hour",
      nextRunAt: now,
      pausedReason: null,
      lastRunAt: null,
      lastStatus: null,
      lastFailureCode: null,
    },
    createdAt: now,
    updatedAt: now,
  };
}

function localAgua(): View {
  return {
    id: "agua",
    orgId: ORG,
    ownerUserId: "u1",
    title: "Contador de água",
    name: "Contador de água",
    icon: "counter",
    prompt: "",
    spec: {
      version: 1,
      title: "Contador de água",
      icon: "counter",
      accent: "blue",
      platforms: ["ios", "android", "web"],
      kind: "local",
      template: "agua",
      skin: "paper",
      example: true,
      connector: null,
      stateSchema: {
        agua: { type: "counter", initial: 3, min: 0, max: 20, label: "Copos hoje" },
        goal: { type: "counter", initial: 8, min: 1, max: 16, label: "Meta" },
      },
      actions: {
        drink: { kind: "state", label: "Somar um copo", ops: [{ op: "inc", path: "agua", by: 1 }] },
      },
      blocks: [{ id: "t", type: "text", style: "title", text: "Contador de água" }],
    },
    specRev: 1,
    rev: 1,
    manifest: { uses: [], ai: false, actions: [] },
    data: {},
    summary: "",
    sources: [],
    status: "ok",
    failureCode: "",
    failureDetail: "",
    schedule: "manual",
    permission: "none",
    permissionRev: 0,
    permissionRequired: false,
    pending: null,
    example: true,
    state: { agua: 3, goal: 8 },
    stateRev: 1,
    questionCount: 0,
    questionLimit: 30,
    answer: null,
    history: [{ rev: 1, at: now, note: "Criado" }],
    installations: [],
    routine: null,
    createdAt: now,
    updatedAt: now,
  };
}

const originalFetch = globalThis.fetch;
let views: View[];
let stateFailures = 0;
let stateRetries = 0;
const calls: Array<{ method: string; url: string; body: unknown }> = [];
let appDocument: Document;

function response(status: number, body: unknown) {
  const raw = JSON.stringify(body);
  return {
    status,
    ok: status >= 200 && status < 300,
    text: async () => raw,
    json: async () => body,
  } as unknown as Response;
}

async function flushUntil(check: () => boolean, ms = 1000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("condition not met");
}

function click(el: Element | null) {
  if (!el) throw new Error("element not found");
  el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
}

beforeAll(async () => {
  document.body.innerHTML = '<div id="app"></div><div id="toast" class="toast" role="status"></div>';
  // happy-dom does not implement scrolling or layout; the app calls scrollTo and checks element rects for focus.
  (window as unknown as { scrollTo: () => void }).scrollTo = () => {};
  const anyEl = window.HTMLElement.prototype as unknown as {
    getClientRects: () => unknown[];
    getBoundingClientRect: () => unknown;
  };
  anyEl.getClientRects = () => [{}];
  anyEl.getBoundingClientRect = () => ({
    width: 100,
    height: 44,
    top: 0,
    left: 0,
    right: 100,
    bottom: 44,
    x: 0,
    y: 0,
    toJSON: () => ({}),
  });
  views = [
    widget("g-a", "Próxima reunião base", "reuniao"),
    widget("g-b", "Próxima reunião nova", "reuniao"),
    widget("p-a", "Pedidos base", "pedidos"),
    widget("p-b", "Pedidos novo", "pedidos"),
    localAgua(),
  ];
  const convs = {
    novo: { id: "novo", title: "Nova conversa", msgs: [], widgetId: null, pending: null, building: null },
    "c-reuniao": {
      id: "c-reuniao",
      title: "Próxima reunião nova",
      widgetId: "g-b",
      pending: null,
      building: null,
      msgs: [
        { role: "user", text: "Crie outro widget de próxima reunião." },
        { role: "bot", type: "result", widgetId: "g-b", platform: "web" },
        { role: "bot", type: "perm", connector: "reuniao", widgetId: "g-b", mode: "inline" },
      ],
    },
    "c-pedidos": {
      id: "c-pedidos",
      title: "Pedidos novo",
      widgetId: "p-b",
      pending: null,
      building: null,
      msgs: [
        { role: "user", text: "Crie outro widget de pedidos." },
        { role: "bot", type: "result", widgetId: "p-b", platform: "web" },
        { role: "bot", type: "perm", connector: "pedidos", widgetId: "p-b", mode: "bg" },
      ],
    },
  };
  localStorage.clear();
  localStorage.setItem(`douggy:${ORG}:u1:convs`, JSON.stringify(convs));
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const url = new URL(rawUrl, "http://localhost");
    const method = (init?.method || "GET").toUpperCase();
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, url: url.pathname, body });
    if (url.pathname === "/api/app/auth-config") return response(200, { homeWidgets: true });
    if (url.pathname === "/api/app/me") {
      return response(200, {
        user: { id: "u1", name: "Test", email: "t@example.com", locale: "pt-BR" },
        organizations: [{ id: ORG, name: "Org", role: "owner" }],
      });
    }
    if (url.pathname.endsWith("/home-widgets/templates")) return response(200, { templates: [] });
    const perm = url.pathname.match(new RegExp(`/organizations/${ORG}/home-widgets/([^/]+)/permission$`));
    if (perm && method === "POST") {
      const w = views.find((x) => x.id === perm[1]);
      if (!w) return response(404, { error: { message: "not found" } });
      const action = (body as { action?: string })?.action;
      w.permission = action === "grant" ? "granted" : action === "refuse" ? "refused" : "revoked";
      return response(200, { widget: w });
    }
    if (/\/home-widgets\/[^/]+\/state$/.test(url.pathname) && method === "POST") {
      stateRetries += 1;
      if (stateFailures > 0) {
        stateFailures -= 1;
        return response(500, { error: { code: "internal_error", message: "Falha simulada 500" } });
      }
      return response(200, { state: { agua: 4, goal: 8 }, stateRev: 2, applied: 1, deduped: 0 });
    }
    if (url.pathname === `/api/app/organizations/${ORG}/home-widgets` && method === "GET") {
      return response(200, { widgets: views });
    }
    return response(200, {});
  }) as typeof fetch;
  // eslint-disable-next-line no-new-func
  new Function(APP)();
  await flushUntil(() => !!document.querySelector(".side"));
  appDocument = document;
});

afterAll(() => {
  globalThis.fetch = originalFetch;
});

function inlineCard(connector: string) {
  const cards = [...appDocument.querySelectorAll(".permcard")];
  return (
    cards.find((c) =>
      c.textContent?.includes(connector === "reuniao" ? "Agenda do trabalho" : "Planilha de pedidos"),
    ) ?? null
  );
}
function go(hash: string) {
  window.location.hash = hash;
  window.dispatchEvent(new HashChangeEvent("hashchange"));
}

test("B-1 inline Allow and Deny target the conversation widget, not the first widget of the connector", async () => {
  go("#/chat?c=c-reuniao");
  await flushUntil(() => !!inlineCard("reuniao"));
  const card = inlineCard("reuniao")!;
  expect(card.querySelector('[data-act="perm-allow"]')?.getAttribute("data-w-id")).toBe("g-b");
  expect(card.querySelector('[data-act="perm-deny"]')?.getAttribute("data-w-id")).toBe("g-b");

  click(card.querySelector('[data-act="perm-allow"]'));
  await flushUntil(() => views.find((w) => w.id === "g-b")!.permission === "granted");
  expect(views.find((w) => w.id === "g-a")!.permission).toBe("pending");
  const grantedCall = calls.filter((c) => c.url.endsWith("/permission")).at(-1)!;
  expect(grantedCall.url).toContain("/g-b/permission");
  await flushUntil(() => !!inlineCard("reuniao")?.textContent?.includes("Acesso permitido"));

  // Reset and test inline Deny on the same conversation widget.
  views.find((w) => w.id === "g-b")!.permission = "pending";
  window.dispatchEvent(new Event("online"));
  await flushUntil(() => !!inlineCard("reuniao") && !!inlineCard("reuniao")!.querySelector('[data-act="perm-deny"]'));
  click(inlineCard("reuniao")!.querySelector('[data-act="perm-deny"]'));
  await flushUntil(() => views.find((w) => w.id === "g-b")!.permission === "refused");
  expect(views.find((w) => w.id === "g-a")!.permission).toBe("pending");
  expect(calls.filter((c) => c.url.endsWith("/permission")).at(-1)!.url).toContain("/g-b/permission");
  await flushUntil(() => !!inlineCard("reuniao")?.textContent?.includes("Permissão não concedida"));
});

test("B-1 background Allow in the sheet and Deny inline target the conversation widget", async () => {
  go("#/chat?c=c-pedidos");
  await flushUntil(() => !!inlineCard("pedidos"));
  const allow = inlineCard("pedidos")!.querySelector('[data-act="perm-allow"]')!;
  expect(allow.getAttribute("data-w-id")).toBe("p-b");
  click(allow);
  await flushUntil(
    () => window.location.hash.includes("/permitir") && !!appDocument.querySelector('.sheet [data-act="permit-allow"]'),
  );
  expect(window.location.hash).toContain("wid=p-b");
  click(appDocument.querySelector('.sheet [data-act="permit-allow"]'));
  await flushUntil(() => views.find((w) => w.id === "p-b")!.permission === "granted");
  expect(views.find((w) => w.id === "p-a")!.permission).toBe("pending");
  expect(calls.filter((c) => c.url.endsWith("/permission")).at(-1)!.url).toContain("/p-b/permission");
  await flushUntil(() => !window.location.hash.includes("/permitir"));

  // Same widget, now pending again: inline Recusar must refuse p-b, never p-a.
  views.find((w) => w.id === "p-b")!.permission = "pending";
  window.dispatchEvent(new Event("online"));
  await flushUntil(() => !!inlineCard("pedidos")?.querySelector('[data-act="perm-deny"]'));
  click(inlineCard("pedidos")!.querySelector('[data-act="perm-deny"]'));
  await flushUntil(() => views.find((w) => w.id === "p-b")!.permission === "refused");
  expect(views.find((w) => w.id === "p-a")!.permission).toBe("pending");
  expect(calls.filter((c) => c.url.endsWith("/permission")).at(-1)!.url).toContain("/p-b/permission");
});

test("A-1 gallery exposes Habitos and M-1 renders failure status with Resolve", async () => {
  go("#/ajustes");
  await flushUntil(() => appDocument.body.textContent?.includes("Hábitos"));
  expect(appDocument.querySelectorAll(".tplcard").length).toBeGreaterThanOrEqual(7);
  const habitos = [...appDocument.querySelectorAll(".tplcard")].find((c) => c.textContent?.includes("Hábitos"));
  expect(habitos).toBeTruthy();
  expect(habitos!.querySelector('[data-tpl="habitos"]')).toBeTruthy();

  views.find((w) => w.id === "g-b")!.status = "failed";
  views.find((w) => w.id === "g-b")!.failureCode = "budget_exceeded";
  go("#/chat?c=c-reuniao");
  window.dispatchEvent(new Event("online"));
  await flushUntil(() => !!appDocument.querySelector(".w-alert")?.textContent?.includes("Sem orçamento"));
  expect(appDocument.querySelector(".w-alert")!.textContent).toContain("Resolver");
  expect(appDocument.querySelector(".w-alert")!.textContent).toContain("Desatualizado");
});

test("L-1 closing the permit sheet with Esc returns focus to the trigger", async () => {
  const target = views.find((w) => w.id === "g-b")!;
  target.permission = "pending";
  target.status = "needs_ai";
  target.failureCode = "permission";
  go("#/chat?c=c-reuniao");
  window.dispatchEvent(new Event("online"));
  await flushUntil(() => !!inlineCard("reuniao")?.querySelector('[data-act="open-perms"]'));
  const trigger = inlineCard("reuniao")!.querySelector('[data-act="open-perms"]')!;
  click(trigger);
  await flushUntil(
    () => window.location.hash.includes("/permitir") && !!appDocument.querySelector('.sheet[role="dialog"]'),
  );
  appDocument.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  await flushUntil(() => !window.location.hash.includes("/permitir"));
  await new Promise((resolve) => setTimeout(resolve, 30));
  const active = appDocument.activeElement as HTMLElement | null;
  expect(active?.getAttribute("data-act")).toBe("open-perms");
  expect(active?.getAttribute("data-id")).toBe("g-b");
});

test("L-2 5xx sync shows a friendly message, keeps the queue and retries with backoff", async () => {
  stateFailures = 1;
  const before = stateRetries;
  go("#/widget/agua");
  await flushUntil(() => !!appDocument.querySelector('[data-w-act="a-inc"]'));
  click(appDocument.querySelector('[data-w-act="a-inc"]'));
  await flushUntil(() =>
    (appDocument.getElementById("toast")?.textContent || "").includes(
      "Não foi possível atualizar, mostrando o último salvo.",
    ),
  );
  const toast = appDocument.getElementById("toast")!.textContent!;
  expect(toast).not.toContain("Falha simulada");
  expect(toast).toBe("Não foi possível atualizar, mostrando o último salvo.");
  expect(appDocument.querySelector('[data-w-act="a-inc"]')).toBeTruthy();
  const queueRaw = [...Object.keys(localStorage)].map((k) => localStorage.getItem(k)).join("") || "";
  expect(queueRaw).toContain("agua");
  // The automatic retry (1.5 s) runs without another tap and clears the queue.
  await flushUntil(() => stateRetries > before + 1, 3500);
  await flushUntil(
    () =>
      localStorage.getItem(`douggy:${ORG}:u1:queue`) === "[]" ||
      localStorage.getItem(`douggy:${ORG}:u1:queue`) === null,
    1000,
  );
});

test("M-1 needs_ai with no_computer shows the reason and Resolve in chat and widget page", async () => {
  const target = views.find((w) => w.id === "g-b")!;
  target.status = "needs_ai";
  target.failureCode = "no_computer";
  target.permission = "granted";
  go("#/chat?c=c-reuniao");
  window.dispatchEvent(new Event("online"));
  await flushUntil(() => !!appDocument.querySelector(".w-alert")?.textContent?.includes("Computador indisponível"));
  expect(appDocument.querySelector(".w-alert")!.textContent).toContain("Resolver");
  go("#/widget/g-b");
  await flushUntil(
    () => !!appDocument.querySelector(".artpane .w-alert")?.textContent?.includes("Computador indisponível"),
  );
  expect(appDocument.querySelector(".artpane .w-alert")!.textContent).toContain("Resolver");
});
