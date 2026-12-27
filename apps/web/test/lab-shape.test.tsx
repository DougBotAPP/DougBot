import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import type { AiAccounts, AppNotification, PlanUsage } from "@dougbot/client";
import { act, cleanup, fireEvent, within } from "@testing-library/react";
import { requestAgentPanel } from "@/lib/agent-panel-ask";
import { STORAGE_KEYS } from "@/lib/storage";
import {
  ADA_ID,
  createFakeApi,
  ENG_ID,
  fakeMachinesOf,
  GENERAL_ID,
  LODI_ID,
  ORG_ID,
  seedDm,
  seedState,
  withChatPrefs,
  withRightHand,
} from "./fake-api";
import { notification } from "./fakes/notifications";
import { renderApp, screen, settle } from "./render";

/*
 * The lab's shape (docs/adr/doug-0045-simple-mode.md, addendum 2026-11-26): the conversations on the left, a slim rail
 * of pages on the right, the pages the lab has no place for out of it, and Meu Mural Clean as the Home.
 */

afterEach(() => cleanup());

type State = ReturnType<typeof seedState>;
const go = async (path: string, state: State = seedState(), over: object = {}) => {
  const r = await renderApp(`/org/${ORG_ID}/${path}`, { api: Object.assign(createFakeApi(state), over) });
  await settle(8);
  return r;
};
const rail = () => screen().getByRole("navigation", { name: "Páginas" });
// By its element: a dialog open over it hides it from the accessibility tree.
const railNames = () =>
  [...(document.querySelector("nav.lab-rail")?.querySelectorAll(".lab-rail__button") ?? [])].map((b) =>
    b.getAttribute("aria-label"),
  );

describe("the shell", () => {
  for (const platform of ["web", "windows", "mac"]) {
    test(`the default Doug conversation on ${platform} has the current sidebar, header and page rail`, async () => {
      const host = window as { __agentesDesktop?: unknown; __TAURI_INTERNALS__?: unknown };
      if (platform !== "web") {
        host.__agentesDesktop = { platform, engine: "electron", version: "0.6.0" };
        host.__TAURI_INTERNALS__ = { invoke: async (cmd: string) => (cmd === "this_mac" ? { orgs: [] } : {}) };
      }
      try {
        const state = withRightHand(seedState());
        seedDm(state, { type: "agent", id: LODI_ID });
        await go(`dm/agent/${LODI_ID}`, state);
        expect(document.documentElement.dataset.shape).toBe("lab");
        expect(document.querySelector(".shell[data-shape='lab'] .lab-side")).toBeTruthy();
        expect(document.querySelector(".lab-head .channel__title")?.textContent).toBe("Doug");
        expect(rail()).toBeTruthy();
        expect(Boolean(document.querySelector(".titlebar"))).toBe(platform !== "web");
      } finally {
        delete host.__agentesDesktop;
        delete host.__TAURI_INTERNALS__;
      }
    });
  }

  test("the conversations on the left, the pages in the rail, nothing the lab doesn't have", async () => {
    await go("home");
    expect(document.documentElement.dataset.shape).toBe("lab");
    const side = screen().getByRole("navigation", { name: "Navegação do workspace" });
    expect(side.classList.contains("lab-side")).toBe(true);
    // The search is a glyph at the tabs' end until asked for (addendum 2026-12-08, `lab-side.test.tsx`).
    expect(within(side).getByRole("button", { name: "Buscar" })).toBeTruthy();
    expect(within(side).queryByRole("searchbox")).toBeNull();
    expect(screen().getByRole("tab", { name: "Todas" }).getAttribute("aria-selected")).toBe("true");
    expect(side.querySelector(`a[href$="/dm/agent/${ADA_ID}"]`)).toBeTruthy();
    // Few pages in sight, as the full app's dock was; the rest (Drive and Equipe among them) in "…". WhatsApp shows only where
    // the workspace has a number.
    expect(railNames()).toEqual([
      "Início",
      "Tarefas",
      "Marketplace",
      "Apps",
      "Mais",
      // From the top of its foot: connected AI ring(s), Configurações, the notifications, the face.
      expect.stringMatching(/^Uso · Uso das IAs: A conta que os seus agentes dividem/),
      "Configurações",
      expect.stringMatching(/Notificações/),
      expect.stringMatching(/^Conta/),
    ]);
    // One list as WhatsApp's, with no sections: agents, people and groups together.
    const list = side.querySelector(".lab-side__list--all");
    expect(list?.querySelector(`a[href$="/dm/agent/${ADA_ID}"]`)).toBeTruthy();
    expect(list?.querySelector(`a[href$="/c/${GENERAL_ID}"]`)).toBeTruthy();
    expect(side.querySelector(".lab-side__heading")).toBeNull();
    expect(document.querySelector(".sidebar__dock")).toBeNull();
  });

  test("Não lidas leaves only what is unread", async () => {
    await go("home");
    await act(async () => fireEvent.click(screen().getByRole("tab", { name: "Não lidas" })));
    await settle(2);
    for (const row of document.querySelectorAll(".lab-side__row")) expect(row.getAttribute("data-unread")).toBe("true");
  });

  test("a personal workspace gets the same sidebar and rail", async () => {
    const state = seedState();
    const org = state.me?.organizations[0];
    if (org) org.mode = "personal";
    await go("home", state);
    expect(document.querySelector(".lab-side")).toBeTruthy();
    expect(document.querySelector(".lab-rail")).toBeTruthy();
    expect(document.querySelector(".sidebar__end")).toBeNull();
  });

  test("Modo técnico gets the same bar, with DEV on it (doug-0217)", async () => {
    await go("home", withChatPrefs(seedState(), { advanced: true }));
    expect(document.documentElement.dataset.shape).toBe("lab");
    expect(document.querySelector(".lab-side")).toBeTruthy();
    expect(railNames().slice(0, 5)).toEqual(["Início", "Tarefas", "DEV", "Marketplace", "Apps"]);
  });
});

