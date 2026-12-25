import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { act, cleanup, fireEvent, within } from "@testing-library/react";
import { DM_SIDE_NARROW_QUERY } from "@/hooks/useMembersColumn";
import { narrowForDock } from "./dock-window";
import {
  ADA_ID,
  createFakeApi,
  type FakeState,
  GENERAL_ID,
  LODI_ID,
  ORG_ID,
  seedDm,
  seedLegacyState,
  seedState,
  withRightHand,
} from "./fake-api";
import { renderApp, screen, settle } from "./render";

/** A DM's header: who it is with as one button to their profile, and the channel's search held to the DM. */

const undo: (() => void)[] = [];
afterEach(() => {
  cleanup();
  localStorage.clear();
  for (const restore of undo.splice(0)) restore();
});
/**
 * A window too narrow for a DM's sidebar column: an agent's page floats beside the conversation in a panel of its own.
 * Wider (jsdom's window here), the sidebar's Ajustes tab holds it (agent-sidebar.test.tsx).
 */
const narrowDm = () => undo.push(narrowForDock([DM_SIDE_NARROW_QUERY]));
const pane = () => screen().queryByRole("complementary", { name: "Detalhes" });

const go = async (state: FakeState, path: string) => {
  const api = createFakeApi(state);
  api.sessions = {
    list: async () => ({ sessions: [] }),
    start: async () => ({ session: null as never }),
    messages: async () => ({ messages: [] }),
    reopen: async () => ({ session: null }),
  };
  await renderApp(`/org/${ORG_ID}/${path}`, { api });
  await settle(8);
  return document.querySelector(".channel__header") as HTMLElement;
};
const click = async (el: Element, rounds = 6) => {
  await act(async () => fireEvent.click(el));
  await settle(rounds);
};

describe("who the DM is with, one button", () => {
  test("an agent's opens its page in the sidebar's Ajustes; no Ver perfil beside it; the name stays the heading", async () => {
    const header = await go(seedState(), `dm/agent/${ADA_ID}`);
    expect(within(header).getByRole("heading", { level: 1, name: "Ada" })).toBeTruthy();
    expect(within(header).queryByRole("button", { name: "Ver perfil" })).toBeNull();
    await click(within(header).getByRole("button", { name: "Perfil de Ada" }));
    expect(screen().queryByRole("complementary", { name: "Perfil da Ada" })).toBeNull();
    expect(
      within(pane() as HTMLElement)
        .getByRole("radio", { name: "Ajustes" })
        .getAttribute("aria-checked"),
    ).toBe("true");
  });

  test("on a window too narrow for the sidebar's column, it opens its page in a panel of its own", async () => {
    narrowDm();
    const header = await go(seedState(), `dm/agent/${ADA_ID}`);
    await click(within(header).getByRole("button", { name: "Perfil de Ada" }));
    expect(screen().getByRole("complementary", { name: "Perfil da Ada" })).toBeTruthy();
  });

  test("a person's opens their profile card, as their name in a message does", async () => {
    const header = await go(seedState(), "dm/person/u-joao");
    await click(within(header).getByRole("button", { name: "Perfil de João" }));
    const card = screen().getByRole("dialog", { name: "Perfil" });
    expect(card.textContent).toContain("João");
  });
});

describe("where Doug's name comes from", () => {
  const story = "O Doug é o CEO do time: organiza o time e acompanha tudo com você.";
  const cardOf = async (state: FakeState) => {
    seedDm(state, { type: "agent", id: LODI_ID });
    await go(state, `dm/agent/${LODI_ID}`);
    await click(document.querySelector("article .profile-trigger--name") as HTMLElement);
    return screen().getByRole("dialog", { name: "Perfil" });
  };

  test("its profile card and its page tell it while it keeps its name", async () => {
    const card = await cardOf(withRightHand(seedLegacyState()));
    expect(card.textContent).toContain(story);
    cleanup();
    const header = await go(withRightHand(seedLegacyState()), `dm/agent/${LODI_ID}`);
    await click(within(header).getByRole("button", { name: "Perfil de Doug" }));
    expect(document.body.textContent).toContain(story);
  });

  test("renamed, it has another story: none is told", async () => {
    const card = await cardOf(withRightHand(seedState(), { name: "Tuca", handle: "tuca" }));
    expect(card.textContent).toContain("Tuca");
    expect(card.textContent).not.toContain(story);
  });
});

