import { afterAll, beforeAll, expect, test } from "bun:test";
import { homeWidgetTemplate } from "@dougbot/ui/home-widgets";
import { setupDom } from "@dougbot/ui/testing/dom";
import { mountWidgets, type WidgetsController } from "../src/pages/widgets/app.js";

setupDom();

/**
 * Regression for Douggy Widgets consent targeting: with two widgets sharing one connector, inline and background
 * Allow/Deny must act on the widget of that conversation/message, never on the first widget of the connector.
 */
let tab: WidgetsController;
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
    spec: { ...homeWidgetTemplate("agua")?.spec },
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
const AGENT_ID = "11111111-1111-4111-8111-111111111111";
const AGENT_CHANNEL = "22222222-2222-4222-8222-222222222222";
const AGENT_WIDGET_ID = "33333333-3333-4333-8333-333333333333";
let agentMessages: Array<Record<string, unknown>> = [];
let agentCreated = false;
let aiHasAgent = true;
let views: View[];
let failEditorSave = false;
let stateFailures = 0;
let stateRetries = 0;
const calls: Array<{ method: string; url: string; body: unknown }> = [];
let appDocument: ShadowRoot;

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

function click(el: Element | null | undefined) {
  if (!el) throw new Error("element not found");
  el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
}

beforeAll(async () => {
  const host = document.createElement("div");
  document.body.append(host);
  appDocument = host.attachShadow({ mode: "open" });
  appDocument.innerHTML =
    '<div class="widget-space"><div id="app"></div><div id="toast" class="toast" role="status"></div></div>';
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
    if (method === "PUT" && url.pathname.endsWith("/home-widgets/agua/spec")) {
      if (failEditorSave) return response(400, { error: { message: "Falha ao salvar" } });
      const saved = viewById("agua");
      Object.assign(saved, { spec: body.spec, title: body.title, specRev: 2 });
      return response(200, { widget: saved });
    }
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
    if (url.pathname === `/api/app/organizations/${ORG}/ai-status` && method === "GET") {
      return response(200, {
        any: aiHasAgent,
        agents: aiHasAgent ? [{ agentId: AGENT_ID, state: "ready" }] : [],
      });
    }
    if (url.pathname === `/api/app/organizations/${ORG}/agents` && method === "GET") {
      return response(200, {
        agents: aiHasAgent
          ? [{ id: AGENT_ID, name: "Douggy IA QA", handle: "douggy-ia-qa", builtin: null, canTalk: true, listed: true }]
          : [],
      });
    }
    if (url.pathname === `/api/app/organizations/${ORG}/dms` && method === "POST") {
      return response(200, { channelId: AGENT_CHANNEL });
    }
    if (url.pathname === `/api/app/organizations/${ORG}/channels/${AGENT_CHANNEL}/messages`) {
      if (method === "GET") return response(200, { messages: agentMessages });
      const payload = (body ?? {}) as { body?: string; clientId?: string };
      const msg = {
        id: `agent-msg-${agentMessages.length + 1}`,
        channelId: AGENT_CHANNEL,
        author: { type: "person", id: "u1" },
        body: payload.body ?? "",
        clientId: payload.clientId ?? null,
        createdAt: new Date().toISOString(),
      };
      agentMessages.push(msg);
      if (!agentCreated) {
        const made = widget(AGENT_WIDGET_ID, "Loja do QA", "pedidos");
        made.example = false;
        const connector = {
          id: "conn-loja-qa",
          app: "Loja QA local",
          scope: "read",
          hosts: ["loja.local"],
          what: "Ler dados de Loja QA (somente leitura).",
          cta: "Permitir leitura",
          allowTitle: "Permitir leitura de Loja QA?",
        };
        made.spec.connector = connector;
        made.connector = connector;
        views.push(made);
        agentCreated = true;
        agentMessages.push({
          id: `agent-msg-${agentMessages.length + 1}`,
          channelId: AGENT_CHANNEL,
          author: { type: "agent", id: AGENT_ID },
          body: "Widget Loja do QA criado com conector somente leitura.",
          createdAt: new Date().toISOString(),
        });
      }
      return response(201, msg);
    }
    if (url.pathname === `/api/app/organizations/${ORG}/home-widgets` && method === "GET") {
      return response(200, { widgets: views });
    }
    return response(200, {});
  }) as typeof fetch;
  tab = mountWidgets(appDocument, { orgId: ORG, userId: "u1", locale: "pt-BR", logo: "", onView: () => {} });
  await flushUntil(() => !!appDocument.querySelector(".wlist"));
});

afterAll(() => {
  tab?.dispose();
  globalThis.fetch = originalFetch;
});

function viewById(id: string) {
  const view = views.find((w) => w.id === id);
  if (!view) throw new Error(`Missing widget ${id}`);
  return view;
}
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