describe("the rail, as each person wants it (addendum 2026-12-08)", () => {
  const more = async () => {
    const trigger = within(rail()).getByRole("button", { name: "Mais" });
    await act(async () => {
      fireEvent.keyDown(trigger, { key: "Enter" });
      fireEvent.keyUp(trigger, { key: "Enter" });
    });
    await settle(2);
    return screen().getByRole("menu", { name: "Mais" });
  };

  test("Novidades under …: a dot until opened, a side panel in people's words, never a chat message (doug-0166)", async () => {
    localStorage.removeItem("dougbot.updates.seen");
    await go("home");
    const dot = () => document.querySelector("nav.lab-rail .lab-rail__button:not(a) .lab-rail__dot");
    expect(dot()).toBeTruthy();
    const item = within(await more()).getByRole("menuitem", { name: /^Novidades/ });
    expect(item.textContent).toMatch(/^Novidades\d+$/);
    await act(async () => fireEvent.click(item));
    await settle(2);
    const dialog = screen().getByRole("complementary", { name: "Novidades" });
    expect(dialog.classList.contains("thread-panel")).toBe(true);
    expect(within(dialog).getByRole("heading", { name: "Aprovações entendem o que você escreve" })).toBeTruthy();
    expect(within(dialog).getAllByText("Novo").length).toBeGreaterThan(0);
    expect(dialog.textContent).not.toMatch(/feat\(|fix\(|#\d+/);
    expect(dot()).toBeNull();
    // Days as their short mark, the column scrolls, and a click anywhere outside closes it.
    expect(within(dialog).getAllByRole("heading", { level: 3 })[0]?.textContent).toMatch(/^\d{2}\.[a-z]{3}$/);
    expect(dialog.querySelector(".updates")).toBeTruthy();
    const scrim = document.querySelector<HTMLElement>(".thread-panel__scrim");
    expect(scrim).toBeTruthy();
    await act(async () => scrim?.click());
    await settle(2);
    expect(screen().queryByRole("complementary", { name: "Novidades" })).toBeNull();
    localStorage.removeItem("dougbot.updates.seen");
  });

  test("Studio de Vídeo opens from … without displacing the classic review", async () => {
    const app = await go("home", seedState(), { studio: { list: async () => [] } });
    expect(railNames()).not.toContain("Studio de Vídeo");
    const studio = within(await more()).getByRole("menuitem", { name: "Studio de Vídeo" });
    await act(async () => fireEvent.click(studio));
    await settle(6);
    expect(app.router.state.location.pathname).toBe(`/org/${ORG_ID}/video-studio`);
    expect(within(screen().getByRole("main")).getByText("Sonetol Plus")).toBeTruthy();
  });

  test("DEV waits under … for who never turned Modo técnico on, and opens from there (doug-0217)", async () => {
    await go("home", withChatPrefs(seedState(), {}));
    expect(railNames()).not.toContain("DEV");
    await act(async () => fireEvent.click(within(await more()).getByRole("menuitem", { name: "DEV" })));
    await settle(4);
    expect(document.querySelector(".dev-side, .dev-head, .dev")).toBeTruthy();
  });

  test("Personalizar a barra lateral: Drive on the bar, Marketplace under …, saved for the person", async () => {
    const state = seedState();
    await go("home", state);
    await act(async () =>
      fireEvent.click(within(await more()).getByRole("menuitem", { name: "Personalizar a barra lateral" })),
    );
    await settle(2);
    const dialog = screen().getByRole("dialog", { name: "Personalizar a barra lateral" });
    const row = (id: string) => dialog.querySelector(`[data-page="${id}"]`) as HTMLElement;
    // Início always leads: no row of its own.
    expect(row("home")).toBeNull();
    await act(async () => fireEvent.click(within(row("drive")).getByRole("radio", { name: "Sempre" })));
    await act(async () => fireEvent.click(within(row("marketplace")).getByRole("radio", { name: "Em Mais" })));
    await settle(4);
    expect(state.sidebarView?.rail).toEqual(["review", "portal", "issues", "whatsapp", "apps", "widgets", "drive"]);
    expect(railNames().slice(0, 5)).toEqual(["Início", "Tarefas", "Apps", "Drive", "Mais"]);
    // Drive up past Apps.
    await act(async () =>
      fireEvent.click(within(row("drive")).getByRole("button", { name: "Mover para cima: Drive" })),
    );
    await settle(4);
    expect(railNames().slice(0, 4)).toEqual(["Início", "Tarefas", "Drive", "Apps"]);
    // Back to everyone's.
    await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Restaurar o padrão" })));
    await settle(4);
    expect(state.sidebarView?.rail).toBeNull();
    expect(railNames().slice(0, 5)).toEqual(["Início", "Tarefas", "Marketplace", "Apps", "Mais"]);
  });

  test("Ícones com nomes: a name under each icon and the count of what waits, saved for the person", async () => {
    const state = seedState();
    const account = { id: "n1", label: "Comercial", status: "connected", mine: true, unreadCount: 4 };
    await go("home", state, {
      whatsapp: { overview: async () => ({ on: true, manage: false, accounts: [account] }) },
    });
    // By its element: the dialog over the rail hides it from the accessibility tree.
    const names = () => [...document.querySelectorAll("nav.lab-rail .lab-rail__name")].map((n) => n.textContent);
    const button = () => document.querySelector<HTMLElement>('nav.lab-rail a[href$="/whatsapp"]');
    // The icons alone until asked: a dot, no words.
    expect(names()).toEqual([]);
    expect(button()?.querySelector(".lab-rail__dot")).toBeTruthy();
    const before = railNames();
    await act(async () =>
      fireEvent.click(within(await more()).getByRole("menuitem", { name: "Personalizar a barra lateral" })),
    );
    await settle(4);
    const dialog = screen().getByRole("dialog", { name: "Personalizar a barra lateral" });
    const reset = () => within(dialog).getByRole("button", { name: "Restaurar o padrão" }) as HTMLButtonElement;
    expect(reset().disabled).toBe(true);
    const look = within(dialog).getByRole("radiogroup", { name: "Formato" });
    await act(async () => fireEvent.click(within(look).getByRole("radio", { name: "Ícones com nomes" })));
    await settle(4);
    expect(state.sidebarView?.railLook).toBe("names");
    expect(names()).toEqual([
      "Início",
      "Tarefas",
      "WhatsApp",
      "Marketplace",
      "Apps",
      "Mais",
      "Uso",
      "Configurações",
      "Notificações",
      "Conta",
    ]);
    expect(button()?.querySelector(".lab-rail__dot")).toBeNull();
    expect(button()?.querySelector(".lab-rail__count")?.textContent).toBe("4");
    // The screen reader hears what it always did.
    expect(railNames()).toEqual(before);
    await act(async () => fireEvent.click(reset()));
    await settle(4);
    expect(state.sidebarView?.railLook).toBe("icons");
    expect(names()).toEqual([]);
  });

  test("Posição do trilho: Esquerda puts the pages before the conversations, and what the rail opens to its right", async () => {
    const state = seedState();
    await go("home", state);
    /** The shell's columns in the order the eye and the keyboard meet them. */
    const columns = () =>
      [...(document.querySelector(".shell")?.children ?? [])]
        .map((c) => ["lab-rail", "lab-side", "shell__work"].find((name) => c.classList.contains(name)))
        .filter(Boolean);
    expect(columns()).toEqual(["lab-side", "shell__work", "lab-rail"]);
    const page = document.querySelector(".shell__work");
    await act(async () =>
      fireEvent.click(within(await more()).getByRole("menuitem", { name: "Personalizar a barra lateral" })),
    );
    await settle(4);
    const dialog = screen().getByRole("dialog", { name: "Personalizar a barra lateral" });
    const side = within(dialog).getByRole("radiogroup", { name: "Posição do trilho" });
    await act(async () => fireEvent.click(within(side).getByRole("radio", { name: "Esquerda" })));
    await settle(6);
    expect(state.sidebarView?.railSide).toBe("left");
    expect(columns()).toEqual(["lab-rail", "lab-side", "shell__work"]);
    // The page is never taken down for it, nor the dialog, and closing it leaves the focus on the new rail's "…".
    expect(document.querySelector(".shell__work")).toBe(page);
    expect(dialog.isConnected).toBe(true);
    await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Fechar" })));
    await act(async () => void (await new Promise((done) => setTimeout(done, 60))));
    expect(screen().queryByRole("dialog")).toBeNull();
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Mais");
    expect(document.querySelector(".lab-rail-label[data-side='right']")).toBeTruthy();
    expect((await more()).getAttribute("data-side") ?? "right").toBe("right");
  });

  test("a saved choice opens as it was, a page under … still one click away", async () => {
    const state = seedState();
    state.sidebarView = { agentSort: "recent", showAllAgents: false, pins: null, rail: ["routines", "issues"] };
    await go("home", state);
    expect(railNames().slice(0, 4)).toEqual(["Início", "Rotinas", "Tarefas", "Mais"]);
    const items = within(await more())
      .getAllByRole("menuitem")
      .map((i) => i.textContent);
    expect(items).toContain("Marketplace");
    expect(items).not.toContain("Rotinas");
  });
});

/** A Claude plan Ada and Atlas think with: its 5-hour window at `fiveHour`, its week at `week`. */
const used = (fiveHour: number, week: number): PlanUsage => ({
  windows: [
    // Renewing 3 h 20 min and 2 d 4 h from now, as a real plan's windows do.
    { kind: "five_hour", usedPercent: fiveHour, resetsAt: new Date(Date.now() + 200 * 60_000).toISOString() },
    { kind: "seven_day", usedPercent: week, resetsAt: new Date(Date.now() + 3_120 * 60_000).toISOString() },
  ],
  source: "turn",
  at: new Date().toISOString(),
});
const TEAM: AiAccounts["accounts"][number] = {
  id: "acct_team",
  kind: "claude_code",
  label: "Claude Team",
  email: "walt@acme.com",
  plan: "team",
  status: "active",
  ownerId: "u-walter",
  ownerName: "Walter",
  mine: true,
  usedBy: ["Ada", "Atlas"],
  usage: used(100, 40),
  provider: null,
  keyHint: null,
  machineId: "machine_1",
  computer: "MacBook",
};
const CODEX: AiAccounts["accounts"][number] = {
  ...TEAM,
  id: "acct_codex",
  kind: "codex",
  label: "ChatGPT Pro",
  email: "walt@acme.com",
  plan: null,
  usedBy: ["Lodi"],
  usage: used(10, 85),
};
const key = (provider: string, label = provider): State["credentials"][number] => ({
  id: `cred-${provider}-${label}`,
  provider,
  label,
  keyHint: "1234",
  createdAt: new Date().toISOString(),
  revokedAt: null,
});
const onPlan = async (path: string, accounts: AiAccounts["accounts"] = [TEAM], credentials?: State["credentials"]) => {
  const state = seedState();
  for (const a of state.agents) a.brain = { kind: "claude_code", model: "Sonnet", account: "Claude Team" };
  if (credentials) state.credentials = credentials;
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
  const r = await renderApp(`/org/${ORG_ID}/${path}`, { api });
  await settle(8);
  return { ...r, state };
};
const usageButtons = () => [...rail().querySelectorAll<HTMLElement>(".lab-rail-usage")];
const usage = () => rail().querySelector<HTMLElement>(".lab-rail-usage");
const hoverCard = async (button: HTMLElement) => {
  await act(async () => {
    fireEvent.pointerEnter(button, { pointerType: "mouse" });
    await new Promise((r) => setTimeout(r, 300));
  });
  await settle(4);
  return screen().getByRole("dialog", { name: "Uso das IAs" });
};

const withPlanUsage = (
  state: State,
  planUsage: Awaited<ReturnType<ReturnType<typeof createFakeApi>["orgs"]["planUsage"]>>,
  accounts: AiAccounts["accounts"] = [],
) => {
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
        brains: { claude_code: true, codex: true, antigravity: true },
      },
    ],
  });
  api.orgs.planUsage = async () => planUsage;
  return api;
};

