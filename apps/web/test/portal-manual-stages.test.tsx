import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { act, cleanup, fireEvent, within } from "@testing-library/react";
import { createFakeApi, fakePortalOf, ORG_ID, seedState } from "./fake-api";
import { type FakePortal, portalCard, portalItem } from "./fakes/portal";
import { renderApp, screen, settle } from "./render";

type State = ReturnType<typeof seedState>;

afterEach(() => {
  cleanup();
  localStorage.clear();
  sessionStorage.clear();
});

const click = async (el: Element) => {
  await act(async () => fireEvent.click(el));
  await settle(4);
};
const key = async (el: Element, k: string) => {
  await act(async () => {
    fireEvent.keyDown(el, { key: k });
    fireEvent.keyUp(el, { key: k });
  });
  await settle(3);
};
const openMenu = async (button: HTMLElement) => {
  button.focus();
  await key(button, "Enter");
  return screen().getByRole("menu");
};

const main = () => screen().getByRole("main");
const column = (name: string) => main().querySelector(`.issues-col[aria-label="${name}"]`) as HTMLElement;
const cardsIn = (name: string) =>
  [...column(name).querySelectorAll(".portal-card .issue-card__title")].map((c) => c.textContent);
const calls = (state: State, method: string) => state.calls.filter((c) => c.method === method).map((c) => c.args);

function withPortal(over?: Parameters<typeof seedState>[0]) {
  return seedState({
    authConfig: { approvalPortal: true, approvalPortalEmbedded: true },
    ...over,
  });
}

function fill(portal: FakePortal) {
  portal.clients.push("acme-foods");
  portal.accounts["acme-foods"] = {
    id: "acc-acme",
    client: "acme-foods",
    name: "Acme Foods",
    contacts: [{ id: "ct-1", name: "Lia", email: "lia@acme.test", whatsapp: null }],
    color: "green",
    locale: null,
    portalPolicy: "optional",
    link: "https://portal.test/p/abcdef",
    revoked: false,
    linkStale: false,
    createdAt: "2026-11-01T00:00:00.000Z",
  };
  portal.cards.push(
    portalCard({
      id: "c-000001",
      client: "acme-foods",
      title: "Folder de Natal",
      type: "image",
      state: "todo",
      owner: "Marina",
    }),
  );
  portal.items.push(
    portalItem({
      id: "p-posted",
      client: "acme-foods",
      title: "Reel publicado no portal",
      type: "reel",
      status: "published",
      publishedAt: "2026-11-20T10:00:00-03:00",
    }),
  );
}

async function go(path: string, state = withPortal(), setup = fill) {
  const api = createFakeApi(state);
  const portal = fakePortalOf.get(api) as FakePortal;
  setup(portal);
  const rendered = await renderApp(`/org/${ORG_ID}/${path}`, { api });
  await settle(8);
  return { ...rendered, state, portal };
}