test("first visit stays inside the tab with an empty collection, a composer and opt-in templates", async () => {
  const panel = document.createElement("section").attachShadow({ mode: "open" });
  panel.innerHTML = '<div class="widget-space"><div id="app"></div><div id="toast"></div></div>';
  const before = calls.length;
  const paths: string[] = [];
  const empty = mountWidgets(panel, {
    orgId: "empty",
    userId: "u2",
    locale: "pt-BR",
    logo: "",
    onView: (view) => paths.push(view.path),
  });
  try {
    await flushUntil(() => !!panel.querySelector("[data-chat-input]"));
    expect(paths[0]).toBe("/widgets");
    expect(panel.querySelectorAll("[data-act='use-template']").length).toBe(3);
    expect(panel.querySelector("iframe, .side")).toBeNull();
    expect(calls.slice(before).map((c) => c.method)).toEqual(["GET", "GET"]);
    expect(calls.slice(before).every((c) => c.url.includes("/organizations/empty/"))).toBe(true);
    empty.newChat();
    await flushUntil(() => paths.includes("/chat"));
  } finally {
    empty.dispose();
    go("#/widgets");
  }
  expect(paths.at(-1)).toBe("/chat");
});

test("actions on the same widget during an in-flight save are sent once each", async () => {
  go("#/widget/agua");
  const count = stateRetries;
  for (let i = 0; i < 2; i++) click(appDocument.querySelector("[data-w-act='a-inc']"));
  await flushUntil(() => stateRetries === count + 2);
  const saves = calls.filter((c) => c.url.endsWith("/agua/state")).slice(-2);
  const ops = saves.flatMap((c) => (c.body as { ops: { opId: string }[] }).ops);
  expect(ops).toHaveLength(2);
  expect(new Set(ops.map((op) => op.opId)).size).toBe(2);
});

test("B-1 inline Allow and Deny target the conversation widget, not the first widget of the connector", async () => {
  go("#/chat?c=c-reuniao");
  await flushUntil(() => !!inlineCard("reuniao"));
  const card = inlineCard("reuniao");
  if (!card) throw new Error("Missing consent card");
  expect(card.querySelector('[data-act="perm-allow"]')?.getAttribute("data-w-id")).toBe("g-b");
  expect(card.querySelector('[data-act="perm-deny"]')?.getAttribute("data-w-id")).toBe("g-b");

  click(card.querySelector('[data-act="perm-allow"]'));
  await flushUntil(() => views.find((w) => w.id === "g-b")?.permission === "granted");
  expect(views.find((w) => w.id === "g-a")?.permission).toBe("pending");
  const grantedCall = calls.filter((c) => c.url.endsWith("/permission")).at(-1);
  expect(grantedCall?.url).toContain("/g-b/permission");
  await flushUntil(() => !!inlineCard("reuniao")?.textContent?.includes("Acesso permitido"));

  // Reset and test inline Deny on the same conversation widget.
  viewById("g-b").permission = "pending";
  window.dispatchEvent(new Event("online"));
  await flushUntil(() => !!inlineCard("reuniao") && !!inlineCard("reuniao")?.querySelector('[data-act="perm-deny"]'));
  click(inlineCard("reuniao")?.querySelector('[data-act="perm-deny"]'));
  await flushUntil(() => views.find((w) => w.id === "g-b")?.permission === "refused");
  expect(views.find((w) => w.id === "g-a")?.permission).toBe("pending");
  expect(calls.filter((c) => c.url.endsWith("/permission")).at(-1)?.url).toContain("/g-b/permission");
  await flushUntil(() => !!inlineCard("reuniao")?.textContent?.includes("Permissão não concedida"));
});

test("B-1 background Allow in the sheet and Deny inline target the conversation widget", async () => {
  go("#/chat?c=c-pedidos");
  await flushUntil(() => !!inlineCard("pedidos"));
  const allow = inlineCard("pedidos")?.querySelector('[data-act="perm-allow"]');
  expect(allow?.getAttribute("data-w-id")).toBe("p-b");
  click(allow);
  await flushUntil(
    () => window.location.hash.includes("/permitir") && !!appDocument.querySelector('.sheet [data-act="permit-allow"]'),
  );
  expect(window.location.hash).toContain("wid=p-b");
  expect(appDocument.querySelector(".sheet")?.textContent).toContain("Ler e alterar");
  expect(appDocument.querySelector(".sheet")?.textContent).not.toContain("Só leitura");
  click(appDocument.querySelector('.sheet [data-act="permit-allow"]'));
  await flushUntil(() => views.find((w) => w.id === "p-b")?.permission === "granted");
  expect(views.find((w) => w.id === "p-a")?.permission).toBe("pending");
  expect(calls.filter((c) => c.url.endsWith("/permission")).at(-1)?.url).toContain("/p-b/permission");
  await flushUntil(() => !window.location.hash.includes("/permitir"));

  // Same widget, now pending again: inline Recusar must refuse p-b, never p-a.
  viewById("p-b").permission = "pending";
  window.dispatchEvent(new Event("online"));
  await flushUntil(() => !!inlineCard("pedidos")?.querySelector('[data-act="perm-deny"]'));
  click(inlineCard("pedidos")?.querySelector('[data-act="perm-deny"]'));
  await flushUntil(() => views.find((w) => w.id === "p-b")?.permission === "refused");
  expect(views.find((w) => w.id === "p-a")?.permission).toBe("pending");
  expect(calls.filter((c) => c.url.endsWith("/permission")).at(-1)?.url).toContain("/p-b/permission");
});

