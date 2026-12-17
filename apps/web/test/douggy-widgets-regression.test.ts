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
const EDIT_ID = "33333333-3333-4333-8333-333333333333";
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
const AGENT_ID = "77777777-7777-4777-8777-777777777777";
const AGENT_CHANNEL = "88888888-8888-4888-8888-888888888888";
const AGENT_WIDGET_ID = "99999999-9999-4999-8999-999999999999";
let agentMessages: Array<Record<string, unknown>> = [];
let agentCreated = false;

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
  // The standalone app has its own HTML entry and CSS (public/douggy-widgets/assets), not the workspace bundle the
  // geometry check lays screens out with; keep its happy-dom screens out of that capture.
  document.body.innerHTML = '<div id="app" data-geometry-skip></div><div id="toast" class="toast" role="status"></div>';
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
    widget(EDIT_ID, "Pedidos editável", "pedidos"),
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
    "c-edit": {
      id: "c-edit",
      title: "Pedidos editável",
      widgetId: EDIT_ID,
      pending: null,
      building: null,
      msgs: [
        { role: "user", text: "Crie um widget de pedidos." },
        { role: "bot", type: "result", widgetId: EDIT_ID, platform: "web" },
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
    if (url.pathname === `/api/app/organizations/${ORG}/ai-status` && method === "GET") {
      return response(200, { any: true, agents: [{ agentId: AGENT_ID, state: "ready" }] });
    }
    if (url.pathname === `/api/app/organizations/${ORG}/agents` && method === "GET") {
      return response(200, {
        agents: [
          { id: AGENT_ID, name: "Douggy IA QA", handle: "douggy-ia-qa", builtin: null, canTalk: true, listed: true },
        ],
      });
    }
    if (url.pathname === `/api/app/organizations/${ORG}/dms` && method === "POST") {
      return response(200, { channelId: AGENT_CHANNEL });
    }
    if (url.pathname === `/api/app/organizations/${ORG}/channels/${AGENT_CHANNEL}/messages`) {
      if (method === "GET") return response(200, { messages: agentMessages });
      if (method === "POST") {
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
            what: "Ler dados de Loja QA (somente leitura).",
            cta: "Permitir leitura",
            allowTitle: "Permitir leitura de Loja QA?",
          };
          made.connector = connector;
          made.spec.connector = connector;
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
    }
    if (url.pathname === `/api/app/organizations/${ORG}/home-widgets` && method === "GET") {
      return response(200, { widgets: views });
    }
    if (url.pathname === `/api/app/organizations/${ORG}/home-widgets` && method === "POST") {
      const payload = (body ?? {}) as { template?: string; example?: boolean };
      const made = widget(`new-${views.length}`, "Pedidos novo", "pedidos");
      if (payload.example === false) {
        made.example = false;
        const { example: _drop, ...spec } = made.spec;
        made.spec = spec;
      }
      views.push(made);
      return response(201, { widget: made });
    }
    const delMatch = url.pathname.match(new RegExp(`/organizations/${ORG}/home-widgets/([^/]+)$`));
    if (delMatch && method === "DELETE") {
      views = views.filter((x) => x.id !== delMatch[1]);
      return response(200, {});
    }
    const specMatch = url.pathname.match(new RegExp(`/organizations/${ORG}/home-widgets/([^/]+)/spec$`));
    if (specMatch && method === "PUT") {
      const w = views.find((x) => x.id === specMatch[1]);
      if (!w) return response(404, { error: { code: "home_widget.not_found", message: "not found" } });
      const payload = body as { spec?: Record<string, unknown>; title?: string; note?: string } | undefined;
      if (payload?.spec) {
        w.spec = payload.spec;
        if (payload.title) w.title = payload.title;
        w.specRev = Number(w.specRev || 1) + 1;
      }
      return response(200, { widget: w });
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
  const target = views.find((w) => w.id === "g-b")!;
  target.permission = "pending";
  target.status = "needs_ai";
  target.failureCode = "permission";
  go("#/chat?c=c-reuniao");
  window.dispatchEvent(new Event("online"));
  await flushUntil(() => !!inlineCard("reuniao")?.querySelector('[data-act="perm-deny"]'));
  click(inlineCard("reuniao")!.querySelector('[data-act="perm-deny"]'));
  await flushUntil(() => views.find((w) => w.id === "g-b")!.permission === "refused");
  await flushUntil(() => (appDocument.getElementById("toast")?.textContent ?? "").includes("Próxima reunião nova"));
  const toast = appDocument.getElementById("toast")!.textContent ?? "";
  expect(toast).toContain("Próxima reunião nova");
  expect(toast).not.toContain("Permissão recusada · o widget");

  target.permission = "pending";
  window.dispatchEvent(new Event("online"));
  await flushUntil(() => !!inlineCard("reuniao")?.querySelector('[data-act="perm-allow"]'));
  click(inlineCard("reuniao")!.querySelector('[data-act="perm-allow"]'));
  await flushUntil(() => views.find((w) => w.id === "g-b")!.permission === "granted");
  await flushUntil(() => (appDocument.getElementById("toast")?.textContent ?? "").includes("Próxima reunião nova"));
  expect(appDocument.getElementById("toast")!.textContent).toContain("Próxima reunião nova");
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
  const base = views.find((w) => w.id === "agua")!;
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
  const checks = medium!.querySelectorAll("[data-w-act='a-check']");
  expect(checks.length).toBe(4);
  expect(medium!.textContent).toContain("1 / 4");
  views.splice(views.indexOf(habitos), 1);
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
    const sideText = appDocument.querySelector(".side")?.textContent ?? "";
    expect(sideText).toContain("Widgets");
    expect(sideText).toContain("Modelos");
    expect(sideText).not.toContain("Conversas de exemplo");
    expect(sideText).not.toContain("Estados e erros");
    expect(sideText).not.toContain("Atalhos Android");
    expect(sideText).not.toContain("Só você vê · exemplo");
    expect(appDocument.querySelectorAll(".side .footlink").length).toBe(2);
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
    expect(appDocument.querySelector(".result .desktop-result")).toBeNull();
    expect(appDocument.querySelector(".result")?.textContent).not.toContain("Área de trabalho do computador");
    expect(appDocument.querySelector(".result")?.textContent).not.toContain("Ativo neste computador");

    go("#/widget/g-b");
    await flushUntil(() => !!appDocument.querySelector(".artpane [data-act='dw-toggle']"));
    expect(appDocument.querySelector(".artpane .desktopcard")).toBeNull();
    expect(appDocument.querySelector(".artpane .desktop-row .ovm__trigger")).toBeTruthy();
    expect(appDocument.querySelector(".artpane")?.textContent).not.toContain("Área de trabalho do computador");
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
    expect(appDocument.querySelector(".wcard .ovm__trigger")).toBeTruthy();
    expect(appDocument.querySelector(".wcard [data-act='dw-remove']")?.textContent).toContain("Remover do desktop");
    expect(appDocument.querySelector('[aria-labelledby="wn-g-b"] [data-act="dw-add"]')).toBeNull();
    expect(appDocument.querySelector('[aria-labelledby="wn-g-a"] [data-act="dw-add"]')).toBeTruthy();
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
    const did = modal!.dataset.id ?? "";
    click(modal);
    await flushUntil(() => desktopCalls.some((c) => c.kind === "homeWidgetForget" && c.widgetId === did));
  } finally {
    delete win.__agentesDesktop;
    delete win.__TAURI_INTERNALS__;
  }
});

