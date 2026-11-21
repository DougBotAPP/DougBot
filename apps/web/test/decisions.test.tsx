import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import type { AppNotification } from "@dougbot/client";
import { act, cleanup, fireEvent, within } from "@testing-library/react";
import { ADA_ID, ATLAS_ID, createFakeApi, ENG_ID, fakePortalOf, ORG_ID, seedState } from "./fake-api";
import { notification } from "./fakes/notifications";
import { type FakePortal, portalCard, portalItem } from "./fakes/portal";
import { renderApp, screen, settle } from "./render";

afterEach(() => {
  cleanup();
  localStorage.clear();
  sessionStorage.clear();
});

const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
const PICTURE = "11111111-1111-4111-8111-111111111111";

/** One of each kind of thing that waits: an approval, a secret to give, a spending limit and a question. */
function inbox(): AppNotification[] {
  return [
    notification({
      id: "n-ap",
      kind: "approval",
      waiting: true,
      actors: [{ type: "agent", id: ADA_ID }],
      source: { approvalId: "ap-merge", channelId: ENG_ID },
      latest: { title: "Merge PR #42 into main" },
      createdAt: ago(30),
    }),
    notification({
      id: "n-secret",
      kind: "secret_request",
      waiting: true,
      actors: [{ type: "agent", id: ATLAS_ID }],
      source: { channelId: ENG_ID, messageId: "m-1" },
      latest: { title: "Senha do painel", text: "Para entrar no painel de vendas." },
      createdAt: ago(20),
    }),
    notification({
      id: "n-budget",
      kind: "team_watch",
      waiting: true,
      actors: [{ type: "agent", id: ATLAS_ID }],
      source: {},
      latest: { reason: "budget_out", names: ["Atlas"], text: "Atlas parou: o orçamento do mês acabou." },
      createdAt: ago(10),
    }),
    notification({
      id: "n-q",
      kind: "agent_question",
      waiting: true,
      actors: [{ type: "agent", id: ADA_ID }],
      source: { channelId: ENG_ID, messageId: "m-2", questionId: "q-1" },
      latest: { text: "Publico hoje ou espero a revisão?" },
      createdAt: ago(5),
    }),
    // The proposals' pointer: the team's ideas list them, so no row of its own.
    notification({ id: "n-prop", kind: "proposal_waiting", waiting: true, actors: [{ type: "agent", id: ADA_ID }] }),
  ];
}

/** The seed with the inbox, the merge carrying a carousel's picture, and the deploy decided. */
function state(notifications = inbox()) {
  const s = seedState({ notifications, authConfig: { approvalPortal: true } });
  for (const a of s.approvals) {
    if (a.id === "ap-merge") a.params = { type: "carousel", artifact_ids: [PICTURE] };
    if (a.id === "ap-deploy") a.status = "approved";
  }
  return s;
}

const go = async (s = state(), seed?: (portal: FakePortal) => void) => {
  const api = createFakeApi(s);
  if (seed) seed(fakePortalOf.get(api) as FakePortal);
  await renderApp(`/org/${ORG_ID}/waiting`, { api });
  await settle(10);
  return { api, state: s };
};
const click = async (el: Element) => {
  await act(async () => fireEvent.click(el));
  await settle(6);
};
const rows = () => [...document.querySelectorAll<HTMLElement>(".dc-section--first [data-n]")];
const chip = (name: string | RegExp) =>
  within(screen().getByRole("group", { name: "Mostrar" })).getByRole("button", { name });