test("a widget's block ids, styles, tones and numbers are text, never markup", async () => {
  const evil = '"><img src=x onerror=alert(1)>';
  const target = viewById("g-b");
  const kept = structuredClone(target);
  Object.assign(target, { permission: "granted", permissionRequired: false, status: "ok", failureCode: "" });
  target.spec = {
    ...target.spec,
    template: "custom",
    blocks: [
      { id: "t", type: "text", style: evil, text: "Texto do bloco" },
      { id: "l", type: "list", items: [{ t: "Item", s: "tag", tone: evil }] },
      { id: evil, type: "button", action: "reset", label: "Zerar" },
      { id: "p", type: "progress", key: "n", max: evil },
    ],
  };
  go("#/chat?c=c-reuniao");
  window.dispatchEvent(new Event("online"));
  await flushUntil(() => !!appDocument.textContent?.includes("Texto do bloco"));
  expect(appDocument.querySelector("img[src='x']")).toBeNull();
  expect([...appDocument.querySelectorAll("[data-block]")].some((b) => b.getAttribute("data-block") === evil)).toBe(
    true,
  );
  go("#/editor/g-b");
  await flushUntil(() => !!appDocument.querySelector("#blklist"));
  expect(appDocument.querySelector("img[src='x']")).toBeNull();
  Object.assign(target, kept);
});

test("A-1 gallery exposes Habitos and M-1 renders failure status with Resolve", async () => {
  go("#/ajustes");
  await flushUntil(() => appDocument.textContent?.includes("Hábitos"));
  expect(appDocument.querySelectorAll(".tplcard").length).toBeGreaterThanOrEqual(7);
  const habitos = [...appDocument.querySelectorAll(".tplcard")].find((c) => c.textContent?.includes("Hábitos"));
  expect(habitos).toBeTruthy();
  expect(habitos?.querySelector('[data-tpl="habitos"]')).toBeTruthy();

  viewById("g-b").status = "failed";
  viewById("g-b").failureCode = "budget_exceeded";
  go("#/chat?c=c-reuniao");
  window.dispatchEvent(new Event("online"));
  await flushUntil(() => !!appDocument.querySelector(".w-alert")?.textContent?.includes("Sem orçamento"));
  expect(appDocument.querySelector(".w-alert")?.textContent).toContain("Resolver");
  expect(appDocument.querySelector(".w-alert")?.textContent).toContain("Desatualizado");
});

test("L-1 closing the permit sheet with Esc returns focus to the trigger", async () => {
  const target = viewById("g-b");
  target.permission = "pending";
  target.status = "needs_ai";
  target.failureCode = "permission";
  go("#/chat?c=c-reuniao");
  window.dispatchEvent(new Event("online"));
  await flushUntil(() => !!inlineCard("reuniao")?.querySelector('[data-act="open-perms"]'));
  const trigger = inlineCard("reuniao")?.querySelector('[data-act="open-perms"]');
  click(trigger);
  await flushUntil(
    () => window.location.hash.includes("/permitir") && !!appDocument.querySelector('.sheet[role="dialog"]'),
  );
  expect(appDocument.querySelector("dialog.sheet[open]")).toBeTruthy();
  expect(appDocument.querySelector(".sheet")?.textContent).toContain("Agenda do trabalho");
  expect(appDocument.querySelector(".sheet")?.textContent).not.toContain("pedidos");
  expect(appDocument.querySelector(".sheet")?.textContent).not.toContain("Uso de IA");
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
  const toast = appDocument.getElementById("toast")?.textContent;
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
  const target = viewById("g-b");
  target.status = "needs_ai";
  target.failureCode = "no_computer";
  target.permission = "granted";
  go("#/chat?c=c-reuniao");
  window.dispatchEvent(new Event("online"));
  await flushUntil(() => !!appDocument.querySelector(".w-alert")?.textContent?.includes("Computador indisponível"));
  expect(appDocument.querySelector(".w-alert")?.textContent).toContain("Resolver");
  go("#/widget/g-b");
  await flushUntil(
    () => !!appDocument.querySelector(".artpane .w-alert")?.textContent?.includes("Computador indisponível"),
  );
  expect(appDocument.querySelector(".artpane .w-alert")?.textContent).toContain("Resolver");
});

