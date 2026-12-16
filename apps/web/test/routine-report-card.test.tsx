import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import type { Message } from "@dougbot/client";
import { act, cleanup, fireEvent } from "@testing-library/react";
import { ADA_ID, createFakeApi, ENG_ID, ORG_ID, seedState } from "./fake-api";
import { renderApp, screen, settle } from "./render";

/** A routine's report in parts (`meta.routineReport`): a card with what it is about, why it came and its three parts. */

afterEach(() => cleanup());

const REPORT = {
  checked: ["Gmail desde 26/11: nada de novo"],
  missing: ["Comprovante de protocolo", "Passaportes completos"],
  next: ["Te mando as 3 pendências na DM"],
  blocked: "Não consigo abrir o checklist privado.",
};

const OPENING =
  "Fechei a conferência das notas de novembro: onze das doze estão certas e falta só a da gráfica, que pedi agora.";
const REST =
  "Abri cada pasta de novo e comparei com a lista que você mandou na semana passada: só os dois itens de cima ainda não chegaram.";

const agentMessage = (id: string, meta: Record<string, unknown>, body: string): Message =>
  ({
    id,
    channelId: ENG_ID,
    threadId: null,
    author: { type: "agent", id: ADA_ID },
    body,
    mentionedAgentIds: [],
    agentRunId: null,
    meta,
    createdAt: new Date(Date.now() - 60_000).toISOString(),
  }) as Message;

async function open(messages: (routineId: string) => Message[]) {
  const state = seedState();
  const api = createFakeApi(state);
  const routine = await api.routines.create(ORG_ID, {
    name: "Documentos do mês",
    agentId: ADA_ID,
    prompt: "Cobre os documentos.",
    target: { type: "channel", channelId: ENG_ID },
    trigger: { type: "schedule", phrase: "toda segunda às 9h" },
  } as never);
  // Its creator: me (the fake leaves it out).
  const list = api.routines.list.bind(api.routines);
  api.routines.list = async (...args: Parameters<typeof list>) =>
    (await list(...args)).map((r) => ({ ...r, createdByUserId: state.me?.user.id ?? null }));
  state.messages = messages(routine.id);
  await renderApp(`/org/${ORG_ID}/c/${ENG_ID}`, { api });
  await settle(8);
  return routine;
}

const card = () => document.querySelector(".rrc") as HTMLElement;

