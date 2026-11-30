import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import type { ApiClient, VideoReviewSummary } from "@dougbot/client";
import { Icon } from "@dougbot/ui";
import { act, cleanup, fireEvent, render, within } from "@testing-library/react";
import { COMPACT_QUERY } from "@/components/NavDrawer";
import { ADA_ID, createFakeApi, ENG_ID, GENERAL_ID, ORG_ID, seedState, withChatPrefs } from "./fake-api";
import { notification } from "./fakes/notifications";
import { renderApp, screen, settle } from "./render";

/** A phone: only the compact query matches (the rest goes to the real `matchMedia`). */
let restore: (() => void) | null = null;
function onPhone() {
  const real = window.matchMedia.bind(window);
  window.matchMedia = ((query: string) =>
    query === COMPACT_QUERY
      ? ({
          matches: true,
          media: query,
          onchange: null,
          addEventListener: () => {},
          removeEventListener: () => {},
          addListener: () => {},
          removeListener: () => {},
          dispatchEvent: () => false,
        } as unknown as MediaQueryList)
      : real(query)) as typeof window.matchMedia;
  restore = () => {
    window.matchMedia = real;
  };
}

afterEach(() => {
  cleanup();
  localStorage.clear();
  restore?.();
  restore = null;
});

const click = (el: Element) => act(async () => fireEvent.click(el));
/**
 * A personal workspace: on a phone its sidebar is the drawer behind the menu button. A team's narrow screens have the
 * five places in the tab bar and the face opens the account sheet instead (docs/adr/doug-0055-redesign-vidro.md).
 */
const go = async (path: string, personal = true) => {
  const state = seedState();
  const org = state.me?.organizations[0];
  if (org && personal) org.mode = "personal";
  const r = await renderApp(`/org/${ORG_ID}/${path}`, { api: createFakeApi(state) });
  await settle(6);
  return r;
};
const nav = () => screen().getByRole("navigation", { name: "Navegação do workspace" });
const menuButton = () => screen().getAllByRole("button", { name: "Abrir menu" })[0] as HTMLElement;

describe("the sidebar on a phone (drawer)", () => {
  test("wide screens have no menu button: the sidebar is always there", async () => {
    await go(`c/${GENERAL_ID}`);
    expect(screen().queryByRole("button", { name: "Abrir menu" })).toBeNull();
    expect(nav().getAttribute("data-open")).toBe("false");
  });

  test("the menu button opens it; Esc closes it and focus goes back", async () => {
    onPhone();
    await go(`c/${GENERAL_ID}`);
    const button = menuButton();
    expect(button.getAttribute("aria-controls")).toBe(nav().id);
    expect(button.getAttribute("aria-expanded")).toBe("false");

    button.focus();
    await click(button);
    expect(nav().getAttribute("data-open")).toBe("true");
    expect(button.getAttribute("aria-expanded")).toBe("true");
    expect(document.activeElement === nav()).toBe(true);
    // The page behind can't be reached while it's open.
    // The work area (an offline-computer notice and the page) is inert as a whole.
    const main = document.querySelector(".shell__work") as HTMLElement;
    expect(main.inert).toBe(true);

    await act(async () => {
      fireEvent.keyDown(nav(), { key: "Escape" });
    });
    expect(nav().getAttribute("data-open")).toBe("false");
    expect(main.inert).toBe(false);
    expect(document.activeElement === button).toBe(true);
  });

  test("a conversation's header has the back arrow to Conversas, not the menu (the phone mock's chat)", async () => {
    onPhone();
    const { router } = await go(`c/${GENERAL_ID}`, false);
    const header = document.querySelector(".channel__header") as HTMLElement;
    expect(within(header).queryByRole("button", { name: "Abrir menu" })).toBeNull();
    await click(within(header).getByRole("button", { name: "Voltar" }));
    await settle(6);
    expect(router.state.location.pathname).toBe(`/org/${ORG_ID}/home`);
  });

  test("a tap on the dimmed page closes it", async () => {
    onPhone();
    await go(`c/${GENERAL_ID}`);
    await click(menuButton());
    expect(nav().getAttribute("data-open")).toBe("true");
    await click(document.querySelector(".shell__scrim") as HTMLElement);
    expect(nav().getAttribute("data-open")).toBe("false");
    expect(document.querySelector(".shell__scrim")).toBeNull();
  });

  test("following a link closes it, and the new page has the menu in its top bar", async () => {
    onPhone();
    const { router } = await go(`c/${GENERAL_ID}`);
    await click(menuButton());
    // Drive, one of a personal workspace's tool rows.
    await click(within(nav()).getByRole("link", { name: "Drive" }));
    await settle(6);
    expect(router.state.location.pathname).toBe(`/org/${ORG_ID}/drive`);
    expect(nav().getAttribute("data-open")).toBe("false");
    // Not a chat page: the shell's bar has the menu.
    const bar = document.querySelector(".shell__bar") as HTMLElement;
    expect(within(bar).getByRole("button", { name: "Abrir menu" })).toBeTruthy();
  });

  test("a link to the page already open closes it too", async () => {
    onPhone();
    await go("drive");
    await click(menuButton());
    expect(nav().getAttribute("data-open")).toBe("true");
    await click(within(nav()).getByRole("link", { name: "Drive" }));
    await settle();
    expect(nav().getAttribute("data-open")).toBe("false");
  });
});

