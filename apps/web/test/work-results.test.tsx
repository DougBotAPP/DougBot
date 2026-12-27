import { afterEach, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { act, cleanup, fireEvent, within } from "@testing-library/react";
import { createFakeApi, ORG_ID } from "./fake-api";
import { renderApp, screen, settle } from "./render";

afterEach(() => cleanup());
test("work results opens on demand, estimates after setting rates, links to the affected task", async () => {
  const api = createFakeApi();
  let loads = 0;
  const name = "Equipe de atendimento aos distribuidores e fornecedores internacionais";
  let saved = 0;
  api.orgs.workResults = async () => {
    loads++;
    return {
      month: "2026-12",
      rates: saved ? { hourly: 60, manual: 30, review: 0, rework: 0, fixed: 0, exchange: 5, restart: 0 } : null,
      agents: [{ id: "a", name, tasks: 3, autonomous: 2, usd: 2 }],
      continuity: {
        attention: 1,
        resumed: 0,
        events: [
          {
            runId: "r",
            at: "2026-12-10T10:00:00Z",
            agent: name,
            state: "approval",
            model: null,
            durationSeconds: null,
            channelId: "a",
            messageId: "request",
            task: { number: 321, title: "Conferir a campanha do mês e avisar os responsáveis" },
          },
        ],
      },
    };
  };
  api.orgs.setReturnRates = async (_, v) => {
    saved = v.hourly;
    return v;
  };
  await renderApp(`/org/${ORG_ID}/settings/usage`, { api });
  await settle(6);
  expect(loads).toBe(0);
  const card = within(screen().getByRole("region", { name: "Resultados e continuidade" }));
  const click = async (name: string) => {
    await act(async () => fireEvent.click(card.getByRole("button", { name })));
    await settle(4);
  };
  await click("Ver resultados");
  expect(card.getByRole("link", { name: /#321/ }).getAttribute("href")).toContain("/issues/321");
  expect(card.getByRole("link", { name: "Abrir conversa" }).getAttribute("href")).toContain("/c/a?m=request");
  await click("Configurar cálculo");
  for (const [label, value] of [
    ["Hora de trabalho (R$)", "60"],
    ["Trabalho manual (min)", "30"],
    ["Dólar em reais", "5,0"],
  ] as const) {
    await act(async () => fireEvent.change(card.getByLabelText(label), { target: { value } }));
  }
  await click("Salvar valores");
  expect(saved).toBe(60);
  expect(card.getByText("Economia líquida")).toBeTruthy();
  expect(card.getByText(/^R\$\s*80,00/)).toBeTruthy();
});
