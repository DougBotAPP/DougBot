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
  // The profile (docs/adr/doug-0055-redesign-vidro.md, the mock's "agente"): Conversar, Pode usar, Como trabalha.
  test("the profile: Conversar, Pode usar, Como trabalha, and Avançado opens Ajustes", async () => {
    const { router } = await go(`agents/${ADA_ID}`);
    expect(screen().getByRole("heading", { level: 1, name: "Ada" })).toBeTruthy();
    expect(screen().getByRole("link", { name: "Conversar" })).toBeTruthy();
    expect(screen().getByRole("region", { name: "Pode usar" })).toBeTruthy();
    const works = screen().getByRole("region", { name: "Como trabalha" });
    expect(within(works).getByRole("button", { name: /^Pede seu ok/ })).toBeTruthy();
    expect(within(works).getByRole("button", { name: /^IA/ })).toBeTruthy();
    expect(within(works).getByRole("button", { name: /já sabe/ })).toBeTruthy();
    // No setup checklist and no full front: those are one click deeper.
    expect(screen().queryByRole("button", { name: "Tarefas" })).toBeNull();
    expect(screen().queryByRole("heading", { name: "Hoje" })).toBeNull();
    await click(screen().getByRole("button", { name: /Avançado/ }));
    expect(router.state.location.search).toMatchObject({ tab: "settings" });
    expect(screen().getByRole("tablist", { name: "Seções da Ada" })).toBeTruthy();
  });

  test("Pede seu ok opens the choice right there, not a settings page", async () => {
    const { router } = await go(`agents/${ADA_ID}`);
    await click(screen().getByRole("button", { name: /^Pede seu ok/ }));
    expect(screen().getByRole("dialog", { name: "Pedidos de autorização" })).toBeTruthy();
    expect(router.state.location.pathname).toBe(`/org/${ORG_ID}/agents/${ADA_ID}`);
  });

  test("an app's switch gives it at once and takes it away after asking", async () => {
    await go(`agents/${ADA_ID}`);
    const github = () => screen().getByRole("switch", { name: "Ada pode usar GitHub" });
    expect(github().getAttribute("aria-checked")).toBe("false");
    await click(github());
    expect(screen().queryByRole("dialog")).toBeNull();
    expect(github().getAttribute("aria-checked")).toBe("true");
    await click(github());
    const ask = screen().getByRole("dialog", { name: "Tirar GitHub de Ada?" });
    // Nothing is taken until the person says so (the page sits behind the dialog, hidden to the reader).
    const behind = screen().getByRole("switch", { name: "Ada pode usar GitHub", hidden: true });
    expect(behind.getAttribute("aria-checked")).toBe("true");
    await click(within(ask).getByRole("button", { name: "Tirar" }));
    expect(github().getAttribute("aria-checked")).toBe("false");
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
    expect(rows()).toContain("Histórico");
  });

  test("Pessoas e agentes holds the people, the invitations and the roles", async () => {
    await go("settings/roles");
    expect(nav().querySelector('[aria-current="page"]')?.lastChild?.textContent).toBe("Pessoas e agentes");
    expect(tabs()).toEqual(["Membros", "GIFs e figurinhas", "Convites", "Cargos"]);
  });

  test("a section under Avançado opens by its address, with Avançado open", async () => {
    await go("settings/audit");
    const advanced = within(nav()).getByRole("button", { name: "Avançado" });
    expect(advanced.getAttribute("aria-expanded")).toBe("true");
    expect(nav().querySelector('[aria-current="page"]')?.lastChild?.textContent).toBe("Histórico");
  });

  test("Modo Dev in Geral (doug-0045's choice, renamed: docs/adr/doug-0055-redesign-vidro.md) saves it and adds Desenvolvedor", async () => {
    const { state } = await go("settings/start");
    expect(rows()).not.toContain("Desenvolvedor");
    const toggle = screen().getByRole("switch", { name: "Modo Dev" });
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    await click(toggle);
    expect(state.me?.organizations[0]?.chatPrefs).toEqual({ advanced: true });
    expect(rows()).toContain("Desenvolvedor");
  });
});
