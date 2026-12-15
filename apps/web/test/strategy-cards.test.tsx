import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { type AgentAction, ApiError, type Message, type StrategyChange, type StrategyView } from "@dougbot/client";
import { act, cleanup, fireEvent, within } from "@testing-library/react";
import { ADA_ID, createFakeApi, ENG_ID, type FakeState, ORG_ID, seedState } from "./fake-api";
import { renderApp, screen, settle } from "./render";

// The strategy's cards in the chat (docs/adr/doug-0173-strategy-in-force.md).
afterEach(cleanup);

/** A day of this year: the cards name the year only of another one. */
const on = (day: string) => `${new Date().getFullYear()}-${day}T12:00:00.000Z`;
const days = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString();

const CHANGE: StrategyChange = {
  about: "Padaria Sol",
  headline: "Público novo, 3 criativos por semana",
  why: "O custo por venda subiu de R$ 38 para R$ 61 em 7 dias.",
  by: "Walter Ribeiro",
  previous: { headline: "Remarketing para quem visitou o site", since: on("03-02") },
  parts: [
    { label: "Público", before: "Visitou o site", after: "Ainda não conhece a loja" },
    { label: "Criativos", before: "1 por semana", after: "3 por semana" },
    { label: "Verba", before: "R$ 200 por dia", after: "R$ 200 por dia" },
    { label: "Cupom", before: "SOL10", after: null },
  ],
};

const swap = (change: Partial<StrategyChange> = {}, over: Partial<AgentAction> = {}): AgentAction => ({
  id: "act-st",
  kind: "strategy.changed",
  agentId: ADA_ID,
  messageId: "m-st",
  requestedByUserId: "u-walter",
  target: { type: "memory", id: "st-2", title: "Padaria Sol" },
  params: { change: { ...CHANGE, ...change } },
  createdAt: days(-0.001),
  undoableUntil: days(7),
  undoneAt: null,
  undoneByUserId: null,
  redoneAt: null,
  ...over,
});

const version = (id: string, headline: string, over: Partial<StrategyView["history"][number]> = {}) => ({
  id,
  headline,
  parts: [],
  why: "",
  by: "Walter Ribeiro",
  since: on("03-02"),
  until: null,
  endedBecause: "",
  ...over,
});
const VIEW: StrategyView = {
  key: "padaria sol",
  about: "Padaria Sol",
  current: version("st-2", CHANGE.headline, {
    since: on("03-15"),
    parts: [
      { label: "Público", value: "Ainda não conhece a loja" },
      { label: "Verba", value: "R$ 200 por dia" },
    ],
  }),
  history: [
    version("st-1", "Remarketing para quem visitou o site", {
      until: on("03-15"),
      endedBecause: "O custo por venda subiu para R$ 61.",
    }),
    version("st-0", "Oferta de aniversário com frete grátis", {
      since: on("02-10"),
      until: on("03-02"),
    }),
  ],
};

const open = async (over: Partial<Message>, patch: (s: FakeState) => void = () => {}) => {
  const state = seedState();
  state.messages.push({
    id: "m-st",
    channelId: ENG_ID,
    threadId: null,
    author: { type: "agent", id: ADA_ID },
    body: "Feito. O time todo já trabalha com a nova.",
    mentionedAgentIds: [],
    agentRunId: "r-st",
    createdAt: days(-0.001),
    ...over,
  });
  patch(state);
  const r = await renderApp(`/org/${ORG_ID}/c/${ENG_ID}`, { api: createFakeApi(state) });
  await settle(8);
  return { ...r, state };
};
const card = (name: string | RegExp) => screen().getByRole("group", { name });
const click = async (el: HTMLElement) => {
  await act(async () => fireEvent.click(el));
  await settle(4);
};
const plain = (el: HTMLElement) => el.textContent?.replaceAll(" ", " ");

