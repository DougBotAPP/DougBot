import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import type { StartChoice } from "@dougbot/client";
import { act, cleanup } from "@testing-library/react";
import { showWorkspace } from "@/lib/start";
import {
  createFakeApi,
  ENG_ID,
  type FakeState,
  GENERAL_ID,
  LODI_ID,
  ORG_ID,
  seedLegacyState,
  seedState,
  withRightHand,
} from "./fake-api";
import { pick } from "./new-agent-flow";
import { renderApp, screen, settle } from "./render";

afterEach(() => {
  cleanup();
  localStorage.clear();
});

describe("what opens when the app starts", () => {
  const opening = async (start: StartChoice | undefined, prepare?: (state: FakeState) => void) => {
    const state = seedLegacyState();
    if (state.me?.organizations[0] && start) state.me.organizations[0].start = start;
    prepare?.(state);
    return renderApp("/", { api: createFakeApi(state) });
  };

  test("Início by default, a chosen channel, or where I left off", async () => {
    let { router } = await opening(undefined);
    expect(router.state.location.pathname).toBe(`/org/${ORG_ID}/home`);
    expect(screen().getByRole("button", { name: "Personalizar" })).toBeTruthy();
    cleanup();

    ({ router } = await opening({ page: "channel", channelId: ENG_ID }));
    expect(router.state.location.pathname).toBe(`/org/${ORG_ID}/c/${ENG_ID}`);
    cleanup();

    // The page this browser showed last in the workspace.
    localStorage.setItem("agentes.lastPlace", JSON.stringify({ [ORG_ID]: `/org/${ORG_ID}/wiki` }));
    ({ router } = await opening({ page: "last", channelId: null }));
    expect(router.state.location.pathname).toBe(`/org/${ORG_ID}/wiki`);
  });

  test("a channel I left, or a last place there, opens Início", async () => {
    const left = (state: FakeState) => {
      state.channels = state.channels.map((c) => (c.id === GENERAL_ID ? { ...c, isMember: false } : c));
    };
    let { router } = await opening({ page: "channel", channelId: GENERAL_ID }, left);
    expect(router.state.location.pathname).toBe(`/org/${ORG_ID}/home`);
    cleanup();
    localStorage.setItem("agentes.lastPlace", JSON.stringify({ [ORG_ID]: `/org/${ORG_ID}/c/${GENERAL_ID}` }));
    ({ router } = await opening({ page: "last", channelId: null }, left));
    expect(router.state.location.pathname).toBe(`/org/${ORG_ID}/home`);
  });

  test("a personal workspace opens on the last conversation, else on its right hand's", async () => {
    const personal = (state: FakeState) => {
      if (state.me?.organizations[0]) state.me.organizations[0].mode = "personal";
      withRightHand(state);
    };
    let { router } = await opening({ page: "home", channelId: null }, personal);
    await settle(4);
    expect(router.state.location.pathname).toBe(`/org/${ORG_ID}/dm/agent/${LODI_ID}`);
    cleanup();

    // A page that isn't a conversation doesn't count: still the right hand's.
    showWorkspace(null);
    localStorage.setItem("agentes.lastPlace", JSON.stringify({ [ORG_ID]: `/org/${ORG_ID}/wiki` }));
    ({ router } = await opening({ page: "home", channelId: null }, personal));
    await settle(4);
    expect(router.state.location.pathname).toBe(`/org/${ORG_ID}/dm/agent/${LODI_ID}`);
    cleanup();

    showWorkspace(null);
    localStorage.setItem("agentes.lastPlace", JSON.stringify({ [ORG_ID]: `/org/${ORG_ID}/c/${ENG_ID}` }));
    ({ router } = await opening({ page: "home", channelId: null }, personal));
    await settle(4);
    expect(router.state.location.pathname).toBe(`/org/${ORG_ID}/c/${ENG_ID}`);
    cleanup();

    // A chosen channel still wins.
    showWorkspace(null);
    ({ router } = await opening({ page: "channel", channelId: GENERAL_ID }, personal));
    expect(router.state.location.pathname).toBe(`/org/${ORG_ID}/c/${GENERAL_ID}`);
  });

  test("only when the workspace opens: inside it, its address is Início, and a link's request goes there too", async () => {
    const { router } = await opening({ page: "channel", channelId: ENG_ID });
    expect(router.state.location.pathname).toBe(`/org/${ORG_ID}/c/${ENG_ID}`);
    await act(() => router.navigate({ to: "/org/$orgId", params: { orgId: ORG_ID } }));
    await settle(4);
    expect(router.state.location.pathname).toBe(`/org/${ORG_ID}/home`);
    cleanup();

    // A new tab opens the email's link: the workspace opens, and the request still goes to Início.
    showWorkspace(null);
    const email = seedState();
    if (email.me?.organizations[0]) email.me.organizations[0].start = { page: "channel", channelId: ENG_ID };
    const link = await renderApp(`/org/${ORG_ID}?connect=ai`, { api: createFakeApi(email) });
    await settle();
    expect(link.router.state.location.pathname).toBe(`/org/${ORG_ID}/home`);
    expect(screen().getByRole("dialog", { name: "Conectar uma IA" })).toBeTruthy();
  });

  test("chosen in Ajustes › Sua conta, kept on the server for every device", async () => {
    const state = seedLegacyState();
    await renderApp(`/org/${ORG_ID}/settings/account`, { api: createFakeApi(state) });
    await settle(6);
    const choice = screen().getByRole("combobox", { name: "Ao abrir o app" });
    expect(choice.textContent).toBe("Início");
    await pick(choice, "#eng");
    expect(state.calls).toContainEqual({
      method: "orgs.setStart",
      args: [ORG_ID, { page: "channel", channelId: ENG_ID }],
    });
    expect(state.me?.organizations[0]?.start).toEqual({ page: "channel", channelId: ENG_ID });
    expect(screen().getByRole("combobox", { name: "Ao abrir o app" }).textContent).toBe("#eng");
    await pick(screen().getByRole("combobox", { name: "Ao abrir o app" }), "Onde você parou");
    expect(state.me?.organizations[0]?.start).toEqual({ page: "last", channelId: null });
  });
});