test("R-1 conversations and active chat are persisted for reloads", async () => {
  go("#/chat?c=c-reuniao");
  await flushUntil(() => !!appDocument.querySelector(".artpane"));
  const convs = JSON.parse(localStorage.getItem(`douggy:${ORG}:u1:convs`) || "null") as Record<string, unknown> | null;
  expect(convs).not.toBeNull();
  expect(convs).toHaveProperty("c-reuniao");
  expect(JSON.parse(localStorage.getItem(`douggy:${ORG}:u1:activeConv`) || "null")).toBe("c-reuniao");
  const cached = JSON.parse(localStorage.getItem(`douggy:${ORG}:u1:cache`) || "{}") as {
    active?: string;
    convs?: Record<string, unknown>;
  };
  expect(cached.active).toBe("c-reuniao");
  expect(cached.convs).toHaveProperty("c-reuniao");
});

test("R-2 permission toasts name the widget instead of only the connector", async () => {
  const target = viewById("g-b");
  target.permission = "pending";
  target.status = "needs_ai";
  target.failureCode = "permission";
  go("#/chat?c=c-reuniao");
  window.dispatchEvent(new Event("online"));
  await flushUntil(() => !!inlineCard("reuniao")?.querySelector('[data-act="perm-deny"]'));
  click(inlineCard("reuniao")?.querySelector('[data-act="perm-deny"]'));
  await flushUntil(() => views.find((w) => w.id === "g-b")?.permission === "refused");
  await flushUntil(() => (appDocument.getElementById("toast")?.textContent ?? "").includes("Próxima reunião nova"));
  const toast = appDocument.getElementById("toast")?.textContent ?? "";
  expect(toast).toContain("Próxima reunião nova");
  expect(toast).not.toContain("Permissão recusada · o widget");

  target.permission = "pending";
  window.dispatchEvent(new Event("online"));
  await flushUntil(() => !!inlineCard("reuniao")?.querySelector('[data-act="perm-allow"]'));
  click(inlineCard("reuniao")?.querySelector('[data-act="perm-allow"]'));
  await flushUntil(() => views.find((w) => w.id === "g-b")?.permission === "granted");
  await flushUntil(() => (appDocument.getElementById("toast")?.textContent ?? "").includes("Próxima reunião nova"));
  expect(appDocument.getElementById("toast")?.textContent).toContain("Próxima reunião nova");
});

test("R-3 pending queue during retry backoff never shows as synced", async () => {
  stateFailures = 1;
  const before = stateRetries;
  go("#/widget/agua");
  await flushUntil(() => !!appDocument.querySelector('[data-w-act="a-inc"]'));
  click(appDocument.querySelector('[data-w-act="a-inc"]'));
  await flushUntil(() =>
    (appDocument.getElementById("toast")?.textContent ?? "").includes("Não foi possível atualizar"),
  );
  const badges = [...appDocument.querySelectorAll("[data-sync-badge]")];
  expect(badges.length).toBeGreaterThan(0);
  const text = badges.map((b) => b.textContent ?? "").join(" ");
  expect(text).not.toContain("Sincronizado");
  expect(text).toMatch(/Sincronizando|na fila/);
  await flushUntil(() => stateRetries > before + 1, 4000);
  await flushUntil(() => {
    const raw = localStorage.getItem(`douggy:${ORG}:u1:queue`);
    return raw === null || raw === "[]";
  }, 2500);
});

test("R-5 Habits at size M shows all checks and a coherent counter", async () => {
  const base = viewById("agua");
  const habitos: View = {
    ...base,
    id: "hab",
    title: "Hábitos",
    name: "Hábitos",
    icon: "checkbox",
    spec: {
      ...base.spec,
      title: "Hábitos",
      icon: "checkbox",
      template: "habitos",
      kind: "local",
      stateSchema: { habits: { type: "list", initial: [], maxItems: 12, maxLength: 120 } },
      actions: { reset: { kind: "reset", label: "Limpar checks de hoje" } },
      blocks: [{ id: "t", type: "text", style: "title", text: "Hábitos de hoje" }],
    },
    state: {
      habits: [
        { t: "Beber 8 copos de água", done: false },
        { t: "Alongar 5 min", done: false },
        { t: "Caminhar 20 min", done: false },
        { t: "Dormir 8 h", done: true },
      ],
    },
    stateRev: 1,
  };
  views.push(habitos);
  window.dispatchEvent(new Event("online"));
  await new Promise((resolve) => setTimeout(resolve, 80));
  go("#/widget/hab");
  await flushUntil(() => !!appDocument.querySelector(".artpane .wsize"));
  const sections = [...appDocument.querySelectorAll(".artpane .wsize")];
  const medium = sections.find((s) => s.querySelector(".wsize__label")?.textContent === "Médio");
  expect(medium).toBeTruthy();
  const checks = medium?.querySelectorAll("[data-w-act='a-check']");
  expect(checks?.length).toBe(4);
  expect(medium?.textContent).toContain("1 / 4");
  views.splice(views.indexOf(habitos), 1);
});