describe("Decisões (docs/adr/doug-0055-redesign-vidro.md §9)", () => {
  test("the chips sort what waits by what it asks, Tudo counts it all, and the search finds a row by its words", async () => {
    await go();
    expect(
      rows()
        .map((r) => r.dataset.n)
        .sort(),
    ).toEqual(["n-ap", "n-budget", "n-q", "n-secret"]);
    expect(chip("Tudo · 4").getAttribute("aria-pressed")).toBe("true");

    await click(chip("Aprovar"));
    expect(rows().map((r) => r.dataset.n)).toEqual(["n-ap"]);
    await click(chip("Conectar"));
    expect(rows().map((r) => r.dataset.n)).toEqual(["n-secret"]);
    await click(chip("Gastos"));
    expect(rows().map((r) => r.dataset.n)).toEqual(["n-budget"]);

    await click(chip("Tudo · 4"));
    const search = screen().getByRole("searchbox", { name: "Procurar" });
    await act(async () => fireEvent.change(search, { target: { value: "PAINEL" } }));
    await settle(2);
    expect(rows().map((r) => r.dataset.n)).toEqual(["n-secret"]);
    await act(async () => fireEvent.change(search, { target: { value: "nada disso" } }));
    await settle(2);
    expect(rows()).toHaveLength(0);
    expect(document.querySelector(".nt")?.textContent).toContain("Nada aqui.");
    await click(screen().getByRole("button", { name: "Mostrar tudo" }));
    expect(rows()).toHaveLength(4);
  });

  test("an approval's row: the post's picture, who · where · when, and Aprovar decides it as the card's own", async () => {
    const { state: s } = await go();
    const row = document.querySelector<HTMLElement>('[data-n="n-ap"]') as HTMLElement;
    const img = row.querySelector(".dc-row__lead img") as HTMLImageElement;
    expect(img.getAttribute("src")).toContain(PICTURE);
    expect(row.querySelector(".dc-row__meta")?.textContent).toMatch(/^Ada · eng · /);
    const approve = row.querySelector(".dc-row__act button") as HTMLButtonElement;
    expect(approve.classList.contains("ac-btn--primary")).toBe(true);
    await click(approve);
    expect(s.calls.some((c) => c.method === "approvals.approve" && c.args[1] === "ap-merge")).toBe(true);
  });

  test("a click on a row opens its whole card under it, with every way to answer it, and another folds it", async () => {
    await go();
    const row = document.querySelector<HTMLElement>('[data-n="n-ap"]') as HTMLElement;
    const main = row.querySelector(".dc-row__main") as HTMLButtonElement;
    expect(main.getAttribute("aria-expanded")).toBe("false");
    await click(main);
    expect(main.getAttribute("aria-expanded")).toBe("true");
    const card = row.querySelector(".dc-item__card") as HTMLElement;
    expect(within(card).getByRole("button", { name: "Agora não" })).toBeTruthy();
    // Remind me later and Done stay on the card.
    expect(within(card).getByRole("button", { name: "Lembrar depois" })).toBeTruthy();
    expect(within(card).getByRole("button", { name: "Feito" })).toBeTruthy();
    // The card is not a second item for the keys.
    expect(card.querySelector("[data-n]")).toBeNull();
    await click(main);
    expect(row.querySelector(".dc-item__card")).toBeNull();
  });

  test("a question's row: Responder opens its card with the composer", async () => {
    await go();
    const row = document.querySelector<HTMLElement>('[data-n="n-q"]') as HTMLElement;
    await click(within(row).getByRole("button", { name: "Responder" }));
    expect(row.querySelector(".dc-item__card textarea")).toBeTruthy();
  });

  test("the clients' change requests: one row per request, Passar p/ the agent that made the piece first, Abrir beside it", async () => {
    const seeded = state([]);
    // Vento Sul's group, with its agent: the request nobody holds on the card goes to that agent.
    const VENTO_ID = "00000000-0000-4000-8000-00000000ve01";
    seeded.channels.push({
      id: VENTO_ID,
      name: "vento-sul",
      topic: "",
      visibility: "public",
      isMember: true,
      createdAt: new Date().toISOString(),
    });
    seeded.channelMembers[VENTO_ID] = [{ type: "agent", id: ATLAS_ID }];
    const { state: s } = await go(seeded, (portal) => {
      portal.items = [
        portalItem({
          id: "p2",
          client: "acme-foods",
          title: "Promoção de sexta",
          type: "carousel",
          status: "adjust_requested",
          lastNote: { at: ago(60), by: "Joana", text: "Pode ser num verde mais claro?" },
        }),
        portalItem({
          id: "p3",
          client: "vento-sul",
          title: "Vídeo da Vista Mar",
          status: "adjusting",
          lastNote: { at: ago(180), by: "Rui", text: "Trocar a música do vídeo" },
        }),
        portalItem({ id: "p4", client: "vento-sul", title: "Sem pedido", status: "seen" }),
      ];
      portal.cards = [
        portalCard({
          id: "c-000001",
          client: "acme-foods",
          title: "Promoção de sexta",
          type: "carousel",
          item: "p2",
          members: [ADA_ID],
        }),
      ];
    });
    const section = screen().getByRole("region", { name: "Pedidos de alteração dos clientes" });
    const items = within(section).getAllByRole("listitem");
    expect(items).toHaveLength(2);
    // The latest first: what they asked, the client, the piece and when.
    expect(items[0]?.querySelector(".dc-row__title")?.textContent).toBe("“Pode ser num verde mais claro?”");
    expect(items[0]?.querySelector(".dc-row__meta")?.textContent).toBe("Acme Foods · carrossel · há 1 h");
    expect(items[1]?.querySelector(".dc-row__meta")?.textContent).toBe("Vento Sul · reel · há 3 h");
    // The rest of the row opens the card on its board.
    expect(items[0]?.querySelector("a.dc-row__main")?.getAttribute("href")).toBe(
      `/org/${ORG_ID}/portal?client=acme-foods&card=c-000001`,
    );
    // Abrir, in glass beside the hand-off, opens it there too; a post nobody holds on its client's board.
    expect(
      within(items[0] as HTMLElement)
        .getByRole("link", { name: /Abrir/ })
        .getAttribute("href"),
    ).toBe(`/org/${ORG_ID}/portal?client=acme-foods&card=c-000001`);
    const open = within(items[1] as HTMLElement).getByRole("link", { name: /Abrir/ });
    expect(open.getAttribute("href")).toBe(`/org/${ORG_ID}/portal?client=vento-sul`);
    // Nobody on it: the client's group's agent takes it.
    expect(within(items[1] as HTMLElement).getByRole("button", { name: "Passar p/ Atlas" })).toBeTruthy();

    const pass = within(items[0] as HTMLElement).getByRole("button", { name: "Passar p/ Ada" });
    // The lime one, the row's primary action (the mock's "Passar p/ Rosa").
    expect(pass.classList.contains("ac-btn--primary")).toBe(true);
    await click(pass);
    expect(s.calls.find((c) => c.method === "dms.open")?.args[1]).toEqual({ agentId: ADA_ID });
    const post = s.calls.find((c) => c.method === "chat.post");
    expect((post?.args[2] as { body: string } | undefined)?.body).toBe(
      "O cliente Acme Foods pediu uma alteração em “Promoção de sexta”:\n\n> Pode ser num verde mais claro?",
    );
    const sent = within(items[0] as HTMLElement).getByRole("button", { name: /Passado p\/ Ada/ });
    expect((sent as HTMLButtonElement).disabled).toBe(true);
  });

  test("the team's ideas: what the agents propose, one row each with Aceitar; the proposals' pointer has no row", async () => {
    const { state: s } = await go();
    expect(document.querySelector('[data-n="n-prop"]')).toBeNull();
    const section = screen().getByRole("region", { name: "Ideias do time" });
    const items = within(section).getAllByRole("listitem");
    expect(items).toHaveLength(2);
    expect(within(section).getByRole("link", { name: "Ver todas" }).getAttribute("href")).toBe(
      `/org/${ORG_ID}/proposals`,
    );
    await click(within(items[0] as HTMLElement).getByRole("button", { name: "Aceitar" }));
    expect(s.calls.some((c) => c.method === "proposals.accept")).toBe(true);
  });

  test("the old views keep their addresses: Pedidos and Propostas are chips that go there", async () => {
    await go();
    const chips = screen().getByRole("group", { name: "Mostrar" });
    expect(within(chips).getByRole("link", { name: "Pedidos" }).getAttribute("href")).toBe(`/org/${ORG_ID}/approvals`);
    expect(within(chips).getByRole("link", { name: "Propostas" }).getAttribute("href")).toBe(
      `/org/${ORG_ID}/proposals`,
    );
  });
});