describe("team workspaces and lab shape on a phone", () => {
  test("team ShellBar includes NavToggle on /home so the conversations drawer is reachable", async () => {
    onPhone();
    await go("home", false);
    const bar = document.querySelector(".shell__bar") as HTMLElement;
    const toggle = within(bar).getByRole("button", { name: "Abrir menu" });
    expect(toggle.classList.contains("shell__bar-round")).toBe(true);
    await click(toggle);
    expect(nav().getAttribute("data-open")).toBe("true");
  });

  test("labShape PlacesTabBar unifies Revisão badge, shows Tarefas, uses approve icon for Portal, and opens drawer on /home click", async () => {
    onPhone();
    const state = withChatPrefs(
      seedState({
        notifications: [
          notification({
            id: "n-secret-mobile",
            kind: "secret_request",
            waiting: true,
            actors: [{ type: "agent", id: ADA_ID }],
            source: { channelId: ENG_ID, messageId: "m-1" },
            latest: { title: "Senha do painel", text: "Para publicar o pacote." },
            createdAt: new Date().toISOString(),
          }),
        ],
      }),
      {},
    );
    state.approvals = [];
    state.proposals = [];
    const api = createFakeApi(state) as ApiClient;
    const reviews: VideoReviewSummary[] = [
      {
        id: "rev-1",
        medium: "video",
        title: "Reel produto",
        client: "aurora",
        status: "in_review",
        version: 1,
        artifactId: null,
        cover: null,
        agent: { id: ADA_ID, name: "Ada", handle: "ada" },
        channelId: ENG_ID,
        threadId: null,
        openNotes: 0,
        updatedAt: new Date().toISOString(),
        createdAt: new Date().toISOString(),
      },
    ];
    api.videoReviews = { ...api.videoReviews, list: async () => ({ reviews }) } as ApiClient["videoReviews"];

    await renderApp(`/org/${ORG_ID}/home`, { api });
    await settle(8);

    const tabs = document.querySelector(".vd-tabbar") as HTMLElement;
    const links = within(tabs).getAllByRole("link");
    expect(links.map((l) => l.getAttribute("href"))).toEqual([
      `/org/${ORG_ID}/home`,
      `/org/${ORG_ID}/portal`,
      `/org/${ORG_ID}/issues`,
      `/org/${ORG_ID}/review`,
      `/org/${ORG_ID}/tools`,
    ]);
    expect(within(tabs).getByRole("link", { name: /Tarefas/ })).toBeTruthy();
    expect(within(tabs).queryByRole("link", { name: /^Decisões\b/ })).toBeNull();
    expect(tabs.querySelector('a[href$="/waiting"]')).toBeNull();
    const reviewTab = within(tabs).getByRole("link", { name: /Revisão/ });
    expect(reviewTab.querySelector(".places__count")?.textContent).toBe("2");

    const portalTab = within(tabs).getByRole("link", { name: "Portal" });
    const expectedIcon = render(<Icon name="approve" size={18} />);
    expect(portalTab.querySelector("svg")?.innerHTML).toBe(expectedIcon.container.querySelector("svg")?.innerHTML);

    expect(nav().getAttribute("data-open")).toBe("false");
    await click(within(tabs).getByRole("link", { name: "Conversas" }));
    expect(nav().getAttribute("data-open")).toBe("true");
  });

  test("non-lab org keeps classic Decisões in PlacesTabBar", async () => {
    onPhone();
    await go("home", false);
    const tabs = document.querySelector(".vd-tabbar") as HTMLElement;
    expect(within(tabs).getByRole("link", { name: /Decisões/ })).toBeTruthy();
    expect(within(tabs).queryByRole("link", { name: /Tarefas/ })).toBeNull();
  });
});
