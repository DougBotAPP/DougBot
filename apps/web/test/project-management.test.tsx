import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { act, cleanup, fireEvent, within } from "@testing-library/react";
import { createFakeApi, fakePortalOf, ORG_ID, seedLegacyState, seedState, withChatPrefs } from "./fake-api";
import { type FakePortal, portalItem } from "./fakes/portal";
import { renderApp, screen, settle } from "./render";

afterEach(() => {
  cleanup();
  localStorage.clear();
  sessionStorage.clear();
});

/*
 * Gestão de projetos turned off for a workspace (docs/adr/doug-0228-project-management-switch.md), on a server that has
 * the approval portal. `GET /me` says `portal: false` with it, as the server does.
 */

type State = ReturnType<typeof seedState>;
const server = { authConfig: { approvalPortal: true } };
const lab = () => withChatPrefs(seedState(server), {});
const full = () => seedLegacyState(server);

async function go(state: State, path: string, { on = false, permissions = undefined as string[] | undefined } = {}) {
  const org = state.me?.organizations[0];
  if (!org) throw new Error("no workspace");
  org.projectManagement = on;
  org.portal = on;
  if (permissions) org.permissions = permissions as never;
  const api = createFakeApi(state);
  (fakePortalOf.get(api) as FakePortal).items = [
    portalItem({ id: "p1", client: "acme-foods", title: "Promoção de sexta", status: "adjusting" }),
  ];
  const app = await renderApp(`/org/${ORG_ID}/${path}`, { api });
  await settle(10);
  return { ...app, api };
}

/** Every way to Gestão on the page: a link to its address, whatever draws it. */
const ways = () => document.querySelectorAll(`a[href*="/org/${ORG_ID}/portal"]`);
const toggle = () => screen().getByRole("switch", { name: /Gestão de projetos|Clientes, peças e Portal do cliente/ });

describe("Gestão de projetos turned off", () => {
  for (const [name, state] of [
    ["the default shell", lab],
    ["every option", full],
  ] as const) {
    test(`${name}: no way to it from the home, and all of them back when it is on`, async () => {
      await go(state(), "home");
      expect(ways()).toHaveLength(0);
      expect(document.body.textContent).not.toContain("Promoção de sexta");
      cleanup();
      await go(state(), "home", { on: true });
      expect(ways().length).toBeGreaterThan(0);
    });

    test(`${name}: its address says it is off, with the way to Settings`, async () => {
      const app = await go(state(), "portal");
      expect(screen().getByText("A Gestão de projetos está desligada aqui")).toBeTruthy();
      expect(screen().queryByText("Em breve")).toBeNull();
      await act(async () => fireEvent.click(screen().getByRole("link", { name: "Abrir Configurações" })));
      await settle(8);
      expect(app.router.state.location.pathname).toBe(`/org/${ORG_ID}/settings/general`);
      expect(toggle().getAttribute("aria-checked")).toBe("false");
    });

    test(`${name}: who can't configure reads who can, with no link`, async () => {
      await go(state(), "portal", { permissions: ["read", "post", "assign_work"] });
      expect(screen().getByText("Quem cuida das configurações deste workspace pode ligar.")).toBeTruthy();
      expect(screen().queryByRole("link", { name: "Abrir Configurações" })).toBeNull();
    });
  }

  test("the switch turns it on from Settings, and the place comes back", async () => {
    const app = await go(lab(), "settings");
    expect(ways()).toHaveLength(0);
    await act(async () => fireEvent.click(toggle()));
    await settle(10);
    expect(toggle().getAttribute("aria-checked")).toBe("true");
    expect(app.api).toBeTruthy();
    expect(ways().length).toBeGreaterThan(0);
  });

  test("Settings › General has it with a hint on what it takes", async () => {
    await go(full(), "settings/general", { on: true });
    const card = screen().getByRole("region", { name: "Gestão de projetos" });
    expect(within(card).getByRole("switch").getAttribute("aria-checked")).toBe("true");
    expect(within(card).getByRole("button", { name: /Gestão de projetos/ })).toBeTruthy();
  });
});