const partsUsed = (fiveHour: number, sevenDay: number) => ({
  windows: [
    { kind: "five_hour" as const, usedPercent: fiveHour, agents: [] },
    { kind: "seven_day" as const, usedPercent: sevenDay, agents: [] },
  ],
  source: "turn" as const,
  at: new Date().toISOString(),
});

describe("the usage button above Configurações", () => {
  test("nothing connected and no usage or credits: no button", async () => {
    const state = seedState();
    state.credentials = [];
    const api = withPlanUsage(state, { month: "2026-10", money: false, accounts: [], api: [] });
    await renderApp(`/org/${ORG_ID}/home`, { api });
    await settle(8);
    expect(usage()).toBeNull();
  });

  test("several accounts stay one icon above Configurações, its dot at the tightest level; click and card Ver detalhes navigate to Uso", async () => {
    const nowIso = new Date().toISOString();
    const state = seedState();
    state.credentials = [key("deepseek"), key("gemini")];
    const api = withPlanUsage(
      state,
      {
        month: "2026-10",
        money: true,
        accounts: [
          {
            key: "acct_team",
            accountId: "acct_team",
            machineId: "machine_1",
            machineName: "MacBook",
            kind: "claude_code",
            provider: "claude_code",
            plan: "team",
            label: "Claude Team",
            email: "walt@acme.com",
            ownerName: "Walter",
            mine: true,
            serves: "everyone",
            signedOut: false,
            monthTokens: 450_000,
            usage: partsUsed(100, 40),
            agents: [],
          },
          {
            key: "acct_codex",
            accountId: "acct_codex",
            machineId: "machine_1",
            machineName: "MacBook",
            kind: "codex",
            provider: "codex",
            plan: "pro",
            label: "ChatGPT Trabalho",
            email: "walt@acme.com",
            ownerName: "Walter",
            mine: true,
            serves: "everyone",
            signedOut: false,
            monthTokens: 210_000,
            usage: {
              source: "turn",
              at: nowIso,
              windows: [
                { kind: "five_hour", usedPercent: 10, agents: [] },
                { kind: "seven_day", usedPercent: 85, agents: [] },
                { kind: "other", label: "Claude and GPT models · 5h", usedPercent: 40, agents: [] },
              ],
            },
            agents: [],
          },
        ],
        api: [{ agentId: "a1", name: "Atlas", tokens: 1_200_000, budgetPercent: 23, costUsd: 12.5 }],
      },
      [TEAM, CODEX],
    );
    const { router } = await renderApp(`/org/${ORG_ID}/home`, { api });
    await settle(8);

    const buttons = usageButtons();
    expect(buttons).toHaveLength(1);
    expect(buttons[0]?.nextElementSibling?.getAttribute("aria-label")).toBe("Configurações");
    const button = buttons[0] as HTMLElement;
    expect(button.dataset.level).toBe("limited");
    expect(button.getAttribute("aria-label")).toMatch(/^Uso · Uso das IAs: Claude Team, 5 horas 0% restante/);
    expect(button.getAttribute("aria-label")).toContain("ChatGPT Trabalho");
    expect(button.textContent).toBe("");
    expect(button.querySelector(".lab-rail-usage__dot")?.getAttribute("data-level")).toBe("limited");

    const asked = () => state.calls.filter((c) => c.method === "machines.refreshAccountUsage").length;
    const before = asked();
    const card = await hoverCard(button);
    expect(asked()).toBe(before + 1);
    expect([...card.querySelectorAll(".lab-usage__name")].map((n) => n.textContent)).toEqual([
      "Claude Team",
      "ChatGPT Trabalho",
      "DeepSeek",
      "Gemini",
      "API do workspace",
    ]);
    expect(card.querySelector(".lab-usage__chip")?.textContent).toBe("Pro");
    expect([...card.querySelectorAll(".lab-usage__group")].map((g) => g.textContent)).toEqual([
      "Só Gemini",
      "Só Claude and GPT",
    ]);
    expect(card.querySelector(".lab-usage__api .lab-usage__value")?.textContent).toBe("23%");
    expect([...card.querySelectorAll(".lab-usage__meta")].map((m) => m.textContent)).toContain("Sem dados de uso");

    const openBtn = card.querySelector<HTMLButtonElement>(".lab-usage__open");
    expect(openBtn?.textContent).toContain("Ver detalhes");
    await act(async () => fireEvent.click(openBtn as HTMLElement));
    await settle(4);
    expect(router.state.location.pathname).toBe(`/org/${ORG_ID}/settings/usage`);

    await act(async () => fireEvent.click(button));
    await settle(4);
    expect(router.state.location.pathname).toBe(`/org/${ORG_ID}/settings/usage`);
  });

  test("six makers are still the one icon, the card listing them all", async () => {
    const state = seedState();
    state.credentials = [];
    const makers = ["claude_code", "codex", "antigravity", "grok", "cursor", "opencode"] as const;
    const accounts = makers.map((kind, i) => ({
      key: `acct-${kind}`,
      accountId: `acct-${kind}`,
      machineId: "machine_1",
      machineName: "MacBook",
      kind,
      provider: kind,
      plan: "pro",
      label: `Plan ${kind}`,
      email: "walt@acme.com",
      ownerName: "Walter",
      mine: true,
      serves: "everyone" as const,
      signedOut: false,
      monthTokens: 100_000,
      usage: partsUsed(90 - i * 10, 20),
      agents: [],
    }));
    const api = withPlanUsage(state, { month: "2026-10", money: false, accounts, api: [] });
    await renderApp(`/org/${ORG_ID}/home`, { api });
    await settle(8);
    expect(usageButtons()).toHaveLength(1);
    const card = await hoverCard(usage() as HTMLElement);
    expect(card.querySelectorAll(".lab-usage__name")).toHaveLength(6);
  });

  test("API keys alone render the button without a dot", async () => {
    const okState = withChatPrefs(seedState(), {});
    okState.credentials = [key("openai")];
    const okApi = withPlanUsage(okState, { month: "2026-10", money: false, accounts: [], api: [] });
    await renderApp(`/org/${ORG_ID}/home`, { api: okApi });
    await settle(8);
    const okSummary = rail().querySelector<HTMLElement>(".lab-rail-usage");
    expect(okSummary).not.toBeNull();
    expect(okSummary?.querySelector(".lab-rail-usage__dot")).toBeNull();
  });

  test("tight API spend alone renders the button with a critical dot", async () => {
    const state = seedState();
    state.credentials = [];
    const api = withPlanUsage(state, {
      month: "2026-10",
      money: false,
      accounts: [],
      api: [{ agentId: "a1", name: "Atlas", tokens: 500_000, budgetPercent: 95 }],
    });
    await renderApp(`/org/${ORG_ID}/home`, { api });
    await settle(8);
    const tightSummary = rail().querySelector<HTMLElement>(".lab-rail-usage");
    expect(tightSummary?.querySelector(".lab-rail-usage__dot")?.getAttribute("data-level")).toBe("critical");
  });

  test("handles long account names and multiple limited models cleanly in the breakdown card", async () => {
    const nowIso = new Date().toISOString();
    const state = seedState();
    state.credentials = [key("custom", "OpenRouter Enterprise Workspace Key Extremely Long Label Name That Wraps")];
    const api = withPlanUsage(state, {
      month: "2026-10",
      money: true,
      accounts: [
        {
          key: "acct_opencode",
          accountId: "acct_opencode",
          machineId: "machine_1",
          machineName: "Workstation Ultra",
          kind: "opencode",
          provider: "opencode",
          plan: "black",
          label: "OpenCode Workspace Enterprise Plan With Very Long Descriptive Name",
          email: "long.address+billing@example-organization.com",
          ownerName: "Walter",
          mine: true,
          serves: "everyone",
          signedOut: false,
          monthTokens: 80_000,
          usage: {
            source: "turn",
            at: nowIso,
            windows: [{ kind: "monthly", usedPercent: 75, agents: [] }],
            models: {
              "glm-5.3": { at: nowIso, until: new Date(Date.now() + 7_200_000).toISOString() },
              "minimax-m3": { at: nowIso, off: true },
            },
          },
          agents: [],
        },
      ],
      api: [],
    });
    await renderApp(`/org/${ORG_ID}/home`, { api });
    await settle(8);
    const card = await hoverCard(usage() as HTMLElement);
    expect(card.querySelector(".lab-usage__open")?.textContent).toContain("Ver detalhes");
    expect(card.querySelector(".lab-usage__body")).not.toBeNull();
    expect([...card.querySelectorAll(".lab-usage__model-name")].map((m) => m.textContent)).toEqual([
      "MiniMax M3",
      "GLM-5.3",
    ]);
  });

  test("the account menu no longer shows the plan", async () => {
    await onPlan("home");
    const face = rail().querySelector(".lab-rail__me") as HTMLElement;
    face.focus();
    await act(async () => {
      fireEvent.keyDown(face, { key: "Enter" });
      fireEvent.keyUp(face, { key: "Enter" });
    });
    await settle(4);
    const menu = screen().getAllByRole("menu")[0] as HTMLElement;
    expect(menu.textContent).not.toMatch(/Claude Team|No limite/);
  });
});

