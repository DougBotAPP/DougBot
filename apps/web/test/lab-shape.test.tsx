import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import type { AiAccounts, PlanUsage } from "@dougbot/client";
import { act, cleanup, fireEvent } from "@testing-library/react";
import {
  ADA_ID,
  createFakeApi,
  fakeMachinesOf,
  GENERAL_ID,
  LODI_ID,
  ORG_ID,
  seedState,
  withChatPrefs,
  withRightHand,
} from "./fake-api";
import { renderApp, screen, settle } from "./render";

/*
 * The lab's shape (docs/adr/doug-0045-simple-mode.md, addendum 2026-11-26): the conversations on the left, a slim rail
 * of pages on the right, the pages the lab has no place for out of it, and "Esperando por você" as the Home.
 */

afterEach(() => cleanup());

type State = ReturnType<typeof seedState>;
const go = async (path: string, state: State = withChatPrefs(seedState(), {})) => {
  const r = await renderApp(`/org/${ORG_ID}/${path}`, { api: createFakeApi(state) });
  await settle(8);
  return r;
};
const rail = () => screen().getByRole("navigation", { name: "Páginas" });
const railNames = () => [...rail().querySelectorAll(".lab-rail__button")].map((b) => b.getAttribute("aria-label"));

describe("the shell", () => {
  test("the conversations on the left, the pages in the rail, nothing the lab doesn't have", async () => {
    await go("home");
    expect(document.documentElement.dataset.shape).toBe("lab");
    const side = screen().getByRole("navigation", { name: "Navegação do workspace" });
    expect(side.classList.contains("lab-side")).toBe(true);
    expect(screen().getByRole("searchbox", { name: "Buscar" })).toBeTruthy();
    expect(screen().getByRole("tab", { name: "Todas" }).getAttribute("aria-selected")).toBe("true");
    expect(side.querySelector(`a[href$="/dm/agent/${ADA_ID}"]`)).toBeTruthy();
    // Few pages in sight, as the full app's dock was; the rest (Drive and Equipe among them) in "…". WhatsApp shows only where
    // the workspace has a number.
    expect(railNames()).toEqual([
      "Início",
      "Tarefas",
      "Apps",
      "Mais",
      expect.stringMatching(/Notificações/),
      "Configurações",
      // The workspace's Anthropic key: every AI connected is on the rail (the owner, 27 November 2026).
      "Uso das IAs: Claude, Sem dados de uso",
      expect.stringMatching(/^Conta/),
    ]);
    // One list, like a chat app's: no Grupos or Pessoas sections until the person makes a category.
    expect(side.querySelectorAll(".lab-side__heading")).toHaveLength(0);
    expect(document.querySelector(".sidebar__dock")).toBeNull();
  });

  test("Não lidas leaves only what is unread", async () => {
    await go("home");
    await act(async () => fireEvent.click(screen().getByRole("tab", { name: "Não lidas" })));
    await settle(2);
    for (const row of document.querySelectorAll(".lab-side__row")) expect(row.getAttribute("data-unread")).toBe("true");
  });

  test("a personal workspace gets the same sidebar and rail", async () => {
    const state = withChatPrefs(seedState(), {});
    const org = state.me?.organizations[0];
    if (org) org.mode = "personal";
    await go("home", state);
    expect(document.querySelector(".lab-side")).toBeTruthy();
    expect(document.querySelector(".lab-rail")).toBeTruthy();
    expect(document.querySelector(".sidebar__end")).toBeNull();
  });

  test("Modo Dev keeps the full sidebar", async () => {
    await go("home", withChatPrefs(seedState(), { advanced: true }));
    expect(document.documentElement.dataset.shape).toBeUndefined();
    expect(document.querySelector(".lab-side")).toBeNull();
    expect(document.querySelector(".lab-rail")).toBeNull();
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
  const state = withChatPrefs(seedState(), {});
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
const rings = () => [...rail().querySelectorAll<HTMLElement>(".lab-usage")];
const hoverCard = async (button: HTMLElement) => {
  await act(async () => {
    fireEvent.pointerEnter(button, { pointerType: "mouse" });
    await new Promise((r) => setTimeout(r, 300));
  });
  await settle(4);
  return screen().getByRole("dialog", { name: "Uso das IAs" });
};

describe("every AI connected over the face", () => {
  test("nothing connected: no ring", async () => {
    const state = withChatPrefs(seedState(), {});
    state.credentials = [];
    await go("home", state);
    expect(rail().querySelector(".lab-usage")).toBeNull();
  });

  test("a plan's ring right above the face: its maker's logo, an arc per window of what is left, its words in its name", async () => {
    const { router } = await onPlan("home", [TEAM], []);
    expect(railNames()).toEqual([
      "Início",
      "Tarefas",
      "Apps",
      "Mais",
      expect.stringMatching(/Notificações/),
      "Configurações",
      "Uso das IAs: Claude Team, 5 horas 0% restante, Semana 60% restante",
      expect.stringMatching(/^Conta/),
    ]);
    const ring = rings()[0] as HTMLElement;
    expect(ring.nextElementSibling?.matches(".lab-rail__me")).toBe(true);
    expect(ring.dataset.level).toBe("limited");
    expect(ring.querySelector(".ac-brand")?.getAttribute("data-mark")).toBe("claude");
    // The week outside with 60% left, the 5 hours inside with nothing left: its track alone, as the lab draws it.
    expect(ring.querySelectorAll(".lab-usage__track")).toHaveLength(2);
    expect(
      [...ring.querySelectorAll(".lab-usage__arc")].map((a) => [
        a.getAttribute("r"),
        a.getAttribute("stroke-dasharray"),
        a.getAttribute("data-level"),
      ]),
    ).toEqual([["15.875", "60 100", "ok"]]);
    // A click opens Uso, as the lab's ring does.
    await act(async () => fireEvent.click(ring));
    await settle(4);
    expect(router.state.location.pathname).toBe(`/org/${ORG_ID}/settings/usage`);
  });

  test("its card, as the lab's: the plan's name and a row per window with what is left; opening it reads the usage again", async () => {
    const { state } = await onPlan("home", [TEAM], []);
    const asked = () => state.calls.filter((c) => c.method === "machines.refreshAccountUsage").length;
    const before = asked();
    const card = await hoverCard(rings()[0] as HTMLElement);
    expect(card.querySelector(".lab-usage__name")?.textContent).toBe("Claude Team");
    expect(
      [...card.querySelectorAll(".lab-usage__window")].map((w) => [
        w.querySelector(".lab-usage__label")?.textContent,
        w.querySelector(".lab-usage__pct")?.textContent,
        w.getAttribute("data-level"),
      ]),
    ).toEqual([
      ["5 horas", "0% restante", "limited"],
      ["Semana", "60% restante", "ok"],
    ]);
    expect((card.querySelectorAll(".lab-usage__fill")[1] as HTMLElement).style.inlineSize).toBe("60%");
    expect(card.querySelector("button")).toBeNull();
    expect(asked()).toBe(before + 1);
  });

  test("an API key is listed too: its logo in the bare track, no arc, and in the card a line that it tells no usage", async () => {
    await onPlan("home", [], [key("openai", "OpenAI da Acme")]);
    const [ring] = rings();
    expect(ring?.getAttribute("aria-label")).toBe("Uso das IAs: OpenAI, Sem dados de uso");
    expect(ring?.querySelector(".ac-brand")?.getAttribute("data-mark")).toBe("openai");
    expect(ring?.querySelectorAll(".lab-usage__track")).toHaveLength(1);
    expect(ring?.querySelector(".lab-usage__arc")).toBeNull();
    const card = await hoverCard(ring as HTMLElement);
    expect(card.querySelector(".lab-usage__window")).toBeNull();
    expect(card.querySelector(".lab-usage__name")?.textContent).toBe("OpenAI");
    expect(card.querySelector(".lab-usage__meta")?.textContent).toBe("Sem dados de uso");
    expect(card.querySelector(".lab-usage__value")?.textContent).toBe("Não informado");
  });

  test("several AIs: a ring each, each with its maker's logo", async () => {
    await onPlan("home", [TEAM, CODEX], [key("deepseek"), key("gemini")]);
    expect(rings().map((r) => r.querySelector(".ac-brand")?.getAttribute("data-mark"))).toEqual([
      "claude",
      "openai",
      "deepseek",
      "gemini",
    ]);
    expect(rings().map((r) => r.dataset.level)).toEqual(["limited", "almost", "ok", "ok"]);
  });

  test("more AIs than places: one ring per maker, its card listing each of them", async () => {
    await onPlan("home", [TEAM], [key("anthropic"), key("openai"), key("deepseek"), key("gemini"), key("zai")]);
    expect(rings()).toHaveLength(5);
    expect(rail().querySelector(".lab-usage--more")).toBeNull();
    const card = await hoverCard(rings()[0] as HTMLElement);
    expect([...card.querySelectorAll(".lab-usage__name")].map((n) => n.textContent)).toEqual(["Claude Team", "Claude"]);
  });

  test('more makers than places: the tightest keep their rings, one more counts the rest as "+N"', async () => {
    await onPlan(
      "home",
      [TEAM],
      [key("openai"), key("deepseek"), key("gemini"), key("zai"), key("minimax"), key("moonshot")],
    );
    const shown = rings();
    expect(shown).toHaveLength(5);
    expect(shown[0]?.querySelector(".ac-brand")?.getAttribute("data-mark")).toBe("claude");
    const more = shown[4] as HTMLElement;
    expect(more.matches(".lab-usage--more")).toBe(true);
    expect(more.querySelector(".lab-usage__count")?.textContent).toBe("+3");
    expect(more.querySelector(".lab-usage__arc")).toBeNull();
    const card = await hoverCard(more);
    expect(card.querySelectorAll(".lab-usage__plan")).toHaveLength(3);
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
  test("the Doug first among the pinned, as a row; what I pinned next; then the rest", async () => {
    const state = withChatPrefs(withRightHand(seedState()), {});
    state.sidebarView = {
      agentSort: "recent",
      showAllAgents: false,
      pins: { agents: [], channels: [GENERAL_ID], people: [] },
      hiddenAgents: [],
    };
    await go("home", state);
    const pinned = screen().getByRole("list", { name: "Fixado no topo" });
    const items = [...pinned.querySelectorAll(":scope > .lab-side__item")];
    expect(items[0]?.getAttribute("data-doug")).toBe("true");
    expect(items[0]?.querySelector("a")?.getAttribute("href")).toEndWith(`/dm/agent/${LODI_ID}`);
    expect(items[1]?.querySelector("a")?.getAttribute("href")).toEndWith(`/c/${GENERAL_ID}`);
    expect(document.querySelector(".lab-side__doug")).toBeNull();
  });

  test("a category of my own is a section, with what I put in it", async () => {
    const state = withChatPrefs(seedState(), {});
    state.sidebarView = {
      agentSort: "recent",
      showAllAgents: false,
      pins: { agents: [], channels: [], people: [] },
      hiddenAgents: [],
      folders: [{ id: "f1", name: "Clientes", items: [`a:${ADA_ID}`] }],
    };
    await go("home", state);
    const section = screen().getByRole("region", { name: "Clientes" });
    expect(section.querySelector(`a[href$="/dm/agent/${ADA_ID}"]`)).toBeTruthy();
    // The rest under "Conversas", Ada no longer there.
    const rest = screen().getByRole("region", { name: "Conversas" });
    expect(rest.querySelector(`a[href$="/dm/agent/${ADA_ID}"]`)).toBeNull();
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
    await act(async () => fireEvent.click(screen().getByRole("button", { name: /Instruções/ })));
    await settle(4);
    expect(router.state.location.search).toMatchObject({ tab: "instructions" });
  });
});

describe("Home", () => {
  test("is Esperando por você", async () => {
    await go("home");
    expect(screen().getByRole("heading", { level: 1, name: "Esperando por você" })).toBeTruthy();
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