describe("a routine's report in parts", () => {
  test("its message shows a card: the routine's mark and name, its parts, what blocks it, the full text on demand", async () => {
    await open((id) => [
      agentMessage(
        "m1",
        { routine: { id, name: "Documentos do mês", runId: "rr1" }, routineReport: REPORT },
        `${OPENING}\n\n${REST}`,
      ),
    ]);
    expect(card()).toBeTruthy();
    expect(card().dataset.delivery).toBe("alert");
    expect(card().querySelector(".rrc__title b")?.textContent).toBe("Documentos do mês");
    expect(card().querySelector(".rrc__mark")).toBeTruthy();
    // Why it came: who set it up (me here), and when it runs.
    expect(card().querySelector(".rrc__why")?.textContent).toMatch(/^Você criou em /);
    expect(card().querySelector(".rrc__when")?.textContent).toBeTruthy();
    expect([...card().querySelectorAll(".rrc__part dt")].map((d) => d.textContent)).toEqual([
      "Próximo",
      "Falta",
      "Conferido",
    ]);
    expect([...card().querySelectorAll('[data-part="missing"] li')].map((li) => li.textContent)).toEqual(
      REPORT.missing,
    );
    expect(card().querySelector(".rrc__blocked")?.textContent).toContain("checklist privado");
    // What the list announces it by is said in the conversation, over the card; the old tag and the rest stay out.
    const row = document.querySelector('[data-message-id="m1"]') as HTMLElement;
    const said = row.querySelector(".ac-msg__text") as HTMLElement;
    expect(said.textContent).toContain(OPENING);
    expect(said.compareDocumentPosition(card()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(document.querySelector(".msg-reminder--link")).toBeNull();
    expect(screen().queryByText(REST)).toBeNull();
    await act(async () => fireEvent.click(screen().getByRole("button", { name: /Ver relatório completo/ })));
    expect(screen().getByText(REST)).toBeTruthy();
    // Said once: the card opens what comes after the opening.
    expect(screen().getAllByText(OPENING)).toHaveLength(1);
    expect(screen().getByText("Ver rotina")).toBeTruthy();
  });

  test("its numbers first: label, value and note with the reported tone", async () => {
    const metrics = [
      { label: "Vendas", value: "0", note: "▼ 1 vs ontem", tone: "bad" },
      { label: "Gasto depois do imposto", value: "R$ 12.391,09", note: "R$ 402,11 no mês inteiro" },
      { label: "Retorno", value: "1,10×", note: "por real investido" },
      { label: "CTR", value: "3,74%", note: "▲ 0,4 pp", tone: "good" },
    ];
    await open((id) => [
      agentMessage(
        "m1",
        {
          routine: { id, name: "Documentos do mês", runId: "rr1" },
          routineReport: {
            checked: REPORT.checked,
            metrics,
            headline: "Sem venda hoje: 2 cartões recusados e 2 Pix expirados.",
          },
        },
        "Relatório completo de hoje.",
      ),
    ]);
    expect(card().dataset.delivery).toBe("numbers");
    const tiles = [...card().querySelectorAll(".rrc__metric")];
    expect(tiles.map((t) => t.querySelector("dt")?.textContent)).toEqual(metrics.map((m) => m.label));
    expect(tiles.map((t) => t.querySelector(".rrc__value")?.textContent)).toEqual(metrics.map((m) => m.value));
    expect(tiles.map((t) => t.getAttribute("data-tone"))).toEqual(["bad", null, null, "good"]);
    // The scoreboard before the headline and the lists.
    const order = [...card().children].map((el) => el.className);
    expect(order.indexOf("rrc__board")).toBeGreaterThanOrEqual(0);
    expect(order.indexOf("rrc__board")).toBeLessThan(order.indexOf("rrc__headline"));
    expect(order.indexOf("rrc__headline")).toBeLessThan(order.indexOf("rrc__parts"));
  });

  test("nothing new: its agent's words are the one line, over a card with no parts", async () => {
    await open((id) => [
      agentMessage(
        "m2",
        {
          routine: { id, name: "Documentos do mês", runId: "rr2" },
          routineReport: { checked: [], missing: [], next: [], nothingNew: true, headline: "Nada novo desde ontem." },
        },
        "Conferi tudo de novo.",
      ),
    ]);
    expect(card().classList.contains("rrc--quiet")).toBe(true);
    expect(screen().getByText("Conferi tudo de novo.")).toBeTruthy();
    expect(card().querySelector(".rrc__headline")).toBeNull();
    expect(card().querySelector(".rrc__parts")).toBeNull();
    expect(card().querySelector(".rrc__link")?.textContent).toContain("Ver rotina");
  });

  test("reports expand independently, with long values and no controls for an unavailable routine", async () => {
    const long = "Conciliação".repeat(16);
    await open((id) =>
      [id, "unavailable"].map((routineId, index) =>
        agentMessage(
          `delivery-${index}`,
          {
            routine: { id: routineId, name: long, runId: `run-${index}` },
            routineReport: {
              ...REPORT,
              metrics: [{ label: long, value: "R$ 128.329.987.104,68", note: long }],
              blocked: long,
            },
          },
          `${OPENING}\n\nTexto da entrega ${index}. ${REST}`,
        ),
      ),
    );
    const cards = [...document.querySelectorAll(".rrc")];
    expect(cards).toHaveLength(2);
    expect(cards[1]?.querySelector(".rrc__acts .ac-btn, .rrc__link")).toBeNull();
    const [first, second] = screen().getAllByRole("button", { name: /Ver relatório completo/ });
    if (!first || !second) throw Error("Missing report control");
    await act(async () => fireEvent.click(first));
    expect(first.getAttribute("aria-expanded")).toBe("true");
    expect(second.getAttribute("aria-expanded")).toBe("false");
    expect(document.getElementById(first.getAttribute("aria-controls") ?? "")?.textContent).toContain(
      "Texto da entrega 0",
    );
    await act(async () => fireEvent.click(second));
    expect(second.getAttribute("aria-controls")).not.toBe(first.getAttribute("aria-controls"));
    await act(async () => fireEvent.click(first));
    expect(screen().queryByText(/Texto da entrega 0/)).toBeNull();
    expect(screen().getByText(/Texto da entrega 1/)).toBeTruthy();
  });

  test("a report that woke the agent shows the same card in place of the notice's line", async () => {
    await open((id) => [
      agentMessage(
        "m3",
        {
          notice: {
            kind: "routine_handoff",
            text: "Faltam documentos.",
            from: "Routine «Documentos do mês»",
            refs: { routineId: id, routineName: "Documentos do mês", routineRunId: "rr3" },
          },
          routineReport: REPORT,
        },
        "Faltam documentos.",
      ),
    ]);
    expect(card()).toBeTruthy();
    expect(screen().queryByText(/entregou um relatório/)).toBeNull();
  });

  test("an older report without parts keeps its tag and its words", async () => {
    await open((id) => [
      agentMessage("m4", { routine: { id, name: "Documentos do mês", runId: "rr4" } }, "Relatório antigo."),
    ]);
    expect(card()).toBeNull();
    expect(screen().getByText("Relatório antigo.")).toBeTruthy();
  });
});

describe("a composition for the facts in each report", () => {
  function show(routineReport: unknown, body = "Aqui está.", files = false) {
    return open((id) => [
      agentMessage(
        "rr",
        {
          routine: { id, name: "Rotina", runId: "run" },
          routineReport,
          ...(files ? { artifacts: [{ id: "old", deleted: true, title: "Capa" }] } : {}),
        },
        body,
      ),
    ]);
  }
  test("agenda: one entry per explicit time, no duplicate checked list", async () => {
    await show({ checked: ["9h Reunião", "11:30 • Almoço"] });
    expect(card().dataset.delivery).toBe("agenda");
    expect([...card().querySelectorAll(".rrc__agenda b")].map((e) => e.textContent)).toEqual(["9h", "11:30"]);
    expect(card().querySelector(".rrc__parts")).toBeNull();
  });
  test("a follow-up keeps missing items first and opens one long group at a time", async () => {
    await show({ checked: ["A", "B", "C", "D"], missing: ["E", "F", "G", "H", "I"] });
    expect(card().dataset.delivery).toBe("followUp");
    expect(card().querySelector(".rrc__part dt b")?.textContent).toBe("5");
    expect(card().querySelectorAll("li")).toHaveLength(3);
    await act(async () => fireEvent.click(screen().getByRole("button", { name: "Ver mais (2)" })));
    expect(card().querySelectorAll("li")).toHaveLength(5);
    await act(async () => fireEvent.click(screen().getByRole("button", { name: "Mostrar menos" })));
    expect(card().querySelectorAll("li")).toHaveLength(3);
  });
  test("dense lists show one complete pending item and unfold the other sections independently", async () => {
    const detail =
      "O valor do anexo ainda precisa ser conferido com o extrato de dezembro antes do fechamento da semana.";
    const missing = ["Recibo", "Contrato", "Nota"].map((label) => `${label} — ${detail}`);
    const checked = ["Impostos", "Fretes", "Despesas"].map((label) => `${label}: ${detail}`);
    await show({ missing, checked, next: [detail, `Amanhã ${detail}`] });
    expect(card().querySelector("li")?.textContent).toBe(missing[0] as string);
    expect(card().querySelector("li strong")?.textContent).toBe("Recibo");
    expect(card().querySelectorAll("li")).toHaveLength(1);
    const history = screen().getByRole("button", { name: /Conferido.*3/ });
    await act(async () => fireEvent.click(history));
    expect([...card().querySelectorAll('[data-part="checked"] li')].map((e) => e.textContent)).toEqual(checked);
    expect(card().querySelector('[data-part="next"] li')).toBeNull();
    await act(async () => fireEvent.click(screen().getByRole("button", { name: /Próximo.*2/ })));
    expect(card().querySelectorAll("li")).toHaveLength(6);
    await act(async () => fireEvent.click(history));
    expect(card().querySelectorAll("li")).toHaveLength(3);
  });
  test("a long agenda opens in order, even when a time is repeated", async () => {
    await show({ next: ["9h Café", "9h Visita", "10h Reunião", "11h Almoço"] });
    expect(card().querySelectorAll(".rrc__agenda li")).toHaveLength(3);
    await act(async () => fireEvent.click(screen().getByRole("button", { name: "Ver mais (1)" })));
    expect(card().querySelector(".rrc__agenda li:last-child")?.textContent).toContain("Almoço");
  });
  test("a single pending item has the count to itself", async () => {
    await show({ missing: ["Recibo"], checked: ["Guia"] });
    expect(card().querySelector("dt")?.textContent).toContain("Pendência");
    expect(card().querySelectorAll("li")).toHaveLength(1);
    expect(card().querySelector('[data-part="checked"] button')?.getAttribute("aria-expanded")).toBe("false");
  });
  test("an attached file keeps its normal renderer once, even after removal", async () => {
    await show({ headline: "Capa para sexta." }, "A capa ficou pronta.", true);
    expect(card().dataset.delivery).toBe("piece");
    expect(document.querySelectorAll(".artifact-cards")).toHaveLength(1);
    expect(card().querySelector(".artifact-cards")).toBeTruthy();
  });
  test("summary: the agent already said the headline", async () => {
    await show({ headline: "Tudo pronto.", checked: ["Banco"] }, "Tudo pronto.");
    expect(card().dataset.delivery).toBe("summary");
    expect(card().querySelector(".rrc__headline")).toBeNull();
    expect(card().textContent).toContain("Banco");
  });
});