describe("the list", () => {
  const hrefs = () =>
    [...document.querySelectorAll(".lab-side__list--all .lab-side__item a")].map((a) => a.getAttribute("href") ?? "");

  test("the Doug alone and large on top; what I pinned as rows with their names under it; then the rest", async () => {
    const state = withChatPrefs(withRightHand(seedState()), {});
    seedDm(state, { type: "agent", id: ADA_ID });
    state.sidebarView = {
      agentSort: "recent",
      showAllAgents: false,
      pins: { agents: [], channels: [GENERAL_ID], people: [] },
      hiddenAgents: [],
    };
    await go("home", state);
    const scroll = document.querySelector(".lab-side__scroll");
    const doug = scroll?.firstElementChild;
    expect(doug?.classList.contains("lab-side__doug")).toBe(true);
    expect(doug?.getAttribute("href")).toEndWith(`/dm/agent/${LODI_ID}`);
    // The Doug has no row of its own besides.
    expect(document.querySelectorAll(`.lab-side__row[href$="/dm/agent/${LODI_ID}"]`)).toHaveLength(0);
    // What I pinned is a row with its name in a part of its own, never a face with no name (addendum 2026-12-18).
    expect(document.querySelector(".lab-side__pins")).toBeNull();
    const pinned = screen().getByRole("region", { name: "Fixadas" });
    expect(doug?.nextElementSibling).toBe(pinned);
    const pinnedRows = [...pinned.querySelectorAll(".lab-side__row")];
    expect(pinnedRows.map((a) => a.getAttribute("href"))).toEqual([
      expect.stringMatching(new RegExp(`/c/${GENERAL_ID}$`)),
    ]);
    expect(pinnedRows[0]?.querySelector(".lab-side__row-name")?.textContent).toBeTruthy();
    // The rest after it, in a part of its own, and the pinned not twice.
    const rest = screen().getByRole("region", { name: "Outras conversas" });
    const restHrefs = [...rest.querySelectorAll("a.lab-side__row")].map((a) => a.getAttribute("href") ?? "");
    expect(restHrefs.some((h) => h.endsWith(`/dm/agent/${ADA_ID}`))).toBe(true);
    expect(restHrefs.some((h) => h.endsWith(`/c/${GENERAL_ID}`))).toBe(false);
  });

  test("by kind: agents, people and groups, each a part; and Não agrupar puts the pinned back on top of one list", async () => {
    const state = withChatPrefs(withRightHand(seedState()), {});
    seedDm(state, { type: "agent", id: ADA_ID });
    state.sidebarView = {
      agentSort: "recent",
      showAllAgents: false,
      pins: { agents: [ADA_ID], channels: [], people: [] },
      hiddenAgents: [],
    };
    await go("home", state);
    const plus = screen().getByRole("button", { name: "Novo" });
    await act(async () => {
      fireEvent.keyDown(plus, { key: "Enter" });
      fireEvent.keyUp(plus, { key: "Enter" });
    });
    await settle(2);
    const arrange = screen().getByRole("menuitem", { name: "Organizar a lista" });
    await act(async () => fireEvent.click(arrange));
    await act(async () => fireEvent.keyDown(arrange, { key: "ArrowRight" }));
    await settle(2);
    await act(async () => fireEvent.click(screen().getByRole("menuitemradio", { name: "Tipo" })));
    await settle(2);
    const parts = [...document.querySelectorAll(".lab-side__part")].map((p) => p.getAttribute("aria-label"));
    expect(parts[0]).toBe("Fixadas");
    expect(parts).toContain("Grupos");
    expect(parts).not.toContain("Outras conversas");
    const groups = screen().getByRole("region", { name: "Grupos" });
    expect(groups.querySelector(`a[href$="/c/${GENERAL_ID}"]`)).not.toBeNull();
    // The choice stays for this person in this workspace.
    const kept = Object.keys(localStorage).find((k) => k.startsWith(STORAGE_KEYS.sidebarArrangement));
    expect(JSON.parse(localStorage.getItem(kept ?? "") ?? "{}")).toEqual({ group: "kind", pins: "rows" });
    localStorage.setItem(kept ?? "", JSON.stringify({ group: "none", pins: "rows" }));
    cleanup();
    await go("home", state);
    expect(document.querySelector(".lab-side__part")).toBeNull();
    expect(hrefs()[0]).toEndWith(`/dm/agent/${ADA_ID}`);
    expect(document.querySelector(".lab-side__list--all > li.lab-side__sep")).not.toBeNull();
    localStorage.removeItem(kept ?? "");
  });

  // The geometry check lays this screen out (rule `crushed`): a team long enough to scroll once pressed the Doug's
  // lens down to a sliver of its face.
  test("a long team: the Doug on top keeps its face and its name over 19 agents", async () => {
    const state = withChatPrefs(withRightHand(seedState()), {});
    const ada = state.agents.find((a) => a.id === ADA_ID);
    if (!ada) throw new Error("no Ada");
    for (let i = 0; i < 19; i++)
      state.agents.push({
        ...ada,
        id: `00000000-0000-4000-8000-0000000f${1000 + i}`,
        name: `Analista ${i + 1}`,
        handle: `analista-${i + 1}`,
      });
    await go("home", state);
    expect(document.querySelectorAll(".lab-side__list--all .lab-side__item").length).toBeGreaterThanOrEqual(19);
    expect(document.querySelector(".lab-side__scroll > .lab-side__doug .lab-side__doug-name")?.textContent).toBe(
      "Doug",
    );
  });

  test("on Todas the last message leads, unread or not, with its count at its line's end and on the tab", async () => {
    const state = withChatPrefs(withRightHand(seedState()), {});
    seedDm(state, { type: "agent", id: ADA_ID }, { unread: 2 });
    state.sidebarView = {
      agentSort: "recent",
      showAllAgents: false,
      pins: { agents: [], channels: [], people: [] },
      hiddenAgents: [],
    };
    await go("home", state);
    const row = document.querySelector(`.lab-side__list--all a[href$="/dm/agent/${ADA_ID}"]`);
    // A row has a line of words to end with its count: none on its face (that is the strip's and the rail's).
    expect(row?.querySelector(".lab-side__row-text > .lab-side__count")?.textContent).toBe("2");
    expect(row?.querySelector(".lab-side__face-count")).toBeNull();
    expect(document.querySelector(".lab-side__divider")).toBeNull();
    expect(screen().getByRole("tab", { name: /Não lidas/ }).textContent).toBe("Não lidas1");
  });

  test("a category of my own is a tab beside Não lidas, with only what I put in it", async () => {
    const state = seedState();
    state.sidebarView = {
      agentSort: "recent",
      showAllAgents: false,
      pins: { agents: [], channels: [], people: [] },
      hiddenAgents: [],
      folders: [{ id: "f1", name: "Clientes", items: [`a:${ADA_ID}`] }],
    };
    await go("home", state);
    // On Todas it is a part of its own, with what I put in it (addendum 2026-12-18), the rest after it.
    const part = screen().getByRole("region", { name: "Clientes" });
    expect([...part.querySelectorAll("a.lab-side__row")].map((a) => a.getAttribute("href"))).toEqual([
      expect.stringMatching(new RegExp(`/dm/agent/${ADA_ID}$`)),
    ]);
    expect(screen().getByRole("region", { name: "Outras conversas" })).not.toBeNull();
    await act(async () => fireEvent.click(screen().getByRole("tab", { name: "Clientes" })));
    await settle(2);
    expect(screen().getByRole("tab", { name: "Clientes" }).getAttribute("aria-selected")).toBe("true");
    const shown = hrefs();
    expect(shown).toHaveLength(1);
    expect(shown[0]).toEndWith(`/dm/agent/${ADA_ID}`);
  });
});