const P_ITEMS = [
  {
    id: "o1",
    t: "Toalhas de algodão, jogo de banho",
    meta: "#1042 · Vancouver · Enviado",
    valor: "R$ 178,20",
    status: "Enviado",
    tone: "ok",
  },
  {
    id: "o2",
    t: "Tapete de juta x2, jogo de sala",
    meta: "#1043 · San Diego · A separar",
    valor: "R$ 254,88",
    status: "A separar",
    tone: "warn",
  },
  {
    id: "o3",
    t: "Jogo de cama, manta de linho",
    meta: "#1044 · Leeds · A separar",
    valor: "R$ 169,56",
    status: "A separar",
    tone: "warn",
  },
  {
    id: "o4",
    t: "Manta de linho, caneca de cerâmica",
    meta: "#1045 · Montreal · Enviado",
    valor: "R$ 135,00",
    status: "Enviado",
    tone: "ok",
  },
  {
    id: "o5",
    t: "Cesto de palha, copos de vidro",
    meta: "#1046 · Lisboa · A separar",
    valor: "R$ 96,40",
    status: "A separar",
    tone: "warn",
  },
];

function preparedOrders(sent = false, id = "p-b") {
  const w = views.find((x) => x.id === id)!;
  w.permission = "granted";
  w.status = "ok";
  w.failureCode = "";
  w.failureDetail = "";
  w.spec = {
    ...w.spec,
    title: "Pedidos da semana",
    skin: "warn",
    accent: "amber",
    actions: {
      ask: { kind: "ask", label: "Perguntar aos pedidos", placeholder: "Pergunte sobre os pedidos" },
      mark_sent: { kind: "write", label: "Marcar #1043 como enviado", requiresConfirm: true },
    },
  };
  w.data = {
    updatedAt: "14:00",
    week: [5, 7, 6, 8, 9, 7, 4],
    p_items: sent
      ? P_ITEMS.map((it) =>
          it.id === "o2" ? { ...it, status: "Enviado", tone: "ok", meta: "#1043 · San Diego · Enviado" } : it,
        )
      : P_ITEMS,
  };
  return w;
}

