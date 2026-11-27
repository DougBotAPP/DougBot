import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import type { AiAccounts, PlanUsage } from "@dougbot/client";
import { act, cleanup, fireEvent, within } from "@testing-library/react";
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
    // Few pages in sight, as the full app's dock was; the rest in "…".
    expect(railNames()).toEqual([
      "Início",
      "Drive",
      "Equipe",
      "Mais",
      expect.stringMatching(/Notificações/),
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
    { kind: "five_hour", usedPercent: fiveHour, resetsAt: "2099-01-01T15:40:00.000Z" },
    { kind: "seven_day", usedPercent: week, resetsAt: "2099-01-04T09:00:00.000Z" },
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
const onPlan = async (path: string, accounts: AiAccounts["accounts"] = [TEAM]) => {
  const state = withChatPrefs(seedState(), {});
  for (const a of state.agents) a.brain = { kind: "claude_code", model: "Sonnet", account: "Claude Team" };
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

describe("the AI over the face", () => {
  test("no plan says its limits: no ring", async () => {
    await go("home");
    expect(rail().querySelector(".lab-usage")).toBeNull();
  });

  test("a plan's ring right above the face: its maker's logo, an arc per window, its words in its name", async () => {
    const { router } = await onPlan("home");
    expect(railNames()).toEqual([
      "Início",
      "Drive",
      "Equipe",
      "Mais",
      expect.stringMatching(/Notificações/),
      expect.stringMatching(/^Uso das IAs: Claude Team, No limite até .*, 5 horas 100%, Semana 40%$/),
      expect.stringMatching(/^Conta/),
    ]);
    const ring = rail().querySelector(".lab-usage") as HTMLElement;
    expect(ring.nextElementSibling?.matches(".lab-rail__me")).toBe(true);
    expect(ring.dataset.level).toBe("limited");
    expect(ring.querySelector(".ac-brand")?.getAttribute("data-mark")).toBeTruthy();
    // The week outside, the 5 hours inside, each filled by its use.
    const arcs = [...ring.querySelectorAll(".lab-usage__arc")];
    expect(
      arcs.map((a) => [a.getAttribute("r"), a.getAttribute("stroke-dasharray"), a.getAttribute("data-level")]),
    ).toEqual([
      ["15.875", "40 100", "ok"],
      ["11.375", "100 100", "limited"],
    ]);
    // A click opens Uso, as the lab's ring does.
    await act(async () => fireEvent.click(ring));
    await settle(4);
    expect(router.state.location.pathname).toBe(`/org/${ORG_ID}/settings/usage`);
  });

  test("its card: each plan, its state and a row per window, and a way to look the usage up again", async () => {
    const { state } = await onPlan("home");
    const ring = rail().querySelector(".lab-usage") as HTMLElement;
    await act(async () => {
      fireEvent.pointerEnter(ring, { pointerType: "mouse" });
      await new Promise((r) => setTimeout(r, 300));
    });
    await settle(4);
    const card = screen().getByRole("dialog", { name: "Uso das IAs" });
    expect(card.querySelector(".lab-usage__name")?.textContent).toBe("Claude Team");
    expect(card.querySelector(".lab-usage__state")?.textContent).toMatch(/^No limite até /);
    expect(
      [...card.querySelectorAll(".lab-usage__window")].map((w) => w.querySelector(".lab-usage__pct")?.textContent),
    ).toEqual(["100%", "40%"]);
    const asked = () => state.calls.filter((c) => c.method === "machines.refreshAccountUsage").length;
    const before = asked();
    expect(before).toBeGreaterThan(0);
    await act(async () => fireEvent.click(within(card).getByRole("button", { name: "Ver o uso de novo" })));
    expect(asked()).toBe(before + 1);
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