describe("a category of my own, made in one dialog", () => {
  test("Nova categoria: its name and the conversations it holds, then a tab with only those", async () => {
    const state = seedState();
    await go("home", state);
    const pressMenu = async (button: HTMLElement) =>
      act(async () => {
        fireEvent.keyDown(button, { key: "Enter" });
        fireEvent.keyUp(button, { key: "Enter" });
      });
    // Whatever starts something new is behind the one "+" on the workspace's line (addendum 2026-12-08).
    const side = screen().getByRole("navigation", { name: "Navegação do workspace" });
    await pressMenu(within(side).getByRole("button", { name: "Novo" }));
    await settle(2);
    await act(async () => fireEvent.click(screen().getByRole("menuitem", { name: "Nova categoria" })));
    await settle(2);
    const dialog = screen().getByRole("dialog", { name: "Nova categoria" });
    await act(async () =>
      fireEvent.change(dialog.querySelector("#lab-folder-name") as HTMLElement, {
        target: { value: "MARKETING CAFES DO BRASIL" },
      }),
    );
    await act(async () => fireEvent.click(screen().getByRole("checkbox", { name: /^Ada/ })));
    await act(async () => fireEvent.click(screen().getByRole("button", { name: "Salvar" })));
    await settle(4);
    expect(state.sidebarView?.folders?.[0]).toMatchObject({
      name: "MARKETING CAFES DO BRASIL",
      items: [`a:${ADA_ID}`],
    });
    const tab = screen().getByRole("tab", { name: "MARKETING CAFES DO BRASIL" });
    await act(async () => fireEvent.click(tab));
    await settle(2);
    const shown = [...document.querySelectorAll(".lab-side__list--all .lab-side__item a")];
    expect(shown.map((a) => a.getAttribute("href"))).toEqual([
      expect.stringMatching(new RegExp(`/dm/agent/${ADA_ID}$`)),
    ]);
  });
});