test("P-1 preview and real widget show the same order data, not hardcoded totals", async () => {
  preparedOrders(false);
  window.dispatchEvent(new Event("online"));
  await flushUntil(() => !!appDocument.querySelector(".side"));
  go("#/chat?c=c-pedidos");
  await flushUntil(() => !!appDocument.querySelector(".chat-widget .wz")?.textContent?.includes("R$ 834,04"));
  const preview = appDocument.querySelector(".chat-widget .wz")!;
  expect(preview.textContent).toContain("Pedidos novo");
  expect(preview.textContent).toContain("R$ 834,04");
  expect(preview.textContent).not.toContain("1.640");
  expect(preview.textContent).toContain("3");
  expect(preview.querySelectorAll(".wz-order-chip").length).toBe(2);
  expect(preview.querySelector(".wz-details")?.textContent).toContain("Toalhas de algodão");
  go("#/widget/p-b");
  const medium = () =>
    [...appDocument.querySelectorAll(".artpane .wsize")].find(
      (s) => s.querySelector(".wsize__label")?.textContent === "Médio",
    );
  await flushUntil(
    () =>
      !!medium()?.querySelector(".wz")?.textContent?.includes("R$ 834,04") &&
      medium()?.querySelectorAll(".wz-order-chip").length === 2,
  );
  const real = medium()!.querySelector(".wz")!;
  expect(real.textContent).toContain("R$ 834,04");
  expect(real.textContent).not.toContain("1.640");
  expect(real.querySelectorAll(".wz-order-chip").length).toBe(2);
});

test("P-2 sent order disables the write button and shows the sent state", async () => {
  preparedOrders(true);
  window.dispatchEvent(new Event("online"));
  await flushUntil(() => !!appDocument.querySelector(".side"));
  go("#/widget/p-b");
  await flushUntil(() => {
    const b = appDocument.querySelector(".artpane [data-w-act='write']") as HTMLButtonElement | null;
    return !!b && b.disabled && (b.textContent ?? "").includes("Pedido #1043 enviado");
  });
  const button = appDocument.querySelector(".artpane [data-w-act='write']") as HTMLButtonElement | null;
  expect(button).toBeTruthy();
  expect(button!.disabled).toBe(true);
  expect(button!.textContent).toContain("Pedido #1043 enviado");
  expect(appDocument.querySelector(".artpane .wz")?.textContent).toContain("2");
});