test("the editor keeps a failed draft separate and preserves the template when saved and reopened", async () => {
  const spec = homeWidgetTemplate("agua")?.spec;
  go("#/editor/agua");
  await flushUntil(() => !!appDocument.querySelector("#f-name"));
  expect(appDocument.querySelectorAll(".blk")).toHaveLength(3);
  const input = appDocument.querySelector<HTMLInputElement>("#f-name");
  if (!input) throw new Error("Missing editor name");
  input.value = "Minha água";
  input.dispatchEvent(new Event("input", { bubbles: true }));
  failEditorSave = true;
  try {
    click(appDocument.querySelector('[data-act="save"]'));
    await flushUntil(() => !!appDocument.querySelector("#f-name-err"));
    go("#/widgets");
    await flushUntil(() => !!appDocument.querySelector("#wn-agua"));
    expect(appDocument.querySelector("#wn-agua")?.textContent).toBe("Contador de água");
  } finally {
    failEditorSave = false;
  }
  go("#/editor/agua");
  await flushUntil(() => !!appDocument.querySelector("#f-name"));
  expect(appDocument.querySelector<HTMLInputElement>("#f-name")?.value).toBe("Minha água");
  click(appDocument.querySelector('[data-act="save"]'));
  await flushUntil(() => appDocument.querySelector(".ed-savebar__msg")?.textContent === "Versão 2");
  expect(viewById("agua").spec).toMatchObject({
    blocks: spec?.blocks,
    actions: spec?.actions,
    platforms: spec?.platforms,
    title: "Minha água",
  });
  const count = Number(appDocument.querySelector(".preview-stage .w-num")?.textContent);
  go("#/widget/agua");
  await flushUntil(() => !!appDocument.querySelector(".artpane [data-w-act='a-inc']"));
  click(appDocument.querySelector(".artpane [data-w-act='a-inc']"));
  go("#/editor/agua");
  await flushUntil(() => !!appDocument.querySelector(".preview-stage"));
  expect(appDocument.querySelector(".preview-stage")?.textContent).toContain(`${count + 1} de 8`);
  expect(appDocument.querySelectorAll(".blk")).toHaveLength(3);
});

