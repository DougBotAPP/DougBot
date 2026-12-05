import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import type { HouseTexts } from "@dougbot/client";
import { ptBR } from "@dougbot/i18n";
import { act, cleanup, fireEvent, within } from "@testing-library/react";
import { ADA_ID, createFakeApi, ORG_ID, seedState } from "./fake-api";
import { renderApp, screen, settle } from "./render";

/**
 * A server that made agents from the Doug team and doesn't have the house's texts now
 * (docs/adr/doug-0136-sony-video-studio-and-encrypted-craft.md): their pages and their owner are told, instead of
 * reading "from the Doug team" as if nothing were missing.
 */

afterEach(() => cleanup());

const SENTENCE = ptBR.dougTeam.away.relayUnreachable;

const go = async (houseTexts: HouseTexts, query = "?tab=instructions") => {
  const state = seedState({ instance: { houseTexts } });
  const ada = state.agents.find((a) => a.id === ADA_ID);
  if (ada) Object.assign(ada, { houseInstructions: true, instructions: "" });
  await renderApp(`/org/${ORG_ID}/agents/${ADA_ID}${query}`, { api: createFakeApi(state) });
  await settle(8);
  return state;
};
const notice = () => screen().queryByRole("region", { name: ptBR.dougTeam.away.title });
const page = () => document.querySelector(".shell__pages") as HTMLElement;

describe("the house's texts away", () => {
  test("the agent's instructions say why, and the owner is told on top of the page", async () => {
    await go({ state: "waiting", cause: "relay_unreachable" });
    expect(within(page()).getByText(SENTENCE)).toBeTruthy();
    expect(within(page()).queryByText(ptBR.agent.houseInstructions)).toBeNull();
    expect(within(notice() as HTMLElement).getByText(SENTENCE)).toBeTruthy();
  });

  test("Tentar de novo asks the server to try now", async () => {
    const state = await go({ state: "waiting", cause: "relay_unreachable" });
    const before = state.calls.filter((c) => c.method === "agents.dougTemplate").length;
    await act(async () =>
      fireEvent.click(within(notice() as HTMLElement).getByRole("button", { name: ptBR.common.retry })),
    );
    await settle(4);
    expect(state.calls.filter((c) => c.method === "agents.dougTemplate").length).toBe(before + 1);
  });

  test("refused, it says the server's log has the reason and offers no try", async () => {
    await go({ state: "refused", cause: "relay_refused" });
    expect(within(notice() as HTMLElement).getByText(ptBR.dougTeam.away.relayRefused)).toBeTruthy();
    expect(within(notice() as HTMLElement).queryByRole("button", { name: ptBR.common.retry })).toBeNull();
  });

  test("with the texts here, the page says whose its instructions are and nobody is told anything", async () => {
    await go({ state: "ready" });
    expect(within(page()).getByText(ptBR.agent.houseInstructions)).toBeTruthy();
    expect(within(page()).queryByText(SENTENCE)).toBeNull();
    expect(notice()).toBeNull();
  });
});