test("C-1 chat color edit aligns skin and accent; detailed request sets density", async () => {
  preparedOrders(false, EDIT_ID);
  window.dispatchEvent(new Event("online"));
  await flushUntil(() => !!appDocument.querySelector(".side"));
  go("#/chat?c=c-edit");
  await flushUntil(() => !!appDocument.querySelector("[data-chat-form] [data-chat-input]"));
  const send = async (text: string, until: () => boolean) => {
    const input = appDocument.querySelector("[data-chat-input]") as HTMLTextAreaElement;
    input.value = text;
    appDocument
      .querySelector("[data-chat-form]")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await flushUntil(until);
  };
  await send("Deixe o widget azul.", () => views.find((w) => w.id === EDIT_ID)!.spec.accent === "blue");
  const blueSpec = views.find((w) => w.id === EDIT_ID)!.spec;
  expect(blueSpec.skin).toBe("agent");
  expect(blueSpec.accent).toBe("blue");
  const blueCall = calls.filter((c) => c.url.endsWith(`/${EDIT_ID}/spec`) && c.method === "PUT").at(-1)!;
  expect((blueCall.body as { spec: { accent?: string; skin?: string } }).spec).toMatchObject({
    accent: "blue",
    skin: "agent",
  });
  await send(
    "Quero uma lista detalhada com os nomes completos.",
    () => views.find((w) => w.id === EDIT_ID)!.spec.density === "detailed",
  );
  expect(views.find((w) => w.id === EDIT_ID)!.spec.density).toBe("detailed");
});

