import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { act, cleanup, fireEvent, within } from "@testing-library/react";
import { ADA_ID, createFakeApi, ENG_ID, ORG_ID, seedDm, seedLegacyState, seedState } from "./fake-api";
import { renderApp, screen, settle } from "./render";

afterEach(() => cleanup());

/** I (Walter) am a member; Ada was kept to João, her owner, before every agent
 * answered the whole team: she answers me, but how she works stays his, so I see her public card. */
const outside = () => {
  const state = seedLegacyState();
  if (state.me?.organizations[0]) state.me.organizations[0].role = "member";
  const ada = state.agents.find((a) => a.id === ADA_ID);
  if (ada) {
    ada.ownerUserId = "u-joao";
    ada.instructions = "Os preços da tabela 4 são confidenciais.";
    ada.seesDetails = false;
  }
  return state;
};

describe("an agent whose workings I do not see", () => {
  test("its page is the public card: who answers for it, where it works, and the way to talk to it", async () => {
    const state = outside();
    seedDm(state, { type: "agent", id: ADA_ID });
    await renderApp(`/org/${ORG_ID}/agents/${ADA_ID}`, { api: createFakeApi(state) });
    await settle(8);
    expect(screen().queryByRole("tablist")).toBeNull();
    expect(screen().getByRole("heading", { level: 1, name: "Ada" })).toBeTruthy();
    expect(document.body.textContent).not.toContain("tabela 4");
    expect(document.body.textContent).toContain("João");
    expect(screen().queryByRole("link", { name: "Pedir acesso" })).toBeNull();
    const main = document.querySelector("main") as HTMLElement;
    expect(Array.from(main.querySelectorAll('[aria-labelledby="pub-where"] .ac-chip'), (c) => c.textContent)).toEqual([
      "eng",
    ]);
    expect(within(main).getByRole("link", { name: "Conversar" }).getAttribute("href")).toBe(
      `/org/${ORG_ID}/dm/agent/${ADA_ID}`,
    );
  });

  test("a direct conversation alone does not count as a group on the public card", async () => {
    const state = outside();
    state.channelMembers[ENG_ID] = [];
    seedDm(state, { type: "agent", id: ADA_ID });
    await renderApp(`/org/${ORG_ID}/agents/${ADA_ID}`, { api: createFakeApi(state) });
    await settle(8);
    expect(screen().getByText("Nenhum grupo: chame por @ada ou mensagem direta.")).toBeTruthy();
  });

  test("Equipe's map card leaves out what it does and opens its public card", async () => {
    const state = outside();
    await renderApp(`/org/${ORG_ID}/team`, { api: createFakeApi(state) });
    await settle(4);
    await act(async () => fireEvent.click(screen().getByRole("radio", { name: "Mapa" })));
    await settle(2);
    const link = screen()
      .getAllByRole("link", { name: /^Ada/ })
      .find((l) => l.closest(".team-map__card"));
    const card = link?.closest(".team-map__card");
    expect(card).toBeTruthy();
    expect(card?.textContent).not.toContain("tabela 4");
    expect(card?.querySelector(".team-map__does")).toBeNull();
    expect(link?.getAttribute("href")).toBe(`/org/${ORG_ID}/agents/${ADA_ID}`);
  });
});

describe("an agent I can't call", () => {
  test("its conversation opens with the composer off, says it's my roles, and offers nothing about who it answers", async () => {
    const state = seedState();
    const ada = state.agents.find((a) => a.id === ADA_ID);
    if (ada) Object.assign(ada, { ownerUserId: "u-joao", canTalk: false, seesDetails: true });
    await renderApp(`/org/${ORG_ID}/dm/agent/${ADA_ID}`, { api: createFakeApi(state) });
    await settle(8);
    expect(document.body.textContent).toContain("Você não pode chamar agentes neste canal");
    expect(screen().queryByRole("button", { name: /Quero falar com|Deixar/ })).toBeNull();
    expect(document.body.textContent).not.toMatch(/só responde a|só atende/);
  });
});