test("desktop bridge: add from chat, manage from page/list, live notify and forget on delete", async () => {
  type DesktopList = Array<{
    widgetId: string;
    orgId: string;
    active: boolean;
    title: string;
    icon: string;
    size: string;
    theme: string;
  }>;
  let desktopList: DesktopList = [];
  const desktopCalls: Array<Record<string, unknown>> = [];
  const win = window as unknown as Record<string, unknown>;
  win.__agentesDesktop = { homeWidgets: true };
  win.__TAURI_INTERNALS__ = {
    invoke: async (cmd: string, args?: Record<string, unknown>) => {
      expect(cmd).toBe("this_mac");
      const request = (args?.request ?? {}) as Record<string, unknown>;
      desktopCalls.push(request);
      const kind = request.kind;
      const widgetId = String(request.widgetId ?? "");
      if (kind === "homeWidgetList") return { widgets: desktopList };
      if (kind === "homeWidgetAddToDesktop") {
        if (!desktopList.some((w) => w.widgetId === widgetId)) {
          desktopList = [
            ...desktopList,
            {
              widgetId,
              orgId: ORG,
              active: true,
              title: "Próxima reunião nova",
              icon: "calendar",
              size: "m",
              theme: "dark",
            },
          ];
        }
        return { widget: desktopList.find((w) => w.widgetId === widgetId) };
      }
      if (kind === "homeWidgetAppearance") {
        desktopList = desktopList.map((w) =>
          w.widgetId === widgetId ? { ...w, [String(request.field)]: String(request.value) } : w,
        );
        return {};
      }
      if (kind === "homeWidgetSetActive") {
        const active = request.active === true;
        desktopList = desktopList.map((w) => (w.widgetId === widgetId ? { ...w, active } : w));
        return {
          widget: desktopList.find((w) => w.widgetId === widgetId),
          routinePaused: !active,
          routineResumed: active,
        };
      }
      if (kind === "homeWidgetRemoveFromDesktop" || kind === "homeWidgetForget") {
        desktopList = desktopList.filter((w) => w.widgetId !== widgetId);
        return {};
      }
      return {};
    },
  };
  try {
    go("#/widgets");
    window.dispatchEvent(
      new MessageEvent("message", { data: { __dougbotDesktop: true, type: "home-widgets-changed" } }),
    );
    await flushUntil(
      () =>
        !!appDocument.querySelector(".artpane [data-act='dw-add']") ||
        !!appDocument.querySelector("[data-act='dw-add']"),
    );
    go("#/chat?c=c-reuniao");
    await flushUntil(() => !!appDocument.querySelector(".result [data-act='dw-add']"));
    click(appDocument.querySelector(".result [data-act='dw-add']"));
    await flushUntil(() => desktopCalls.some((c) => c.kind === "homeWidgetAddToDesktop"));
    expect(desktopCalls.find((c) => c.kind === "homeWidgetAddToDesktop")).toMatchObject({
      orgId: ORG,
      widgetId: "g-b",
    });
    await flushUntil(() => !!appDocument.querySelector(".result [data-act='dw-focus']"));

    go("#/widget/g-b");
    await flushUntil(() => !!appDocument.querySelector(".artpane [data-act='dw-toggle']"));
    for (const [field, value] of [
      ["size", "g"],
      ["theme", "light"],
    ]) {
      const option = `.artpane [data-act='dw-appearance'][data-field='${field}'][data-value='${value}']`;
      click(appDocument.querySelector(option));
      await flushUntil(() => !!appDocument.querySelector(`${option}[aria-pressed=true]:not([disabled])`));
      expect(desktopCalls).toContainEqual({ kind: "homeWidgetAppearance", orgId: ORG, widgetId: "g-b", field, value });
    }
    expect(appDocument.querySelector(".artpane [data-act='dw-toggle']")?.textContent).toContain("Desativar");
    click(appDocument.querySelector(".artpane [data-act='dw-toggle']"));
    await flushUntil(() => desktopCalls.some((c) => c.kind === "homeWidgetSetActive" && c.active === false));
    await flushUntil(
      () => appDocument.querySelector(".artpane [data-act='dw-toggle']")?.textContent?.includes("Ativar") ?? false,
    );
    expect(appDocument.getElementById("toast")?.textContent).toContain("rotina pausada");
    click(appDocument.querySelector(".artpane [data-act='dw-toggle']"));
    await flushUntil(() => desktopCalls.some((c) => c.kind === "homeWidgetSetActive" && c.active === true));
    await flushUntil(
      () => appDocument.querySelector(".artpane [data-act='dw-toggle']")?.textContent?.includes("Desativar") ?? false,
    );

    go("#/widgets");
    await flushUntil(() => !!appDocument.querySelector(".wcard [data-act='dw-toggle']"));
    expect(appDocument.querySelector(".wcard [data-act='dw-remove']")?.textContent).toContain(
      "Remover da área de trabalho",
    );
    expect(appDocument.querySelector(".wcard [data-act='ask-delete']")?.textContent).toContain("Apagar de vez");
    click(appDocument.querySelector(".wcard [data-act='dw-remove']"));
    await flushUntil(() => desktopCalls.some((c) => c.kind === "homeWidgetRemoveFromDesktop"));
    await flushUntil(() => !!appDocument.querySelector(".wcard [data-act='dw-add']"));

    // A state change on the web tells the desktop surface to refresh at once.
    go("#/widget/agua");
    await flushUntil(() => !!appDocument.querySelector(".artpane [data-w-act='a-inc']"));
    click(appDocument.querySelector(".artpane [data-w-act='a-inc']"));
    await flushUntil(() => desktopCalls.some((c) => c.kind === "homeWidgetNotifyChange" && c.widgetId === "agua"));

    // Deleting from the web forgets it on the desktop too.
    go("#/widgets");
    await flushUntil(() => !!appDocument.querySelector(".wcard [data-act='ask-delete']"));
    click(appDocument.querySelector(".wcard [data-act='ask-delete']"));
    await flushUntil(() => !!appDocument.querySelector("[data-act='delete-widget']"));
    // Find the modal for the widget g-b? deleting agua removes agua; forget call with that id.
    const modal = appDocument.querySelector(".modal [data-act='delete-widget']") as HTMLElement | null;
    expect(modal).toBeTruthy();
    const did = modal?.dataset.id ?? "";
    click(modal);
    await flushUntil(() => desktopCalls.some((c) => c.kind === "homeWidgetForget" && c.widgetId === did));
  } finally {
    delete win.__agentesDesktop;
    delete win.__TAURI_INTERNALS__;
  }
});