test("C-2 animation request saves a safe preset, renders classes, and CSS respects reduced motion", async () => {
  preparedOrders(false, EDIT_ID);
  window.dispatchEvent(new Event("online"));
  await flushUntil(() => !!appDocument.querySelector(".side"));
  go("#/chat?c=c-edit");
  await flushUntil(() => !!appDocument.querySelector("[data-chat-input]"));
  const input = appDocument.querySelector("[data-chat-input]") as HTMLTextAreaElement;
  input.value = "Deixe o widget pulsando.";
  appDocument
    .querySelector("[data-chat-form]")!
    .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  await flushUntil(() => {
    const spec = views.find((w) => w.id === EDIT_ID)!.spec as { animation?: { preset?: string } };
    return spec.animation?.preset === "pulse";
  });
  const put = calls.filter((c) => c.url.endsWith(`/${EDIT_ID}/spec`) && c.method === "PUT").at(-1) as {
    body?: { spec?: { animation?: { preset?: string }; accent?: string; skin?: string } };
  };
  expect(put.body?.spec?.animation).toEqual({ preset: "pulse" });
  expect(put.body?.spec?.skin).toBe("agent");
  expect(put.body?.spec?.accent).toBe("blue");
  go(`#/widget/${EDIT_ID}`);
  await flushUntil(() => !!appDocument.querySelector(".artpane .wz.wz--anim-pulse"));
  const widget = appDocument.querySelector(".artpane .wz.wz--anim-pulse")!;
  expect(widget.className).toContain("wz--speed-normal");
  expect(widget.className).toContain("wz--accent-blue");
  expect(widget.className).toContain("wz--skin-agent");
  // Static proof offline/reduced-motion contract for the web renderer too.
  const css = readFileSync(join(import.meta.dir, "../public/douggy-widgets/assets/app.css"), "utf8");
  expect(css).toContain("@media (prefers-reduced-motion: reduce)");
  expect(css).toContain("animation: none !important");
  for (const preset of ["pulse", "glow", "shimmer", "slide", "bounce", "border"]) {
    expect(css).toContain(`.wz--anim-${preset}`);
  }
  expect(css).toContain(".wz.wz--skin-sunset");
  expect(css).toContain(".wz.wz--pattern-stripes");
  expect(css).not.toMatch(/url\(\s*['"]?https?:/i);
});

test("P-3 chat one-shot creates for web directly, without platform prompt or Exemplo flag", async () => {
  // The fixture starts above the 5-widget cap; delete two widgets through the chat first.
  go("#/chat?c=c-edit");
  await flushUntil(() => !!appDocument.querySelector("[data-chat-input]"));
  let input = appDocument.querySelector("[data-chat-input]") as HTMLTextAreaElement;
  input.value = "Apague o widget.";
  appDocument
    .querySelector("[data-chat-form]")!
    .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  await flushUntil(() => appDocument.body.textContent?.includes("apagado"), 2000);
  expect(calls.some((c) => c.method === "DELETE" && c.url.endsWith(`/${EDIT_ID}`))).toBe(true);
  go("#/chat?c=c-pedidos");
  await flushUntil(() => !!appDocument.querySelector("[data-chat-input]"));
  input = appDocument.querySelector("[data-chat-input]") as HTMLTextAreaElement;
  input.value = "Apague o widget.";
  appDocument
    .querySelector("[data-chat-form]")!
    .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  await flushUntil(() => calls.some((c) => c.method === "DELETE" && c.url.endsWith("/p-b")), 2000);
  await flushUntil(() => appDocument.body.textContent?.includes("Widget “Pedidos novo” apagado"), 2000);
  expect(views.some((x) => x.id === EDIT_ID) || views.some((x) => x.id === "p-b")).toBe(false);
  const beforeCreate = views.length;

  go("#/chat");
  await flushUntil(() => !!appDocument.querySelector("[data-act='new-chat']"));
  click(appDocument.querySelector("[data-act='new-chat']"));
  await flushUntil(() => window.location.hash === "#/chat" && !!appDocument.querySelector("[data-chat-input]"));
  input = appDocument.querySelector("[data-chat-input]") as HTMLTextAreaElement;
  input.value = "Crie um widget para acompanhar os pedidos e as vendas de hoje da planilha do time.";
  appDocument
    .querySelector("[data-chat-form]")!
    .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  expect(appDocument.querySelector(".quick[data-act='quick-phone']")).toBeNull();
  await flushUntil(
    () =>
      calls.some(
        (c) =>
          c.method === "POST" &&
          c.url === `/api/app/organizations/${ORG}/home-widgets` &&
          (c.body as { template?: string; example?: boolean }).template === "pedidos" &&
          (c.body as { example?: boolean }).example === false,
      ) && views.length === beforeCreate + 1,
    4000,
  );
  const created = views.at(-1)!;
  expect(created.example).toBe(false);
  expect(created.spec.example).toBeUndefined();
  await flushUntil(() => !!appDocument.querySelector(".chat-widget .wz"), 3000);
  expect(appDocument.querySelector(".chat-widget .wz")?.textContent).toContain("Pedidos novo");
  expect(appDocument.querySelector(".chat-widget .wz")?.textContent).not.toContain("Exemplo");
  views.pop();
});

test("M-2 sidebar Criar widget opens chat with a real-agent instruction and creates via messages, never a template", async () => {
  go("#/widgets");
  await flushUntil(
    () =>
      appDocument.body.dataset.layout === "page" &&
      appDocument.querySelector(".page .h1")?.textContent === "Widgets" &&
      !!appDocument.querySelector(".side [data-act='create-widget']"),
  );
  await new Promise((resolve) => setTimeout(resolve, 30));
  const entry = appDocument.querySelector(".side [data-act='create-widget']") as HTMLButtonElement;
  expect(entry.textContent).toContain("Criar widget");

  click(entry);
  await flushUntil(() => window.location.hash === "#/chat" && !!appDocument.querySelector("[data-chat-input]"));
  const input = appDocument.querySelector("[data-chat-input]") as HTMLTextAreaElement;
  expect(input.value).toBe("Crie um widget para a Tela de Início.");
  expect(input.value.toLowerCase()).not.toContain("pickleball");
  expect(appDocument.querySelector("[data-chat-send]")?.hasAttribute("disabled")).toBe(false);
  expect(appDocument.querySelector(".composer__skilltag")?.textContent).toContain("Criar widget");
  await flushUntil(() => appDocument.activeElement === input);

  // The editable instruction is sent to the real agent DM (messages + create_home_widget server-side), not apiCreateTemplate.
  const prompt = `${input.value} Use o conector Loja QA local e mostre os pedidos de hoje.`;
  input.value = prompt;
  input.dispatchEvent(new Event("input", { bubbles: true }));
  const beforeCalls = calls.length;
  const beforeViews = views.length;
  appDocument
    .querySelector("[data-chat-form]")
    ?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  expect(appDocument.querySelector(".quick[data-act='quick-phone']")).toBeNull();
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
      !!appDocument.body.textContent?.includes("Widget Loja do QA criado com conector somente leitura."),
    6000,
  );
  const flowCalls = calls.slice(beforeCalls);
  expect(flowCalls.some((c) => c.method === "GET" && c.url === `/api/app/organizations/${ORG}/ai-status`)).toBe(true);
  expect(flowCalls.some((c) => c.method === "GET" && c.url === `/api/app/organizations/${ORG}/agents`)).toBe(true);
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
  views.pop();
  agentCreated = false;
  agentMessages = [];

  // Nova conversa keeps opening a blank chat.
  click(appDocument.querySelector("[data-act='new-chat']"));
  await flushUntil(() => !!appDocument.querySelector("[data-chat-input]"));
  const blank = appDocument.querySelector("[data-chat-input]") as HTMLTextAreaElement;
  expect(blank.value).toBe("");
  expect(appDocument.querySelector(".composer__skilltag")).toBeNull();
  expect(appDocument.querySelector("[data-chat-send]")?.hasAttribute("disabled")).toBe(true);

  // The composer "+" entry uses the same action, not a second pipeline.
  click(appDocument.querySelector("[data-act='composer-plus']"));
  await flushUntil(() => !!appDocument.querySelector(".plusmenu [data-act='create-widget']"));
  click(appDocument.querySelector(".plusmenu [data-act='create-widget']"));
  await flushUntil(
    () =>
      (appDocument.querySelector("[data-chat-input]") as HTMLTextAreaElement | null)?.value ===
      "Crie um widget para a Tela de Início.",
  );
  expect(appDocument.querySelector("[data-chat-send]")?.hasAttribute("disabled")).toBe(false);
  expect(appDocument.querySelector(".composer__skilltag")?.textContent).toContain("Criar widget");
  click(appDocument.querySelector("[data-act='new-chat']"));
  await flushUntil(() => (appDocument.querySelector("[data-chat-input]") as HTMLTextAreaElement | null)?.value === "");
});

test("connector v1 UI: badge, inline Permitir/Negar card with details, Reconectar state and unified menu", async () => {
  const id = "44444444-4444-4444-8444-444444444444";
  const connId = "55555555-5555-4555-8555-555555555555";
  const base = widget(id, "Loja conectada", "pedidos", "pending");
  const connector = {
    id: connId,
    app: "Loja QA",
    scope: "read",
    what: "Ler dados de Loja QA (somente leitura) e mostrar no widget.",
    cta: "Permitir leitura",
    allowTitle: "Permitir leitura de Loja QA?",
    bgTitle: "Deixar este widget usar Loja QA em segundo plano?",
  };
  base.connector = connector;
  base.spec.connector = connector;
  base.connectorState = { id: connId, app: "Loja QA", scope: "read", status: "connected", readOnly: true };
  views.push(base);
  window.dispatchEvent(new Event("online"));
  await flushUntil(() => !!appDocument.querySelector(".side"));
  await new Promise((resolve) => setTimeout(resolve, 150));

  go(`#/widget/${id}`);
  await flushUntil(() => !!appDocument.querySelector(".artpane .permcard--inline"));
  const seal = appDocument.querySelector(".artpane .w-connector-seal");
  expect(seal?.textContent).toContain("Usa Loja QA · ler");
  const card = appDocument.querySelector(".artpane .permcard--inline")!;
  expect(card.textContent).toContain("Loja QA");
  expect(card.textContent).toContain("ler (só leitura)");
  expect(card.textContent).toContain("Roda em segundo plano");
  expect(card.textContent).toContain("dados da última leitura (até 32 KiB)");
  expect(card.textContent).toContain("Tokens ficam só no servidor");
  expect(card.querySelector('[data-act="perm-deny"]')).toBeTruthy();
  click(card.querySelector('[data-act="perm-allow"]'));
  await flushUntil(() => views.find((w) => w.id === id)!.permission === "granted");
  await flushUntil(
    () =>
      !!appDocument
        .querySelector(".artpane .w-connector-seal--ok")
        ?.textContent?.includes("Conectado ao Loja QA · só leitura"),
  );

  // Unified "···" menu with named actions.
  click(appDocument.querySelector('.wp-actions [data-act="toggle-menu"]'));
  await flushUntil(() => !!appDocument.querySelector(".pmenu"));
  const items = [...appDocument.querySelectorAll(".pmenu__item")].map((el) => el.textContent?.trim());
  expect(items).toContain("Editar pelo chat");
  expect(items).toContain("Permissões");
  expect(items).toContain("Pausar rotina");
  expect(items).toContain("Apagar de vez");
  click(appDocument.querySelector('.wp-actions [data-act="toggle-menu"]'));

  // Disconnected connector keeps old data on the cached widget and shows the reconnect action + paused routine.
  const target = views.find((w) => w.id === id)!;
  target.status = "failed";
  target.failureCode = "connector_disconnected";
  target.failureDetail = "Conector desconectado: Loja QA";
  target.connectorState = { id: connId, app: "Loja QA", scope: "read", status: "disconnected", reason: "revoked" };
  target.routine = {
    ...(target.routine as Record<string, unknown>),
    pausedReason: "connector_disconnected",
  };
  window.dispatchEvent(new Event("online"));
  await new Promise((resolve) => setTimeout(resolve, 150));
  go(`#/widget/${id}`);
  await flushUntil(
    () => !!appDocument.querySelector(".artpane .w-alert")?.textContent?.includes("Conector desconectado"),
  );
  const banner = appDocument.querySelector(".artpane .w-alert")!;
  expect(banner.textContent).toContain("Reconectar");
  expect(banner.textContent).toContain("Rotina pausada");
  expect(appDocument.querySelector(".artpane .w-connector-seal--off")?.textContent).toContain("Conector desconectado");
  views.splice(views.indexOf(target), 1);
});

test("accent violet with skin agent renders wz--accent-violet (not silently blue) in the widget HTML", async () => {
  const id = "66666666-6666-4666-8666-666666666666";
  const base = widget(id, "Loja violeta", "pedidos", "granted");
  base.spec.skin = "agent";
  base.spec.accent = "violet";
  base.status = "ok";
  views.push(base);
  window.dispatchEvent(new Event("online"));
  await flushUntil(() => !!appDocument.querySelector(".side"));
  await new Promise((resolve) => setTimeout(resolve, 150));
  go(`#/widget/${id}`);
  await flushUntil(() => !!appDocument.querySelector(".artpane .wz--skin-agent"));
  const wz = appDocument.querySelector(".artpane .wz")!;
  expect(wz.className).toContain("wz--skin-agent");
  expect(wz.className).toContain("wz--accent-violet");
  expect(wz.className).not.toContain("wz--accent-blue");
  views.splice(views.indexOf(base), 1);
});