describe("the swap", () => {
  test("the one that left, the one that holds, the reason and who decided; the details open in the card", async () => {
    await open({ actions: [swap()] });
    const el = card("Estratégia trocada: Padaria Sol");
    expect(plain(el)).toContain("Saiu, valia desde 2 de março");
    expect(plain(el)).toContain("Vale agora");
    expect(plain(el)).toContain("Motivo: O custo por venda subiu de R$ 38 para R$ 61 em 7 dias.");
    expect(plain(el)).toContain("Decidido por você");
    // Money never breaks from its sign.
    expect(el.textContent).toContain("R$ 61");
    expect(plain(el)).not.toContain("continua igual");
    const see = within(el).getByRole("button", { name: "Ver o que muda" });
    expect(see.getAttribute("aria-expanded")).toBe("false");
    await click(see);
    expect(plain(el)).toContain("R$ 200 por dia, continua igual");
    // A detail that left says so.
    expect(plain(el)).toContain("CupomSOL10Saiu");
    expect(within(el).getByRole("button", { name: "Fechar" }).getAttribute("aria-expanded")).toBe("true");
  });

  test("it is never a receipt too", async () => {
    await open({ actions: [swap()] }, (s) => {
      const org = s.me?.organizations[0];
      if (org) org.chatPrefs = { ...org.chatPrefs, advanced: true };
    });
    expect(card("Estratégia trocada: Padaria Sol")).toBeTruthy();
    expect(screen().queryByRole("group", { name: "Mudanças de Ada" })).toBeNull();
  });

  test("Desfazer: the one before is back on the same card, and Refazer takes its place", async () => {
    await open({ actions: [swap()] });
    await click(within(card("Estratégia trocada: Padaria Sol")).getByRole("button", { name: "Desfazer" }));
    const el = card("Troca desfeita: Padaria Sol");
    expect(el.dataset.state).toBe("undone");
    expect(plain(el)).toContain("Voltou a valerRemarketing para quem visitou o site");
    expect(plain(el)).toContain("Desfeito por você");
    await click(within(el).getByRole("button", { name: "Refazer" }));
    expect(card("Estratégia trocada: Padaria Sol").dataset.state).toBe("now");
  });

  test("a Desfazer the server refuses leaves the card as it was and says why", async () => {
    await open({ actions: [swap()] }, (s) => {
      s.actionErrors = { "act-st": new ApiError(409, "action.changed_since", "Changed since") };
    });
    await click(within(card(/Padaria Sol/)).getByRole("button", { name: "Desfazer" }));
    expect(card("Estratégia trocada: Padaria Sol").dataset.state).toBe("now");
    expect(document.body.textContent).not.toContain("Changed since");
  });

  test("replaced since: until when it held, and no Desfazer", async () => {
    await open({ actions: [swap()] }, (s) => {
      s.strategies = [
        {
          ...VIEW,
          current: version("st-3", "Só indicação", { since: on("03-20") }),
          history: [version("st-2", CHANGE.headline, { until: on("03-20") })],
        },
      ];
    });
    const el = card("Estratégia trocada: Padaria Sol");
    expect(el.dataset.state).toBe("past");
    expect(plain(el)).toContain("Valeu até 20 de março");
    expect(within(el).queryByRole("button", { name: "Desfazer" })).toBeNull();
  });

  test("someone who neither decided it nor manages the agent gets no Desfazer", async () => {
    await open({ actions: [swap({}, { requestedByUserId: "u-joao" })] }, (s) => {
      for (const a of s.agents) Object.assign(a, { canManage: false, ownerUserId: null });
    });
    const el = card(/Padaria Sol/);
    expect(plain(el)).toContain("Decidido por Walter Ribeiro");
    expect(within(el).queryByRole("button", { name: "Desfazer" })).toBeNull();
  });

  test("the first one: nothing left, and its details are called details", async () => {
    await open({
      actions: [swap({ previous: null, why: "", parts: [{ label: "Verba", before: null, after: "R$ 200 por dia" }] })],
    });
    const el = card("Estratégia definida: Padaria Sol");
    expect(plain(el)).not.toContain("Saiu");
    await click(within(el).getByRole("button", { name: "Ver os detalhes" }));
    expect(plain(el)).toContain("VerbaR$ 200 por dia");
    expect(plain(el)).not.toContain("Não tinha");
  });

  test("only a detail changed: the compact card, from what to what", async () => {
    await open({
      actions: [
        swap({
          why: "",
          previous: { headline: CHANGE.headline, since: on("03-02") },
          parts: [
            { label: "Verba", before: "R$ 200", after: "R$ 300" },
            { label: "Público", before: "Novo", after: "Novo" },
          ],
        }),
      ],
    });
    const el = card("Estratégia ajustada: Padaria Sol");
    expect(plain(el)).toBe("Padaria SolVerbaR$ 200R$ 300Desfazer");
  });
});

describe("which one holds", () => {
  const timeline = () => screen().getByRole("region", { name: "Padaria Sol" });
  test("the one in force with its details, then the ones before and why each left", async () => {
    await open({ body: "Público novo, desde o dia 15.", meta: { strategies: [VIEW] } });
    const items = within(timeline()).getAllByRole("listitem");
    expect(items.map((i) => plain(i))).toEqual([
      "Vale agora, desde 15 de marçoPúblico novo, 3 criativos por semanaPúblicoAinda não conhece a lojaVerbaR$ 200 por dia",
      "2 de março a 15 de marçoRemarketing para quem visitou o siteMotivo: O custo por venda subiu para R$ 61.",
      "10 de fevereiro a 2 de marçoOferta de aniversário com frete grátis",
    ]);
  });

  test("another took the place since: an old answer says what holds now", async () => {
    await open({ meta: { strategies: [VIEW] } }, (s) => {
      s.strategies = [{ ...VIEW, current: version("st-3", "Só indicação") }];
    });
    expect(plain(timeline())).toContain("Só indicação");
  });

  test("swapped in the same reply: its card alone", async () => {
    await open({ actions: [swap()], meta: { strategies: [VIEW] } });
    expect(card(/Padaria Sol/)).toBeTruthy();
    expect(screen().queryByRole("region", { name: "Padaria Sol" })).toBeNull();
  });

  test("what isn't a strategy draws nothing and breaks nothing", async () => {
    await open({ meta: { strategies: [null, {}, { key: "a", about: "A", current: 3, history: "x" }] } as never });
    expect(document.querySelector(".st-cards")).toBeNull();
    expect(document.body.textContent).toContain("O time todo já trabalha com a nova.");
  });
});