test("Criar widget opens the editable generic chat and creates via the real agent, never a template", async () => {
  aiHasAgent = true;
  agentCreated = false;
  agentMessages = [];
  const beforeViews = views.length;

  // The React page header calls this controller entry.
  go("#/widgets");
  await flushUntil(() => !!appDocument.querySelector(".wlist"));
  tab.createWidget();
  await flushUntil(() => window.location.hash === "#/chat" && !!appDocument.querySelector("[data-chat-input]"));
  const input = appDocument.querySelector("[data-chat-input]") as HTMLTextAreaElement;
  expect(input.value).toBe("Crie um widget para a Tela de Início.");
  expect(input.value.toLowerCase()).not.toContain("pickleball");
  expect(appDocument.querySelector("[data-chat-send]")?.hasAttribute("disabled")).toBe(false);
  expect(appDocument.querySelector(".composer__skilltag")?.textContent).toContain("Criar widget");
  await flushUntil(() => appDocument.activeElement === input);
  await new Promise((resolve) => setTimeout(resolve, 30));
  expect(input.selectionStart).toBe(input.value.length);

  // Nova conversa stays blank.
  tab.newChat();
  await flushUntil(() => {
    const blank = appDocument.querySelector("[data-chat-input]") as HTMLTextAreaElement | null;
    return !!blank && blank.value === "" && !appDocument.querySelector(".composer__skilltag");
  });
  expect(appDocument.querySelector(".chat-empty")).toBeTruthy();
  expect(appDocument.querySelector("[data-chat-send]")?.hasAttribute("disabled")).toBe(true);

  // The composer "+" entry and the empty-state suggestion use the same action.
  click(appDocument.querySelector("[data-act='composer-plus']"));
  await flushUntil(() => !!appDocument.querySelector(".plusmenu [data-act='create-widget']"));
  expect(appDocument.querySelector(".plusmenu [data-act='create-widget']")?.textContent).toContain("Criar widget");
  click(appDocument.querySelector(".plusmenu [data-act='create-widget']"));
  await flushUntil(
    () =>
      (appDocument.querySelector("[data-chat-input]") as HTMLTextAreaElement | null)?.value ===
      "Crie um widget para a Tela de Início.",
  );
  expect(appDocument.querySelector(".composer__skilltag")?.textContent).toContain("Criar widget");

  const prompt = `${(appDocument.querySelector("[data-chat-input]") as HTMLTextAreaElement).value} Use o conector Loja QA local e mostre os pedidos de hoje.`;
  const edited = appDocument.querySelector("[data-chat-input]") as HTMLTextAreaElement;
  edited.value = prompt;
  edited.dispatchEvent(new Event("input", { bubbles: true }));
  const beforeCalls = calls.length;
  appDocument
    .querySelector("[data-chat-form]")
    ?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  expect(appDocument.querySelector("[data-act='quick-phone']")).toBeNull();
  await flushUntil(() => !!appDocument.querySelector(".progress"));
  await flushUntil(
    () =>
      calls
        .slice(beforeCalls)
        .some(
          (c) =>
            c.method === "POST" &&
            c.url === `/api/app/organizations/${ORG}/channels/${AGENT_CHANNEL}/messages` &&
            (c.body as { body?: string })?.body === prompt,
        ),
    5000,
  );
  await flushUntil(
    () =>
      !!appDocument.querySelector(".chat-widget .wz")?.textContent?.includes("Loja do QA") &&
      !!appDocument
        .querySelector(".msgs")
        ?.textContent?.includes("Widget Loja do QA criado com conector somente leitura."),
    6000,
  );
  const flowCalls = calls.slice(beforeCalls);
  expect(flowCalls.some((c) => c.method === "GET" && c.url === `/api/app/organizations/${ORG}/ai-status`)).toBe(true);
  expect(flowCalls.some((c) => c.method === "GET" && c.url === `/api/app/organizations/${ORG}/agents`)).toBe(true);
  expect(flowCalls.some((c) => c.method === "GET" && c.url === `/api/app/organizations/${ORG}/home-widgets`)).toBe(
    true,
  );
  expect(
    flowCalls.some(
      (c) =>
        c.method === "POST" &&
        c.url === `/api/app/organizations/${ORG}/dms` &&
        (c.body as { agentId?: string })?.agentId === AGENT_ID,
    ),
  ).toBe(true);
  expect(flowCalls.some((c) => c.method === "POST" && c.url.includes("/home-widgets"))).toBe(false);
  expect(views.length).toBe(beforeViews + 1);
  const lastView = views.at(-1);
  expect(lastView?.title).toBe("Loja do QA");
  expect((lastView?.connector as { app?: string } | undefined)?.app).toBe("Loja QA local");
  expect(appDocument.querySelector(".permcard")).toBeTruthy();
  expect(appDocument.querySelector(".composer__skilltag")).toBeNull();

  // Without a ready AI agent the UI says so and never falls back to a template POST.
  tab.newChat();
  await flushUntil(() => (appDocument.querySelector("[data-chat-input]") as HTMLTextAreaElement | null)?.value === "");
  click(appDocument.querySelector(".chat-empty [data-act='create-widget']"));
  await flushUntil(
    () =>
      (appDocument.querySelector("[data-chat-input]") as HTMLTextAreaElement | null)?.value ===
      "Crie um widget para a Tela de Início.",
  );
  aiHasAgent = false;
  const noAgentBefore = calls.length;
  const noAgentInput = appDocument.querySelector("[data-chat-input]") as HTMLTextAreaElement;
  noAgentInput.value = "Crie um widget para a Tela de Início.";
  noAgentInput.dispatchEvent(new Event("input", { bubbles: true }));
  appDocument
    .querySelector("[data-chat-form]")
    ?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  await flushUntil(
    () =>
      !!appDocument.querySelector(".msgs")?.textContent?.includes("Nenhum agente com IA disponível neste workspace"),
  );
  expect(appDocument.getElementById("toast")?.textContent).toContain("Nenhum agente com IA disponível");
  const noAgentCalls = calls.slice(noAgentBefore);
  expect(noAgentCalls.some((c) => c.method === "POST" && c.url.includes("/home-widgets"))).toBe(false);

  aiHasAgent = true;
  views.pop();
  agentCreated = false;
  agentMessages = [];
  tab.newChat();
  await flushUntil(() => {
    const blank = appDocument.querySelector("[data-chat-input]") as HTMLTextAreaElement | null;
    return !!blank && blank.value === "" && !appDocument.querySelector(".composer__skilltag");
  });
  expect(appDocument.querySelector("[data-chat-send]")?.hasAttribute("disabled")).toBe(true);
});

