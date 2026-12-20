import { afterEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { type AppNotification, keys } from "@dougbot/client";
import { act, cleanup, fireEvent, within } from "@testing-library/react";
import { ideaHeadline } from "../src/pages/Decisions";
import { ADA_ID, ATLAS_ID, createFakeApi, ENG_ID, fakePortalOf, ORG_ID, seedLegacyState } from "./fake-api";
import { notification } from "./fakes/notifications";
import { type FakePortal, portalCard, portalItem } from "./fakes/portal";
import { renderApp, screen, settle } from "./render";

afterEach(() => {
  cleanup();
  localStorage.clear();
  sessionStorage.clear();
  setSystemTime();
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
  const s = seedLegacyState({ notifications, authConfig: { approvalPortal: true } });
  for (const a of s.approvals) {
    if (a.id === "ap-merge") a.params = { type: "carousel", artifact_ids: [PICTURE] };
    if (a.id === "ap-deploy") a.status = "approved";
  }
  return s;
}

const go = async (s = state(), seed?: (portal: FakePortal) => void) => {
  const api = createFakeApi(s);
  if (seed) seed(fakePortalOf.get(api) as FakePortal);
  const { router, services } = await renderApp(`/org/${ORG_ID}/waiting`, { api });
  await settle(10);
  return { api, state: s, router, services };
};
const click = async (el: Element) => {
  await act(async () => fireEvent.click(el));
  await settle(6);
};
const rows = () => [...document.querySelectorAll<HTMLElement>(".dc-section--first [data-n]")];
const chip = (name: string | RegExp) =>
  within(screen().getByRole("group", { name: "Mostrar" })).getByRole("button", { name });
/** Tudo, whose count is the one the sidebar's Decisões says (`useDecisionsCount`). */
const tudo = () => chip(/^Tudo · \d+$/);
const sidebarCount = () =>
  document.querySelector('.places a[href$="/waiting"] .places__count')?.textContent?.trim() ?? null;

describe("Decisões rápidas", () => {
  const sample = (text = "Qual capa?") => {
    const choices = ["Verde", "Azul"];
    const question = {
      id: "q-1",
      agentId: ADA_ID,
      channelId: ENG_ID,
      threadId: null,
      messageId: "m-q",
      text,
      choices,
      status: "open",
      answer: null,
      answeredByUserId: null,
    };
    const data = state([
      ...inbox().filter((notice) => notice.kind !== "agent_question"),
      notification({
        id: "n-q",
        kind: "agent_question",
        waiting: true,
        actors: [{ type: "agent", id: ADA_ID }],
        source: { channelId: ENG_ID, questionId: question.id },
        latest: { text, suggestions: choices },
      }),
    ]);
    data.messages.push({
      id: question.messageId,
      channelId: ENG_ID,
      threadId: null,
      author: { type: "agent", id: ADA_ID },
      body: "",
      mentionedAgentIds: [],
      agentRunId: "r-1",
      meta: { question },
      createdAt: ago(25),
    });
    return data;
  };
  const enter = () => click(screen().getByRole("button", { name: "Tenho 90 segundos" }));
  const dialog = () => within(screen().getByRole("dialog", { name: "Decisões rápidas" }));
  const choose = (name: string | RegExp) => click(dialog().getByRole("button", { name }));
  const withApproval = () => {
    const data = sample();
    const request = data.approvals.find((approval) => approval.id === "ap-merge");
    if (!request) throw new Error("Missing request");
    Object.assign(request, {
      tool: "list_items",
      scope: "read",
      title: "Listar peças",
      detail: "Catálogo",
      routine: true,
      params: {},
    });
    return { data, request };
  };

  test("only offers eligible decisions, and skipping, revisiting and stopping never decide them", async () => {
    const { state: data } = await go(sample());
    await enter();
    expect(dialog().getByRole("radio", { name: "90 s" }).getAttribute("aria-checked")).toBe("true");
    expect(dialog().getByText("Qual capa?")).toBeTruthy();
    expect(dialog().getByText("1 / 1")).toBeTruthy();
    await choose("Decidir depois");
    expect(dialog().getByText("Decisões tomadas: 0 · Para depois: 1")).toBeTruthy();
    await choose("Rever a que pulei");
    await choose("Parar por aqui");
    expect(dialog().getByText("O que você não decidiu continua na lista.")).toBeTruthy();
    expect(
      data.calls.filter(({ method }) =>
        /^(questions\.|approvals\.(approve|refuse)|notifications\.(snooze|done))/.test(method),
      ),
    ).toEqual([]);
  });

  test("can lengthen a short round and only counts an answer after the server confirms it", async () => {
    const data = sample(`Capa ${"alternativa".repeat(22)}?`);
    let release!: () => void;
    data.answerHold = new Promise<void>((resolve) => {
      release = resolve;
    });
    await go(data);
    await enter();
    await click(dialog().getByRole("radio", { name: "30 s" }));
    expect(dialog().getByText(/precisam de mais tempo/)).toBeTruthy();
    await click(dialog().getByRole("radio", { name: "3 min" }));
    await choose(/Verde/);
    expect(dialog().getByRole("button", { name: "Decidir depois" }).hasAttribute("disabled")).toBe(true);
    await act(async () => release());
    await settle(8);
    expect(data.calls.filter(({ method }) => method === "questions.answer").map(({ args }) => args)).toEqual([
      [ORG_ID, "q-1", { choice: "Verde" }],
    ]);
    expect(dialog().getByText("Decisões tomadas: 1 · Para depois: 0")).toBeTruthy();
    expect(dialog().getByText("Verde")).toBeTruthy();
  });

  test("a race with someone else's answer shows the failure rather than a success", async () => {
    const data = sample();
    data.answeredElsewhere = new Set(["q-1"]);
    await go(data);
    await enter();
    await choose(/Azul/);
    expect(dialog().getByRole("alert").textContent).toContain("já foi respondida");
    expect(dialog().queryByText(/Decisões tomadas: 1/)).toBeNull();
  });

  test("uses the existing approval card, not a bulk or permanent approval", async () => {
    const { data } = withApproval();
    await go(data);
    await enter();
    await choose("Decidir depois");
    expect(dialog().queryByText(/Aprovar sempre|Mudar quando perguntar/)).toBeNull();
    await choose("Aprovar");
    expect(data.calls.filter(({ method }) => method === "approvals.approve")).toHaveLength(1);
    expect(dialog().getByText("Decisões tomadas: 1 · Para depois: 1")).toBeTruthy();
    await choose("Rever a que pulei");
    expect(dialog().getByText("Qual capa?")).toBeTruthy();
  });

  test("a permission revoked mid-round removes the request without counting it as my decision", async () => {
    const { data, request } = withApproval();
    const { services } = await go(data);
    await enter();
    await choose("Decidir depois");
    expect(dialog().getByText("Aprovar")).toBeTruthy();
    request.canDecide = false;
    await act(async () => services.queryClient.invalidateQueries({ queryKey: keys.approvals(ORG_ID) }));
    await settle(6);
    expect(dialog().queryByText("Aprovar")).toBeNull();
    expect(dialog().getByText("Decisões tomadas: 0 · Para depois: 1")).toBeTruthy();
  });

  test("mentions only the meeting time before my next appointment", async () => {
    const api = createFakeApi(sample());
    await api.calendar.create(ORG_ID, {
      title: "Reunião confidencial",
      start: ago(-4),
      end: ago(-30),
      recurrence: "none",
      participants: [{ type: "person", id: "other" }],
    });
    await renderApp(`/org/${ORG_ID}/waiting`, { api });
    await settle(10);
    expect(screen().getByText(/Sua reunião começa às/)).toBeTruthy();
    expect(document.querySelector(".quick-invite")?.textContent).not.toContain("confidencial");
  });
});

describe("Decisões (docs/adr/doug-0055-redesign-vidro.md §9)", () => {
  test("the chips sort what waits by what it asks, Tudo counts it all, and the search finds a row by its words", async () => {
    await go();
    expect(
      rows()
        .map((r) => r.dataset.n)
        .sort(),
    ).toEqual(["n-ap", "n-budget", "n-q", "n-secret"]);
    expect(tudo().getAttribute("aria-pressed")).toBe("true");
    // One count everywhere: Tudo says what the sidebar's Decisões says.
    expect(tudo().textContent).toBe(`Tudo · ${sidebarCount()}`);

    await click(chip("Aprovar"));
    expect(rows().map((r) => r.dataset.n)).toEqual(["n-ap"]);
    await click(chip("Conectar"));
    expect(rows().map((r) => r.dataset.n)).toEqual(["n-secret"]);
    await click(chip("Gastos"));
    expect(rows().map((r) => r.dataset.n)).toEqual(["n-budget"]);

    await click(tudo());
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

  test("what a row's button says isn't said again on a chip beside it", async () => {
    await go(
      state([
        notification({
          id: "n-limit",
          kind: "usage_limit",
          waiting: true,
          actors: [{ type: "agent", id: ADA_ID }],
          source: {},
          latest: { text: "Ada chegou ao limite do mês." },
          createdAt: ago(2),
        }),
      ]),
    );
    const row = document.querySelector<HTMLElement>('[data-n="n-limit"]') as HTMLElement;
    expect(row.querySelector(".dc-row__act")?.textContent).toBe("Revisar limite");
    expect(row.querySelector(".dc-row__need")).toBeNull();
  });

  test("a click on a row opens its whole card under it, with every way to answer it, and another folds it", async () => {
    await go();
    const row = document.querySelector<HTMLElement>('[data-n="n-ap"]') as HTMLElement;
    const main = row.querySelector(".dc-row__main") as HTMLButtonElement;
    expect(main.getAttribute("aria-expanded")).toBe("false");
    await click(main);
    expect(main.getAttribute("aria-expanded")).toBe("true");
    const card = row.querySelector(".dc-item__card") as HTMLElement;
    expect(within(card).getByRole("button", { name: "Recusar" })).toBeTruthy();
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

  test("the clients' change requests: one row per request that opens the piece, Passar p/ the agent that made it first", async () => {
    // Mid-afternoon, so "an hour ago" is today at any hour the suite runs ("ontem" just after midnight).
    const afternoon = new Date();
    afternoon.setHours(15, 0, 0, 0);
    setSystemTime(afternoon);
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
    // No Abrir beside it (the row opens it, as the mock); a post nobody holds opens on its client's board.
    expect(within(items[0] as HTMLElement).queryByRole("link", { name: /Abrir/ })).toBeNull();
    expect(items[1]?.querySelector("a.dc-row__main")?.getAttribute("href")).toBe(
      `/org/${ORG_ID}/portal?client=vento-sul`,
    );
    // Nobody on it: the client's group's agent takes it.
    expect(within(items[1] as HTMLElement).getByRole("button", { name: "Passar p/ Atlas" })).toBeTruthy();

    const pass = within(items[0] as HTMLElement).getByRole("button", { name: "Passar p/ Ada" });
    // Quiet as the mock's "Passar p/ Rosa": the lime is for Aprovar.
    expect(pass.classList.contains("ac-btn--primary")).toBe(false);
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
    // Every idea is behind the head's "···" (Propostas de melhoria), as the mock: no "Ver todas" in the section.
    expect(within(section).queryByRole("link", { name: "Ver todas" })).toBeNull();
    await click(within(items[0] as HTMLElement).getByRole("button", { name: "Aceitar" }));
    expect(s.calls.some((c) => c.method === "proposals.accept")).toBe(true);
  });

  test("an idea that is a routine to make says Criar rotina, and pressing it accepts it (the server makes the routine); a plain one keeps Aceitar", async () => {
    const s = state();
    const routineIdea = s.proposals.find((p) => p.status === "pending" && p.canDecide);
    if (!routineIdea) throw new Error("no idea");
    routineIdea.routine = { name: "Relatório toda sexta" };
    await go(s);
    const section = screen().getByRole("region", { name: "Ideias do time" });
    const row = within(section)
      .getAllByRole("listitem")
      .find((li) => within(li).queryByRole("button", { name: "Criar rotina" })) as HTMLElement;
    expect(row).toBeTruthy();
    expect(within(section).getAllByRole("button", { name: "Aceitar" })).toHaveLength(1);
    await click(within(row).getByRole("button", { name: "Criar rotina" }));
    expect(s.calls.find((c) => c.method === "proposals.accept")?.args[1]).toBe(routineIdea.id);
    expect(screen().getByText("Rotina criada.")).toBeTruthy();
    // Decided, it leaves the team's ideas.
    expect(within(section).queryByRole("button", { name: "Criar rotina" })).toBeNull();
  });

  test("the chips are the mock's four and the head ends on the search; what was decided is in Ferramentas › Mais", async () => {
    const { router } = await go();
    const chips = screen().getByRole("group", { name: "Mostrar" });
    expect(within(chips).queryAllByRole("link")).toHaveLength(0);
    expect(
      within(chips)
        .getAllByRole("button")
        .map((b) => b.textContent),
    ).toEqual([tudo().textContent, "Aprovar", "Conectar", "Gastos"]);
    // Nothing after the search and nothing under the cards (the mock).
    expect(document.querySelector(".dc-head__end")?.querySelectorAll("button").length).toBe(
      document.querySelector(".dc-search")?.querySelectorAll("button").length,
    );
    expect(screen().queryByRole("button", { name: "O que já foi decidido" })).toBeNull();
    expect(screen().queryByRole("navigation", { name: "O que já foi decidido" })).toBeNull();
    // The old views keep their addresses, from Ferramentas' Mais.
    await act(async () => void router.navigate({ to: "/org/$orgId/tools", params: { orgId: ORG_ID } }));
    await settle(8);
    const more = [...document.querySelectorAll(".tools-grid")].at(-1) as HTMLElement;
    const links = [...more.querySelectorAll("a")].map((a) => a.getAttribute("href"));
    expect(links).toContain(`/org/${ORG_ID}/approvals`);
    expect(links).toContain(`/org/${ORG_ID}/proposals`);
  });

  test("a phone puts the team's ideas right under the decisions, the clients' change requests after them", async () => {
    const real = window.matchMedia.bind(window);
    const narrow = { matches: true, addEventListener() {}, removeEventListener() {} } as unknown as MediaQueryList;
    const media = spyOn(window, "matchMedia").mockImplementation((q: string) =>
      q === "(max-width: 760px)" ? narrow : real(q),
    );
    try {
      await go(state(), (portal) => {
        portal.items = [
          portalItem({
            id: "p9",
            client: "acme-foods",
            title: "Promo",
            status: "adjust_requested",
            lastNote: { at: ago(30), by: "Joana", text: "Outra foto?" },
          }),
        ];
      });
      const ideas = screen().getByRole("region", { name: "Ideias do time" });
      const changes = screen().getByRole("region", { name: "Pedidos de alteração dos clientes" });
      expect(ideas.compareDocumentPosition(changes) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(screen().queryByRole("navigation", { name: "O que já foi decidido" })).toBeNull();
    } finally {
      media.mockRestore();
    }
  });

  test("shows required action, related task and conversation links, Request Changes, signature open, and idea reject", async () => {
    const s = state([
      ...inbox(),
      notification({
        id: "n-sign",
        kind: "agent_question",
        waiting: true,
        actors: [{ type: "agent", id: ADA_ID }],
        source: { channelId: ENG_ID, messageId: "m-sign" },
        latest: { title: "Contrato anual", text: "Assine o contrato" },
        createdAt: ago(2),
      }),
    ]);
    for (const a of s.approvals) {
      if (a.id === "ap-merge") a.issue = { id: "iss-7", number: 7, title: "Release 1.2" };
    }
    const { router } = await go(s);
    const apRow = document.querySelector<HTMLElement>('[data-n="n-ap"]') as HTMLElement;
    expect(apRow.querySelector(".dc-row__need")?.textContent).toBe("Precisa aprovar");
    await click(apRow.querySelector(".dc-row__main") as HTMLButtonElement);
    const card = apRow.querySelector(".dc-item__card") as HTMLElement;
    expect(within(card).getByRole("link", { name: /#7 Release 1\.2/ })).toBeTruthy();
    expect(within(card).getByRole("link", { name: /Abrir conversa/ })).toBeTruthy();
    await click(within(card).getByRole("button", { name: "Pedir alterações" }));
    const textarea = within(card).getByRole("textbox");
    await act(async () => fireEvent.change(textarea, { target: { value: "Troque a imagem de capa" } }));
    await click(within(card).getByRole("button", { name: /Enviar ajustes/ }));
    expect(
      s.calls.some(
        (c) =>
          c.method === "approvals.refuse" &&
          c.args[1] === "ap-merge" &&
          String(c.args[2] ?? "").includes("Troque a imagem de capa"),
      ),
    ).toBe(true);

    // Signature request (agent_question without questionId) shows "Assinar" and opens conversation.
    const signRow = document.querySelector<HTMLElement>('[data-n="n-sign"]') as HTMLElement;
    const signBtn = within(signRow).getByRole("button", { name: "Assinar" });
    await click(signBtn);
    expect(router.state.location.pathname).toContain(`/c/${ENG_ID}`);
  });

  test("routine_alert shows agent, routine name, real text without duplicating title, diff card, and replies inline", async () => {
    const s = state([
      ...inbox(),
      notification({
        id: "n-ronda",
        kind: "routine_alert",
        waiting: true,
        actors: [{ type: "agent", id: ADA_ID }],
        source: {
          routineId: "rot-ronda",
          runId: "run-42",
          agentId: ADA_ID,
          label: "Ronda",
          refLabel: "Site e MCP",
          url: "https://x.com/dougbotapp",
        },
        latest: {
          title: "Trocar o perfil do X nos dois links?",
          text: "O @dougbot_app retorna 404 no rodapé e no conector.",
          card: {
            kind: "diff",
            before: { title: "@dougbot_app", detail: "Perfil não encontrado (404)" },
            after: { title: "@dougbotapp", detail: "Conta conectada pela equipe" },
            primaryAction: "Corrigir no site e no MCP",
            secondaryAction: "Usar outro @",
            whereLabel: "Site e MCP",
          },
        },
        createdAt: ago(2),
      }),
    ]);
    await go(s);
    const row = document.querySelector<HTMLElement>('[data-n="n-ronda"]') as HTMLElement;
    expect(row).toBeTruthy();
    // Agent name and routine name are shown; title appears once (never duplicated as subtitle) and text is visible.
    expect(row.textContent).toContain("Ada");
    expect(row.textContent).toContain("na Ronda");
    expect(row.textContent?.split("Trocar o perfil do X nos dois links?").length).toBe(2);
    expect(row.textContent).toContain("O @dougbot_app retorna 404 no rodapé e no conector.");
    expect(row.textContent).toContain("@dougbotapp");
    expect(row.textContent).toContain("Site e MCP");

    // 1-click primary action sends the decision straight to notifications.reply.
    await click(within(row).getByRole("button", { name: "Corrigir no site e no MCP" }));
    expect(
      s.calls.some(
        (c) =>
          c.method === "notifications.reply" &&
          c.args[1] === "n-ronda" &&
          String(c.args[2] ?? "").includes("@dougbotapp"),
      ),
    ).toBe(true);
  });
});

describe("an idea's headline", () => {
  test("the agent's own \"what: why\" titles the row by what; anything else keeps its kind's title", () => {
    expect(
      ideaHeadline({ why: "Relatório toda sexta: já fiz 3 vezes à mão, posso fazer sozinho.", whyCode: null }),
    ).toEqual({ title: "Relatório toda sexta", rest: "já fiz 3 vezes à mão, posso fazer sozinho." });
    // A reason code says it in the app's own words; a long head is a sentence, not a title.
    expect(ideaHeadline({ why: "Pediu: algo", whyCode: "asked" })).toBeNull();
    expect(ideaHeadline({ why: `${"palavra ".repeat(8)}: e o resto`, whyCode: null })).toBeNull();
    expect(ideaHeadline({ why: "Sem dois-pontos aqui", whyCode: null })).toBeNull();
  });
});