describe("the profile in the panel closes", () => {
  const PANEL = { name: "Perfil da Ada" };
  const openAda = async (state = seedLegacyState()) => {
    narrowDm();
    const header = await go(state, `dm/agent/${ADA_ID}`);
    const trigger = within(header).getByRole("button", { name: "Perfil de Ada" });
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    trigger.focus();
    await click(trigger);
    return { trigger, panel: screen().getByRole("complementary", PANEL) };
  };

  test("by Esc inside it: it had the focus, the trigger gets it back", async () => {
    const { trigger, panel } = await openAda();
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(document.activeElement).toBe(panel);
    await act(async () => fireEvent.keyDown(panel, { key: "Escape" }));
    await settle(2);
    expect(screen().queryByRole("complementary", PANEL)).toBeNull();
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(trigger);
  });

  test("by its trigger again, and by its × at the top", async () => {
    const { trigger } = await openAda();
    await click(trigger);
    expect(screen().queryByRole("complementary", PANEL)).toBeNull();
    await click(trigger);
    const panel = screen().getByRole("complementary", PANEL);
    const close = within(panel).getByRole("button", { name: "Fechar" });
    expect(close.classList.contains("thread-panel__close")).toBe(true);
    expect(within(panel).getAllByRole("button", { name: "Fechar" })).toHaveLength(1);
    await click(close);
    expect(screen().queryByRole("complementary", PANEL)).toBeNull();
  });

  test("an agent's public card closes too, by its ×, and by a click on its scrim", async () => {
    // The scrim is a narrower window's (`openAda`'s): on a wide one the card stands beside the conversation.
    {
      const state = seedState();
      if (state.me?.organizations[0]) state.me.organizations[0].role = "member";
      const ada = state.agents.find((a) => a.id === ADA_ID);
      if (ada) ada.seesDetails = false;
      const { trigger, panel } = await openAda(state);
      await click(within(panel).getByRole("button", { name: "Fechar" }));
      expect(screen().queryByRole("complementary", PANEL)).toBeNull();
      await click(trigger);
      await click(screen().getByRole("complementary", PANEL).previousElementSibling as HTMLElement);
      expect(screen().queryByRole("complementary", PANEL)).toBeNull();
    }
  });

  test("on a wide window it is the sidebar's own tab: no scrim, nothing behind it out of reach, its × closes it", async () => {
    const header = await go(seedState(), `dm/agent/${ADA_ID}`);
    const trigger = within(header).getByRole("button", { name: "Perfil de Ada" });
    await click(trigger);
    const side = pane() as HTMLElement;
    expect(side.parentElement?.classList.contains("channel__body")).toBe(true);
    expect(side.querySelector(".vd-runpane__settings")).toBeTruthy();
    expect(document.querySelector(".thread-panel__scrim")).toBeNull();
    expect(document.querySelector("[inert]")).toBeNull();
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    await click(within(side).getByRole("button", { name: "Esconder detalhes" }));
    expect(pane()).toBeNull();
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
  });

  test("Doug's, for an admin (its settings, no tabs): its × and Esc close it", async () => {
    narrowDm();
    const state = withRightHand(seedState());
    seedDm(state, { type: "agent", id: LODI_ID });
    const header = await go(state, `dm/agent/${LODI_ID}`);
    const trigger = within(header).getByRole("button", { name: "Perfil de Doug" });
    await click(trigger);
    const panel = () => screen().queryByRole("complementary", { name: /Doug/ });
    await click(within(panel() as HTMLElement).getByRole("button", { name: "Fechar" }));
    expect(panel()).toBeNull();
    await click(trigger);
    await act(async () => fireEvent.keyDown(panel() as HTMLElement, { key: "Escape" }));
    await settle(2);
    expect(panel()).toBeNull();
  });
});