describe("Gestão de Projetos — movimentação manual, aprovação externa, histórico e política por cliente", () => {
  test("moves a card across stages from its menu, records external approval with channel + note, and shows it in history", async () => {
    const { state } = await go("portal?client=acme-foods");

    // Open card menu and record external approval via WhatsApp + note.
    const menu = await openMenu(within(column("A produzir")).getByRole("button", { name: "Ações: Folder de Natal" }));
    await click(within(menu).getByRole("menuitem", { name: "Registrar aprovação externa" }));

    const dialog = screen().getByRole("dialog", { name: "Registrar aprovação externa" });
    fireEvent.change(within(dialog).getByRole("textbox", { name: "Observação (opcional)" }), {
      target: { value: "Cliente deu ok no grupo" },
    });
    await click(within(dialog).getByRole("button", { name: "Salvar aprovação" }));
    await settle(6);

    expect(calls(state, "portal.moveCardStage")).toEqual([
      [
        ORG_ID,
        "c-000001",
        {
          client: "acme-foods",
          stage: "approved",
          approvalChannel: "whatsapp",
          note: "Cliente deu ok no grupo",
        },
      ],
    ]);
    expect(cardsIn("Aprovado")).toContain("Folder de Natal");
    expect(column("Aprovado").textContent).toContain("Aprovado via WhatsApp");
    expect(column("Aprovado").textContent).toContain("Cliente deu ok no grupo");

    // Open the card detail dialog and verify workflow summary + structured movement history.
    await click(within(column("Aprovado")).getByRole("article", { name: "Folder de Natal" }));
    const detail = screen().getByRole("dialog", { name: "Folder de Natal" });
    expect(detail.textContent).toContain("Histórico de movimentação");
    expect(detail.textContent).toContain("Aprovação externa registrada via WhatsApp");
    expect(detail.textContent).toContain("Cliente deu ok no grupo");
  });

  test("marks a card delivered manually and displays it alongside portal-published posts in Postados", async () => {
    const { state } = await go("portal?client=acme-foods");

    const menu = await openMenu(within(column("A produzir")).getByRole("button", { name: "Ações: Folder de Natal" }));
    await click(within(menu).getByRole("menuitem", { name: "Marcar como entregue" }));
    await settle(6);

    expect(calls(state, "portal.moveCardStage").at(-1)).toEqual([
      ORG_ID,
      "c-000001",
      { client: "acme-foods", stage: "posted", approvalChannel: undefined, note: undefined },
    ]);
    expect(cardsIn("A produzir")).toEqual([]);

    // Navigate to Postados via client menu (count includes both the portal post and the manually delivered card).
    const more = await openMenu(within(main()).getByRole("button", { name: "Mais" }));
    await click(within(more).getByRole("menuitem", { name: "Postados · 2" }));
    await settle(6);

    expect(main().textContent).toContain("Reel publicado no portal");
    expect(main().textContent).toContain("Folder de Natal");
    expect(main().textContent).toContain("Entregue manualmente");
  });

  test("toggling client portal policy to required from client menu gates off-portal stages and hides external approval", async () => {
    const { state } = await go("portal?client=acme-foods");

    const more = await openMenu(within(main()).getByRole("button", { name: "Mais" }));
    await click(within(more).getByRole("menuitem", { name: "Obrigatório (somente via Portal)" }));
    await settle(6);

    expect(calls(state, "portal.setClientPortalPolicy")).toEqual([[ORG_ID, "acme-foods", "required"]]);

    // Card menu no longer offers external approval or moving past Em produção.
    const menu = await openMenu(within(column("A produzir")).getByRole("button", { name: "Ações: Folder de Natal" }));
    expect(within(menu).queryByRole("menuitem", { name: "Registrar aprovação externa" })).toBeNull();
    expect(within(menu).queryByRole("menuitem", { name: "Marcar como entregue" })).toBeNull();
    expect(within(menu).queryByRole("menuitem", { name: "Mover para Aprovado" })).toBeNull();
    expect(within(menu).getByRole("menuitem", { name: "Mover para Em produção" })).toBeTruthy();
  });

  test("PortalClientsSection in Settings displays and updates each client's portal policy", async () => {
    const { state } = await go("settings/portal");

    const select = within(main()).getByRole("combobox", { name: "Portal do cliente: Acme Foods" });
    expect(select.textContent).toContain("Opcional (movimentação livre)");
    await click(select);
    await click(screen().getByRole("option", { name: "Obrigatório (somente via Portal)" }));
    await settle(6);

    expect(calls(state, "portal.setClientPortalPolicy")).toEqual([[ORG_ID, "acme-foods", "required"]]);
  });

  test("drags a card across all columns with keyboard when portalPolicy is optional", async () => {
    const { state } = await go("portal?client=acme-foods");
    const cardEl = within(column("A produzir")).getByRole("article", { name: "Folder de Natal" });
    cardEl.focus();
    await key(cardEl, " ");
    await key(document.activeElement ?? cardEl, "ArrowRight"); // -> Em produção
    await key(document.activeElement ?? cardEl, "ArrowRight"); // -> Aguardando aprovação
    await key(document.activeElement ?? cardEl, "ArrowRight"); // -> Em ajuste
    await key(document.activeElement ?? cardEl, "ArrowRight"); // -> Aprovado
    await key(document.activeElement ?? cardEl, " ");
    await settle(6);

    expect(calls(state, "portal.moveCardStage")).toEqual([
      [ORG_ID, "c-000001", { client: "acme-foods", stage: "approved", approvalChannel: undefined, note: undefined }],
    ]);
    expect(cardsIn("Aprovado")).toContain("Folder de Natal");
  });
});