/** Asks the agent for a widget and leaves it working: it took the message and said nothing yet. */
async function askAndWait() {
  const input = () => appDocument.querySelector<HTMLTextAreaElement>("[data-chat-input]");
  aiHasAgent = true;
  agentMessages = [];
  agentCreated = true;
  tab.newChat();
  await flushUntil(() => input()?.value === "");
  tab.createWidget();
  await flushUntil(() => input()?.value === "Crie um widget para a Tela de Início.");
  appDocument
    .querySelector("[data-chat-form]")
    ?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  await flushUntil(() => agentMessages.length === 1, 5000);
}
function agentSays(id: string, body: string) {
  const author = { type: "agent", id: AGENT_ID };
  agentMessages.push({ id, channelId: AGENT_CHANNEL, author, body, createdAt: new Date().toISOString() });
}
type Kept = { agentBusy?: boolean; msgs: { text?: string }[] };
const keptConvs = () => Object.values(JSON.parse(localStorage.getItem(`douggy:${ORG}:u1:convs`) ?? "{}") as Kept[]);
const reads = () => calls.filter((c) => c.method === "GET" && c.url.endsWith("/home-widgets")).length;

test("a routine refreshing another widget is not the agent's work; the widget it makes is", async () => {
  await askAndWait();
  const other = viewById("g-a");
  Object.assign(other, { updatedAt: new Date(Date.now() + 5000).toISOString(), data: { eventTitle: "Outra" } });
  const seen = reads();
  await flushUntil(() => reads() >= seen + 2, 5000);
  expect(appDocument.querySelector(".progress")).toBeTruthy();
  expect(appDocument.getElementById("toast")?.textContent).not.toContain("Widget atualizado pelo agente");

  const made = widget("made-late", "Feito depois", "pedidos");
  views.push(made);
  await flushUntil(() => !!appDocument.querySelector(".chat-widget .wz")?.textContent, 5000);
  expect(appDocument.getElementById("toast")?.textContent).toContain("Widget criado pelo agente");
  views.splice(views.indexOf(made), 1);
}, 20_000);

test("a new conversation while the agent works: the answer reaches the one that asked", async () => {
  await askAndWait();
  tab.newChat();
  await flushUntil(() => !appDocument.querySelector(".progress"));
  agentSays("late-reply", "Resposta tardia");
  await flushUntil(() => !keptConvs().some((c) => c.agentBusy), 8000);
  const asked = keptConvs().filter((c) => c.msgs.some((m) => m.text === "Resposta tardia"));
  expect(asked).toHaveLength(1);
  expect(asked[0]?.msgs[0]?.text).toBe("Crie um widget para a Tela de Início.");
}, 20_000);

test("a page reloaded while the agent worked opens the conversation without a wait that never ends", async () => {
  const org = "reload";
  const busy = { id: "novo", title: "", msgs: [{ role: "user", text: "Crie" }], widgetId: null, agentBusy: true };
  localStorage.setItem(`douggy:${org}:u3:convs`, JSON.stringify({ novo: busy }));
  const panel = document.createElement("section").attachShadow({ mode: "open" });
  panel.innerHTML = '<div class="widget-space"><div id="app"></div><div id="toast"></div></div>';
  const page = mountWidgets(panel, { orgId: org, userId: "u3", locale: "pt-BR", logo: "", onView: () => {} });
  try {
    go("#/chat");
    await flushUntil(() => !!panel.querySelector(".msgs"));
    expect(panel.querySelector(".progress")).toBeNull();
    expect(panel.querySelector(".msgs")?.textContent).toContain("O agente ainda está trabalhando.");
  } finally {
    page.dispose();
  }
});