describe("the profile in the panel is part of the address", () => {
  const PANEL = { name: "Perfil da Ada" };
  const panel = () => screen().queryByRole("complementary", PANEL);
  const searchOf = (router: { state: { location: { search: unknown } } }) =>
    router.state.location.search as Record<string, unknown>;
  const tab = (name: RegExp) =>
    within(screen().getByRole("tablist", { name: "Seções da Ada" })).getByRole("tab", { name });

  test("opening adds it, a tab picked inside replaces it, and Back and Forward close and reopen it", async () => {
    narrowDm();
    const { router } = await renderApp(`/org/${ORG_ID}/dm/agent/${ADA_ID}`, { api: createFakeApi(seedLegacyState()) });
    await settle(8);
    const header = document.querySelector(".channel__header") as HTMLElement;
    await click(within(header).getByRole("button", { name: "Perfil de Ada" }));
    expect(searchOf(router)).toMatchObject({ agent: ADA_ID });
    const entries = router.history.length;
    // It opens lean (docs/adr/doug-0017-agents-lean.md); Ajustes, then a tab, replace it in place.
    await click(within(panel() as HTMLElement).getByRole("button", { name: "Ajustes" }));
    expect(searchOf(router)).toMatchObject({ agent: ADA_ID, agentTab: "settings" });
    // Radix's tabs move on the press.
    await act(async () => fireEvent.mouseDown(tab(/^Memória/), { button: 0 }));
    await settle(4);
    expect(searchOf(router)).toMatchObject({ agent: ADA_ID, agentTab: "memory" });
    expect(router.history.length).toBe(entries);
    await act(async () => router.history.back());
    await settle(6);
    expect(panel()).toBeNull();
    expect(router.state.location.pathname).toBe(`/org/${ORG_ID}/dm/agent/${ADA_ID}`);
    await act(async () => router.history.forward());
    await settle(6);
    expect(panel()).toBeTruthy();
    expect(tab(/^Memória/).getAttribute("aria-selected")).toBe("true");
  });

  test("a reload, or Back from another page, opens it at its tab", async () => {
    narrowDm();
    const { router } = await renderApp(`/org/${ORG_ID}/dm/agent/${ADA_ID}?agent=${ADA_ID}&agentTab=memory`, {
      api: createFakeApi(seedLegacyState()),
    });
    await settle(8);
    expect(panel()).toBeTruthy();
    expect(tab(/^Memória/).getAttribute("aria-selected")).toBe("true");
    await act(async () => router.navigate({ to: "/org/$orgId/notifications", params: { orgId: ORG_ID } }));
    await settle(6);
    expect(panel()).toBeNull();
    await act(async () => router.history.back());
    await settle(8);
    expect(panel()).toBeTruthy();
  });

  test("on a wide window the address opens the sidebar's Ajustes at that tab", async () => {
    await renderApp(`/org/${ORG_ID}/dm/agent/${ADA_ID}?agent=${ADA_ID}&agentTab=memory`, {
      api: createFakeApi(seedLegacyState()),
    });
    await settle(8);
    expect(panel()).toBeNull();
    const side = pane() as HTMLElement;
    expect(within(side).getByRole("radio", { name: "Ajustes" }).getAttribute("aria-checked")).toBe("true");
    expect(tab(/^Memória/).getAttribute("aria-selected")).toBe("true");
  });
});

describe("agent-only calls and sessions stay off human-only conversations, while person-to-person calls stay", () => {
  const openMoreMenu = async (header: HTMLElement) => {
    const button = within(header).getByRole("button", { name: "Mais" });
    button.focus();
    await act(async () => {
      fireEvent.keyDown(button, { key: "Enter" });
      fireEvent.keyUp(button, { key: "Enter" });
    });
    await settle(2);
    return screen().getByRole("menu");
  };

  /** The conversation's tabs and their "+", which starts a new session (session-tabs.test.tsx). */
  const sessions = (header: HTMLElement) => within(header).queryByRole("tablist", { name: "Sessões" });

  test("a person's DM keeps the person-to-person voice call, with no sessions", async () => {
    const header = await go(withRightHand(seedState()), "dm/person/u-joao");
    expect(screen().getByRole("button", { name: "Começar chamada de voz" })).toBeTruthy();
    expect(sessions(header)).toBeNull();
  });

  test("an agent's DM has its call and its sessions; one that can't be talked to has neither", async () => {
    const header = await go(withRightHand(seedState()), `dm/agent/${ADA_ID}`);
    expect(screen().getByRole("button", { name: "Ligar para Ada" })).toBeTruthy();
    expect(sessions(header)).toBeTruthy();
    cleanup();

    const state = withRightHand(seedState());
    const ada = state.agents.find((a) => a.id === ADA_ID);
    if (ada) {
      ada.canTalk = false;
      ada.ownerUserId = "u-joao";
    }
    const quiet = await go(state, `dm/agent/${ADA_ID}`);
    expect(screen().queryByRole("button", { name: "Ligar para Ada" })).toBeNull();
    expect(sessions(quiet)).toBeNull();
  });

  test("an agentless channel keeps person-to-person voice call and hides Nova sessão and Doug phone calls", async () => {
    const state = withRightHand(seedState());
    state.channelMembers[GENERAL_ID] = (state.channelMembers[GENERAL_ID] ?? []).filter((m) => m.type !== "agent");
    const header = await go(state, `c/${GENERAL_ID}`);
    expect(screen().getByRole("button", { name: "Começar chamada de voz" })).toBeTruthy();
    expect(within(header).queryByRole("button", { name: "Nova sessão" })).toBeNull();
    const menu = await openMoreMenu(header);
    expect(within(menu).queryByRole("menuitem", { name: "Sessões anteriores" })).toBeNull();
    expect(within(menu).queryByRole("menuitem", { name: "Me ligue" })).toBeNull();
    expect(within(menu).queryByRole("menuitem", { name: "Ligar para alguém" })).toBeNull();
    expect(within(menu).getByRole("menuitem", { name: "Buscar nesta conversa" })).toBeTruthy();
  });
});
