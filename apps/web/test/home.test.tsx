import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import type { ApiClient, Mission, Routine, StartChoice, WorkingRun } from "@dougbot/client";
import { act, cleanup, fireEvent, within } from "@testing-library/react";
import { showWorkspace } from "@/lib/start";
import {
  createFakeApi,
  ENG_ID,
  type FakeState,
  GENERAL_ID,
  LODI_ID,
  ORG_ID,
  seedState,
  withRightHand,
} from "./fake-api";
import { pick } from "./new-agent-flow";
import { renderApp, screen, settle } from "./render";

afterEach(() => {
  cleanup();
  localStorage.clear();
});

const click = (el: Element) => act(async () => fireEvent.click(el));
/** The fake backend with what Início reads that it doesn't fill by itself: the runs at work, missions and routines. */
function backend(
  state: FakeState,
  extra: { runs?: WorkingRun[]; waiting?: Mission[]; active?: Mission[]; routines?: Routine[] } = {},
): ApiClient {
  const base = createFakeApi(state);
  return {
    ...base,
    working: { list: async () => structuredClone(extra.runs ?? []) },
    missions: {
      ...base.missions,
      list: async (_orgId, query = {}) => {
        const missions =
          query.status === "waiting_you"
            ? (extra.waiting ?? [])
            : query.status === "active"
              ? (extra.active ?? [])
              : [];
        return structuredClone({
          missions,
          counts: { active: extra.active?.length ?? 0, waitingYou: extra.waiting?.length ?? 0, closed: 0 },
        });
      },
    },
    routines: { ...base.routines, list: async () => structuredClone(extra.routines ?? []) },
  };
}

describe("Conversas, the home (docs/adr/doug-0055-redesign-vidro.md)", () => {
  const widgets = () => [...document.querySelectorAll(".vd-widget")].map((w) => w.getAttribute("data-widget"));
  const pages = () =>
    [...document.querySelectorAll(".vd-widgets__page")].map((p) => p.querySelectorAll(".vd-widget").length);

  test("its small title and the widgets, two to a page: Decisões and Alterações first; nothing else", async () => {
    // A workspace with the approval portal (`portalHere`); without it Alterações isn't there (portal-soon.test.tsx).
    await renderApp(`/org/${ORG_ID}/home`, { api: backend(seedState({ authConfig: { approvalPortal: true } })) });
    await settle(4);
    expect(screen().getByRole("heading", { level: 1 }).textContent).toBe("Conversas");
    expect(widgets()).toEqual(["decisions", "changes", "working", "agenda"]);
    expect(pages()).toEqual([2, 2]);
    expect(screen().getAllByRole("tab", { name: /^Página / })).toHaveLength(2);
    // What Início held moved (Decisões, Ferramentas, Ajustes): no section, no Personalizar, no start choice here.
    expect(screen().queryByRole("button", { name: "Personalizar" })).toBeNull();
    expect(screen().queryByRole("combobox", { name: "Ao abrir o app" })).toBeNull();
    // The one row besides them: DougBot's apps on this person's computer and iPhone, once on this browser.
    expect(document.querySelector(".home-section, .ac-mediarow:not(.home-apps)")).toBeNull();
  });

  test("Editar: '−' takes one out, '+ Widget' puts one in; each change kept for me on the server", async () => {
    const state = seedState({ authConfig: { approvalPortal: true } });
    await renderApp(`/org/${ORG_ID}/home`, { api: backend(state) });
    await settle(4);
    await click(screen().getByRole("button", { name: "Editar" }));
    expect(document.querySelector(".vd-widgets")?.getAttribute("data-editing")).toBe("true");
    await click(screen().getByRole("button", { name: "Tirar Time agora" }));
    expect(state.calls).toContainEqual({
      method: "orgs.setChatPrefs",
      args: [ORG_ID, { homeWidgets: ["decisions", "changes", "agenda"] }],
    });
    await click(screen().getByRole("button", { name: "+ Widget" }));
    const sheet = screen().getByRole("dialog", { name: "Adicionar widget" });
    await click(within(sheet).getByRole("button", { name: /^Revisão/ }));
    expect(state.calls.findLast((c) => c.method === "orgs.setChatPrefs")?.args).toEqual([
      ORG_ID,
      { homeWidgets: ["decisions", "changes", "agenda", "review"] },
    ]);
  });
});

describe("what opens when the app starts", () => {
  const opening = async (start: StartChoice | undefined, prepare?: (state: FakeState) => void) => {
    const state = seedState();
    if (state.me?.organizations[0] && start) state.me.organizations[0].start = start;
    prepare?.(state);
    return renderApp("/", { api: backend(state) });
  };

  test("Início by default, a chosen channel, or where I left off", async () => {
    let { router } = await opening(undefined);
    expect(router.state.location.pathname).toBe(`/org/${ORG_ID}/home`);
    expect(screen().getByRole("heading", { level: 1 }).textContent).toBe("Conversas");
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
    const link = await renderApp(`/org/${ORG_ID}?connect=ai`, { api: backend(email) });
    await settle();
    expect(link.router.state.location.pathname).toBe(`/org/${ORG_ID}/home`);
    expect(screen().getByRole("dialog", { name: "Conectar uma IA" })).toBeTruthy();
  });

  test("chosen in Ajustes › Sua conta (docs/adr/doug-0055-redesign-vidro.md), kept on the server for every device", async () => {
    const state = seedState();
    await renderApp(`/org/${ORG_ID}/settings/account`, { api: backend(state) });
    await settle(4);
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
