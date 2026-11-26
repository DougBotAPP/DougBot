import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { act, cleanup, fireEvent, within } from "@testing-library/react";
import { ADA_ID, createFakeApi, ORG_ID, seedState, withChatPrefs } from "./fake-api";
import { renderApp, screen, settle } from "./render";

/*
 * Simple mode (docs/adr/doug-0045-simple-mode.md): an agent's page shows four blocks and the settings four entries,
 * Avançado holds the rest, and "Mostrar opções avançadas" in Sua conta shows everything again.
 */

afterEach(() => cleanup());

type State = ReturnType<typeof seedState>;
/** A person who never touched the choice, on a server that keeps it. */
const simple = (state: State = seedState()) => withChatPrefs(state, {});
/**
 * The same person in a personal workspace (ADR 0159): a team's workspace now gets the lab's shape and its compact
 * profile (lab-shape.test.tsx, docs/adr/doug-0045-simple-mode.md, addendum 2026-11-26), a personal one keeps simple
 * mode's four blocks.
 */
const personal = (state: State = seedState()) => {
  const org = state.me?.organizations[0];
  if (org) org.mode = "personal";
  return simple(state);
};
const go = async (path: string, state: State = simple()) => {
  const r = await renderApp(`/org/${ORG_ID}/${path}`, { api: createFakeApi(state) });
  await settle(8);
  return { ...r, state };
};
const click = async (el: Element) => {
  await act(async () => fireEvent.click(el));
  await settle(4);
};
const nav = () => screen().getByRole("navigation", { name: "Seções das configurações" });
const rows = () => [...nav().querySelectorAll(".settings__link")].map((l) => l.lastChild?.textContent);
const STRIP = '.settings__body [role="tablist"]:not([aria-label="IA e uso"])';
const tabs = () => [...document.querySelectorAll(`${STRIP} [role="tab"]`)].map((t) => t.textContent);

describe("an agent's page", () => {
  test("four blocks, the AI said exactly, and Avançado opens the rest in place, Ajustes in it", async () => {
    const { router } = await go(`agents/${ADA_ID}`, personal());
    expect(screen().getByRole("heading", { level: 1, name: "Ada" })).toBeTruthy();
    const blocks = [...document.querySelectorAll(".agf-block h2")].map((h) => h.textContent);
    expect(blocks).toEqual(["O que faz", "Pode usar", "IA", "Gasto"]);
    // What the full front shows is one click deeper.
    expect(screen().queryByRole("button", { name: "Tarefas" })).toBeNull();
    expect(screen().queryByRole("heading", { name: "Hoje" })).toBeNull();
    expect(document.querySelector(".agf-ai")?.textContent).toMatch(/^IA .+ · Modelo .+/);
    expect(screen().getByRole("button", { name: "Conectar" })).toBeTruthy();
    expect(screen().getByRole("button", { name: "Trocar" })).toBeTruthy();
    await click(screen().getByRole("button", { name: "Avançado" }));
    expect(router.state.location.search).not.toMatchObject({ tab: "settings" });
    expect(screen().getByRole("button", { name: "Avançado" }).getAttribute("aria-expanded")).toBe("true");
    expect(screen().getByRole("button", { name: "Tarefas" })).toBeTruthy();
    expect(screen().getByRole("heading", { name: "Hoje" })).toBeTruthy();
    // The blocks already say what it uses, its month and its AI: no second row of each.
    expect(document.querySelector(".agf-facts")?.textContent).not.toContain("Pode usar");
    await click(screen().getByRole("button", { name: "Ajustes" }));
    expect(router.state.location.search).toMatchObject({ tab: "settings" });
    expect(screen().getByRole("tablist", { name: "Seções da Ada" })).toBeTruthy();
  });

  test("Conectar opens the apps to connect right there, not a settings page", async () => {
    const { router } = await go(`agents/${ADA_ID}`, personal());
    await click(screen().getByRole("button", { name: "Conectar" }));
    expect(screen().getByRole("dialog", { name: "Adicionar conector" })).toBeTruthy();
    expect(router.state.location.pathname).toBe(`/org/${ORG_ID}/agents/${ADA_ID}`);
  });

  test("what it does is edited in place and saved", async () => {
    const { state } = await go(`agents/${ADA_ID}`, personal());
    const text = screen().getByRole("textbox", { name: "O que faz" }) as HTMLTextAreaElement;
    expect(text.value).toBe("Instruções de Ada.");
    expect(screen().queryByRole("button", { name: "Salvar" })).toBeNull();
    await act(async () => fireEvent.change(text, { target: { value: "Responde os clientes do site." } }));
    await click(screen().getByRole("button", { name: "Salvar" }));
    expect(state.agents.find((a) => a.id === ADA_ID)?.instructions).toBe("Responde os clientes do site.");
    expect(screen().queryByRole("button", { name: "Salvar" })).toBeNull();
  });

  test("an address with a tab still opens Ajustes there", async () => {
    await go(`agents/${ADA_ID}?tab=memory`);
    const strip = screen().getByRole("tablist", { name: "Seções da Ada" });
    expect(within(strip).getByRole("tab", { name: /Memória/, selected: true })).toBeTruthy();
  });

  test("with the choice on, the full front comes back", async () => {
    await go(`agents/${ADA_ID}`, withChatPrefs(seedState(), { advanced: true }));
    expect(screen().getByRole("button", { name: "Tarefas" })).toBeTruthy();
    expect(screen().getByRole("heading", { name: "Hoje" })).toBeTruthy();
    expect(document.querySelector(".agf-block")).toBeNull();
  });
});

describe("the settings", () => {
  test("Conta, Equipe, Apps conectados and Uso e plano, then Avançado; with no section named, the first", async () => {
    const { router } = await go("settings", simple(seedState({ authConfig: { cloud: false } })));
    expect(rows()).toEqual(["Conta", "Equipe", "Apps conectados", "Uso e plano", "Avançado"]);
    expect(nav().querySelector('[aria-current="page"]')?.lastChild?.textContent).toBe("Conta");
    expect(router.state.location.pathname).toBe(`/org/${ORG_ID}/settings`);
    await click(within(nav()).getByRole("button", { name: "Avançado" }));
    expect(rows()).toContain("Workspace");
    expect(rows()).toContain("Auditoria");
  });

  test("Equipe holds the people, the invitations and the roles", async () => {
    await go("settings/roles");
    expect(nav().querySelector('[aria-current="page"]')?.lastChild?.textContent).toBe("Equipe");
    expect(tabs()).toEqual(["Membros", "Convites", "Cargos"]);
  });

  test("a section under Avançado opens by its address, with Avançado open", async () => {
    await go("settings/audit");
    const advanced = within(nav()).getByRole("button", { name: "Avançado" });
    expect(advanced.getAttribute("aria-expanded")).toBe("true");
    expect(nav().querySelector('[aria-current="page"]')?.lastChild?.textContent).toBe("Auditoria");
  });

  test("Mostrar opções avançadas in Sua conta saves the choice and brings the usual list back", async () => {
    const { state } = await go("settings/account");
    const toggle = screen().getByRole("switch", { name: "Mostrar opções avançadas" });
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    await click(toggle);
    expect(state.me?.organizations[0]?.chatPrefs).toEqual({ advanced: true });
    expect(rows()).toContain("Workspace");
    expect(rows()).not.toContain("Equipe");
  });
});