describe("an agent's page", () => {
  test("the lab's compact profile: groups of rows, nothing that waits, everything one click away", async () => {
    const { router } = await go(`agents/${ADA_ID}`);
    expect(screen().getByRole("heading", { level: 1, name: "Ada" })).toBeTruthy();
    const groups = [...document.querySelectorAll(".lab-prof__group-title")].map((h) => h.textContent);
    expect(groups).toEqual(["Cérebro", "Sabe", "Faz", "Regras"]);
    expect(document.querySelector(".agf-waits")).toBeNull();
    expect(screen().queryByText(/Pedidos de autorização/)).toBeNull();
    // Unified panel: no "Todos os ajustes", budget and groups on the root, active memory + proposal badge separated.
    expect(screen().queryByRole("button", { name: "Todos os ajustes" })).toBeNull();
    expect(
      within(screen().getByRole("region", { name: "Cérebro" })).getByRole("button", { name: /Orçamento/ }),
    ).toBeTruthy();
    expect(
      within(screen().getByRole("region", { name: "Regras" })).getByRole("button", { name: /Grupos/ }),
    ).toBeTruthy();
    // Claude or Gemini through this server's MCP address: a line of Faz that opens the same dialog as before.
    const mcp = within(screen().getByRole("region", { name: "Faz" })).getByRole("button", { name: /^MCP/ });
    expect(mcp.textContent).toContain("Claude, Gemini…");
    await act(async () => fireEvent.click(mcp));
    await settle(2);
    expect(screen().getByRole("dialog", { name: "Usar Ada no Claude ou no Gemini" })).toBeTruthy();
    await act(async () => fireEvent.keyDown(screen().getByRole("dialog"), { key: "Escape" }));
    await settle(2);
    const memRow = screen().getByRole("button", { name: /^Memória/ });
    expect(memRow.textContent).toContain("1 proposta esperando");
    await act(async () => fireEvent.click(screen().getByRole("button", { name: /Instruções/ })));
    await settle(4);
    expect(router.state.location.search).toMatchObject({ tab: "instructions" });
    expect(screen().queryByRole("tablist", { name: "Seções da Ada" })).toBeNull();
  });

  test("the ⋯ menu drops items already shown on the unified panel", async () => {
    await go(`agents/${ADA_ID}`);
    const trigger = screen().getByRole("button", { name: "Mais ações" });
    await act(async () => {
      fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
    });
    await settle(2);
    const items = within(screen().getByRole("menu"))
      .getAllByRole("menuitem")
      .map((i) => i.textContent);
    expect(items).not.toContain("Ver memória");
    expect(items).not.toContain("Ver execuções");
    expect(items).not.toContain("Ajustes");
    expect(items).not.toContain("Publicar no Marketplace");
    // The panel's own MCP line and share line: not again in the menu.
    expect(items).not.toContain("Usar no Claude ou Gemini");
    expect(items).not.toContain("Copiar link");
    expect(items).toContain("Copiar menção (@ada)");
    expect(items).toContain("Arquivar ou apagar");
  });

  test("header edit opens only Identidade e jeito without tabs, and < Ada returns to the root list", async () => {
    await go(`agents/${ADA_ID}`);
    await act(async () => fireEvent.click(screen().getByRole("button", { name: "Editar nome e função" })));
    await settle(6);
    expect(screen().getByRole("heading", { level: 1, name: "Identidade e jeito" })).toBeTruthy();
    expect(screen().queryByRole("tablist", { name: "Seções da Ada" })).toBeNull();
    expect(document.querySelector(".agp-subnav")).toBeNull();
    expect(document.getElementById("agp-sec-budget")).toBeNull();
    await act(async () => fireEvent.click(screen().getByRole("button", { name: "Ada" })));
    await settle(4);
    expect(screen().getByRole("heading", { level: 1, name: "Ada" })).toBeTruthy();
  });

  test("collapsible Avançado drawer reveals technical rows and opens one section at a time", async () => {
    await go(`agents/${ADA_ID}`);
    const toggle = screen().getByRole("button", { name: "Avançado" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen().queryByRole("button", { name: /Quem pode editar/ })).toBeNull();
    await act(async () => fireEvent.click(toggle));
    await settle(2);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    for (const name of [
      /Quem pode editar/,
      /Computador/,
      /Acompanhar sozinho/,
      /Trabalho que ninguém pediu/,
      /Arquivar ou apagar/,
    ]) {
      expect(screen().getByRole("button", { name })).toBeTruthy();
    }
    await act(async () => fireEvent.click(screen().getByRole("button", { name: /Quem pode editar/ })));
    await settle(6);
    expect(screen().getByRole("heading", { level: 1, name: "Quem pode editar" })).toBeTruthy();
    expect(document.querySelector(".agp-subnav")).toBeNull();
    expect(document.getElementById("agp-sec-identity")).toBeNull();
  });

  test("legacy ?tab=settings without sec renders the unified root list", async () => {
    await go(`agents/${ADA_ID}?tab=settings`);
    expect(screen().getByRole("heading", { level: 1, name: "Ada" })).toBeTruthy();
    expect(screen().queryByRole("tablist", { name: "Seções da Ada" })).toBeNull();
    expect(document.querySelector(".lab-prof__rows")).toBeTruthy();
  });

  test("unsaved edits in a drill-down sub-view trigger Sair sem salvar and Continuar editando keeps the sub-view", async () => {
    await go(`c/${ENG_ID}`);
    await act(async () => requestAgentPanel(ADA_ID));
    await settle(6);
    await act(async () => fireEvent.click(screen().getByRole("button", { name: "Editar nome e função" })));
    await settle(6);
    await act(async () => fireEvent.click(screen().getByRole("button", { name: /^Editar nome:/ })));
    await act(async () => fireEvent.change(screen().getByLabelText("Nome"), { target: { value: "Ada Nova" } }));
    await act(async () => fireEvent.keyDown(screen().getByLabelText("Nome"), { key: "Enter" }));
    await settle(2);
    await act(async () => fireEvent.click(screen().getByRole("button", { name: "Ada" })));
    await settle(4);
    const dialog = screen().getByRole("dialog", { name: "Sair sem salvar?" });
    expect(dialog).toBeTruthy();
    await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Continuar editando" })));
    await settle(4);
    expect(screen().getByRole("heading", { level: 1, name: "Identidade e jeito" })).toBeTruthy();
    expect(screen().getByRole("button", { name: "Editar nome: Ada Nova" })).toBeTruthy();
  });
});

describe("Home", () => {
  test("renders Meu Mural Clean with greeting, personalize menu, and Esperando você", async () => {
    await go("home");
    expect(document.querySelector(".lab-home")).toBeTruthy();
    expect(screen().getByRole("heading", { level: 1, name: /^(Bom dia|Boa tarde|Boa noite), Walter$/ })).toBeTruthy();
    expect(screen().getByRole("button", { name: "Personalizar" })).toBeTruthy();
    expect(screen().getByRole("region", { name: "Esperando você" })).toBeTruthy();
  });

  test("differentiates multiple approvals by channel and question, and resolves working agent channel title from channelById", async () => {
    const notifications: AppNotification[] = [
      notification({
        id: "n-ap-eng",
        kind: "approval",
        waiting: true,
        actors: [{ type: "agent", id: ADA_ID }],
        source: { approvalId: "ap-eng", channelId: ENG_ID },
        latest: { title: "Publicar release" },
      }),
      notification({
        id: "n-ap-gen",
        kind: "approval",
        waiting: true,
        actors: [{ type: "agent", id: ADA_ID }],
        source: { approvalId: "ap-gen", channelId: GENERAL_ID, label: "general" },
        latest: { title: "" },
      }),
    ];
    const state = withChatPrefs(seedState({ notifications }), {});
    const eng = state.channels.find((c) => c.id === ENG_ID);
    if (eng) eng.name = "Canal de Engenharia";
    state.agentStatuses = [
      {
        agentId: ADA_ID,
        presence: "online",
        status: null,
        activeAt: new Date().toISOString(),
        work: {
          state: "working",
          ask: null,
          channelId: ENG_ID,
          channelName: "engenharia-slug",
          channelKind: "channel",
          since: new Date().toISOString(),
          runId: "run-eng-1",
          threadId: null,
          messageId: null,
          forAgentId: null,
          routine: false,
          count: 1,
        },
      },
    ];
    await go("home", state);
    const details = [...document.querySelectorAll(".lab-mural__row-detail, .lab-home__row-detail")].map(
      (el) => el.textContent,
    );
    const waiting = within(screen().getByRole("region", { name: "Esperando você" }));
    expect(
      waiting.getByRole("button", { name: /Publicar release.*Ada · Aprovação · # Canal de Engenharia.*Revisar/ }),
    ).toBeTruthy();
    expect(waiting.getByRole("button", { name: /Aprovação.*Ada · # general.*Revisar/ })).toBeTruthy();
    expect(details).toContain("# Canal de Engenharia");
    expect(details).not.toContain("# engenharia-slug");
  });
});

describe("Memória", () => {
  test("the notes on the left with a search, a note opens on the right", async () => {
    await go("memory");
    expect(screen().getByRole("heading", { level: 1, name: "Memória" })).toBeTruthy();
    expect(screen().getByRole("searchbox", { name: "Buscar nas notas" })).toBeTruthy();
    expect(screen().getByText("Escolha uma nota à esquerda.")).toBeTruthy();
  });
});
