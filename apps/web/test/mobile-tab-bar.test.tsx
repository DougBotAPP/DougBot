import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import type { ApiClient, VideoReviewSummary } from "@dougbot/client";
import { act, cleanup, fireEvent, within } from "@testing-library/react";
import { COMPACT_QUERY } from "@/components/NavDrawer";
import {
  countToSchedule,
  countUnreadConversations,
  countUnreadThreads,
  MOBILE_TABS,
  mobilePlaceOfPath,
  mobileTabBadge,
  phoneNotices,
} from "@/components/Places";
import { PRIMARY_TOOLS, toolsPageTiles } from "@/pages/ToolsPage";
import { ADA_ID, createFakeApi, ENG_ID, GENERAL_ID, ORG_ID, seedState, withChatPrefs } from "./fake-api";
import { notification } from "./fakes/notifications";
import { renderApp, settle } from "./render";

let restore: (() => void) | null = null;
function onPhone() {
  const real = window.matchMedia.bind(window);
  window.matchMedia = ((query: string) =>
    query === COMPACT_QUERY || query === "(max-width: 640px)"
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
  const win = window as { __agentesDesktop?: unknown };
  const prevDesktop = win.__agentesDesktop;
  delete win.__agentesDesktop;
  restore = () => {
    window.matchMedia = real;
    if (prevDesktop !== undefined) win.__agentesDesktop = prevDesktop;
  };
}

afterEach(() => {
  cleanup();
  localStorage.clear();
  restore?.();
  restore = null;
});

const click = (el: Element) => act(async () => fireEvent.click(el));

describe("mobile web bottom tab bar — parity with iPhone app", () => {
  test("tab order and identifiers match apps/mobile/src/features/shell/places.ts exactly", async () => {
    const mobilePlaces = await Bun.file(
      new URL("../../mobile/src/features/shell/places.ts", import.meta.url).pathname,
    ).text();
    const match = /export const PLACES[^=]*=\s*\[([\s\S]*?)\];/.exec(mobilePlaces);
    expect(match).not.toBeNull();
    const mobileOrder = [...(match?.[1] ?? "").matchAll(/place:\s*"([^"]+)"/g)].map((m) => m[1] ?? "");
    const mobileGlyphs = [...(match?.[1] ?? "").matchAll(/glyph:\s*"([^"]+)"/g)].map((m) => m[1] ?? "");

    expect(MOBILE_TABS.map((t) => String(t.mobilePlace))).toEqual(mobileOrder);
    expect(MOBILE_TABS.map((t) => String(t.glyph))).toEqual(mobileGlyphs);
  });

  test("pure badge and path helpers match iPhone app rules", () => {
    expect(mobileTabBadge(0)).toBeUndefined();
    expect(mobileTabBadge(-3)).toBeUndefined();
    expect(mobileTabBadge(1)).toBe("1");
    expect(mobileTabBadge(99)).toBe("99");
    expect(mobileTabBadge(100)).toBe("99+");

    expect(
      countUnreadConversations({
        channels: [
          { isMember: true, unreadCount: 3, muted: false },
          { isMember: true, unreadCount: 5, muted: true },
          { isMember: false, unreadCount: 2, muted: false },
          { isMember: true, unreadCount: 0, muted: false },
        ],
        dms: [
          { unread: 2, with: { type: "agent", id: "a1" } },
          { unread: 1, with: { type: "agent", id: "hidden-a" } },
          { unread: 4, with: { type: "person", id: "p1" } },
        ],
        hiddenAgents: new Set(["hidden-a"]),
      }),
    ).toBe(3);

    expect(countUnreadThreads([{ unread: 0 }, { unread: 2 }, { unread: 1 }])).toBe(2);
    expect(
      countToSchedule([
        { status: "approved", released: false },
        { status: "approved", released: true },
        { status: "adjusting", released: false },
      ]),
    ).toBe(1);

    expect(mobilePlaceOfPath(`/org/${ORG_ID}/home`, true)).toBe("conversations");
    expect(mobilePlaceOfPath(`/org/${ORG_ID}/portal`, true)).toBe("portal");
    // What waits on the person is the top bar's bell, as in the app: its page marks no tab.
    expect(mobilePlaceOfPath(`/org/${ORG_ID}/notifications`, true)).toBeNull();
    expect(mobilePlaceOfPath(`/org/${ORG_ID}/notifications`, false)).toBe("tools");
    expect(mobilePlaceOfPath(`/org/${ORG_ID}/waiting`, false)).toBeNull();
    const t = ((key: string, o?: { count?: number }) =>
      key === "notifications.summaryWaiting" ? `${o?.count} esperando` : key) as never;
    expect(phoneNotices(t, ORG_ID, `/org/${ORG_ID}/home`, 2, true)).toEqual({
      href: `/org/${ORG_ID}/notifications`,
      icon: "bell",
      label: "notifications.title, 2 esperando",
      badge: "2",
      active: false,
    });
    expect(phoneNotices(t, ORG_ID, `/org/${ORG_ID}/waiting`, 0, false)).toEqual({
      href: `/org/${ORG_ID}/waiting`,
      icon: "decide",
      label: "places.decisions",
      active: true,
    });
    expect(mobilePlaceOfPath(`/org/${ORG_ID}/review`, true)).toBe("review");
    expect(mobilePlaceOfPath(`/org/${ORG_ID}/tools`, true)).toBe("tools");
    expect(mobilePlaceOfPath(`/org/${ORG_ID}/widgets`, true)).toBe("tools");
    expect(mobilePlaceOfPath(`/org/${ORG_ID}/settings/vault`, true)).toBe("tools");
    expect(mobilePlaceOfPath(`/org/${ORG_ID}/settings/devices`, true)).toBe("tools");
  });

  test("navigates the five tabs and the top bar's bell, updates the active pill, and shows counts from @dougbot/client", async () => {
    onPhone();
    const now = new Date().toISOString();
    const state = withChatPrefs(
      seedState({
        authConfig: { approvalPortal: true, zimMedia: true },
        notifications: [
          notification({
            id: "n-1",
            kind: "agent_question",
            waiting: true,
            actors: [{ type: "agent", id: ADA_ID }],
            source: { channelId: ENG_ID, messageId: "m-1" },
            latest: { title: "Pergunta", text: "Posso seguir?" },
            createdAt: now,
          }),
          notification({
            id: "n-2",
            kind: "secret_request",
            waiting: true,
            actors: [{ type: "agent", id: ADA_ID }],
            source: { channelId: GENERAL_ID, messageId: "m-2" },
            latest: { title: "Senha", text: "Preciso da chave." },
            createdAt: now,
          }),
        ],
      }),
      {},
    );
    const general = state.channels.find((c) => c.id === GENERAL_ID);
    if (general) {
      general.unreadCount = 4;
      general.lastMessage = {
        id: "m-last",
        authorType: "person",
        authorId: null,
        authorName: "Ana",
        preview: "Oi!",
        createdAt: now,
      };
    }
    const api = createFakeApi(state) as ApiClient;
    const reviews: VideoReviewSummary[] = [
      {
        id: "r1",
        medium: "video",
        title: "Teaser",
        client: "aurora",
        status: "in_review",
        version: 1,
        artifactId: null,
        cover: null,
        agent: { id: ADA_ID, name: "Ada", handle: "ada" },
        channelId: ENG_ID,
        threadId: null,
        openNotes: 0,
        updatedAt: now,
        createdAt: now,
      },
    ];
    api.videoReviews = { ...api.videoReviews, list: async () => ({ reviews }) } as ApiClient["videoReviews"];

    const { router } = await renderApp(`/org/${ORG_ID}/home`, { api });
    await settle(10);

    const bar = () => document.querySelector(".vd-tabbar.ac-tabbar") as HTMLElement;
    const labels = () => [...bar().querySelectorAll(".ac-tabbar__label")].map((el) => el.textContent?.trim() ?? "");

    expect(labels()).toEqual(["Chats", "Cooking", "Gestão", "Revisão", "Mais"]);
    expect(
      within(bar())
        .getByRole("link", { name: /^Conversas/ })
        .getAttribute("aria-current"),
    ).toBe("page");
    expect(
      within(bar())
        .getByRole("link", { name: /^Conversas/ })
        .querySelector(".ac-tabbar__badge")?.textContent,
    ).toBe("1");
    // What waits on the person: the bell at the top with its count, as the app's (never a fifth tab).
    const top = () => document.querySelector(".shell__bar") as HTMLElement;
    const bell = () => within(top()).getByRole("link", { name: /^Notificações/ });
    expect(bell().querySelector(".shell__bar-count")?.textContent).toBe("2");
    expect(
      within(bar())
        .getByRole("link", { name: /^Revisão/ })
        .querySelector(".ac-tabbar__badge")?.textContent,
    ).toBe("1");
    // Conversas page renders the conversations roster directly on a phone browser.
    expect(document.querySelector(".vd-roster")).not.toBeNull();

    await click(within(bar()).getByRole("link", { name: "Let's Get Cooking" }));
    await settle(8);
    expect(router.state.location.pathname).toBe(`/org/${ORG_ID}/cooking`);
    expect(bar().querySelector('[aria-current="page"]')?.getAttribute("data-place")).toBe("cooking");

    // Tap each remaining tab and verify route + active indicator index.
    await click(within(bar()).getByRole("link", { name: /^Gestão/ }));
    await settle(8);
    expect(router.state.location.pathname).toBe(`/org/${ORG_ID}/portal`);
    expect(
      within(bar())
        .getByRole("link", { name: /^Gestão/ })
        .getAttribute("aria-current"),
    ).toBe("page");

    await click(bell());
    await settle(8);
    expect(router.state.location.pathname).toBe(`/org/${ORG_ID}/notifications`);
    expect(bell().getAttribute("aria-current")).toBe("page");
    expect(bar().querySelector('[aria-current="page"]')).toBeNull();

    await click(within(bar()).getByRole("link", { name: /^Revisão/ }));
    await settle(8);
    expect(router.state.location.pathname).toBe(`/org/${ORG_ID}/review`);
    expect(
      within(bar())
        .getByRole("link", { name: /^Revisão/ })
        .getAttribute("aria-current"),
    ).toBe("page");

    await click(within(bar()).getByRole("link", { name: /^Ferramentas/ }));
    await settle(8);
    expect(router.state.location.pathname).toBe(`/org/${ORG_ID}/tools`);
    expect(
      within(bar())
        .getByRole("link", { name: /^Ferramentas/ })
        .getAttribute("aria-current"),
    ).toBe("page");

    // Ferramentas grid includes Senhas e acessos and Computador alongside the other primary tools.
    const toolsPage = document.querySelector(".tools-page") as HTMLElement;
    expect(
      within(toolsPage)
        .getByRole("link", { name: /^Senhas e acessos/ })
        .getAttribute("href"),
    ).toBe(`/org/${ORG_ID}/settings/vault`);
    expect(
      within(toolsPage)
        .getByRole("link", { name: /^Computador/ })
        .getAttribute("href"),
    ).toBe(`/org/${ORG_ID}/settings/devices`);
  });

  test("ToolsPage primary grid matches the 10 iPhone app tools in order", () => {
    expect(PRIMARY_TOOLS).toEqual([
      "issues",
      "routines",
      "drive",
      "calendar",
      "whatsapp",
      "dashboards",
      "media",
      "team",
      "vault",
      "computer",
    ]);
    const all = toolsPageTiles([], { media: true, whatsapp: true, member: true });
    expect(all.first).toEqual([...PRIMARY_TOOLS]);
    expect(all.more).not.toContain("widgets");

    const withWidgets = toolsPageTiles([], { media: true, whatsapp: true, member: true, homeWidgets: true });
    expect(withWidgets.first).toEqual([...PRIMARY_TOOLS]);
    expect(withWidgets.more).toContain("widgets");

    const hiddenWidgets = toolsPageTiles(["widgets"], { media: true, whatsapp: true, member: true, homeWidgets: true });
    expect(hiddenWidgets.more).not.toContain("widgets");
  });

  test("Cooking is a personal navigation choice, persisted without hiding Tasks", async () => {
    onPhone();
    const state = withChatPrefs(seedState(), { simpleMode: true });
    const show = async (path: string) => {
      cleanup();
      await renderApp(`/org/${ORG_ID}/${path}`, { api: createFakeApi(state) });
      await settle(10);
    };
    const toggle = () => within(document.body).getByRole("switch", { name: "Mostrar Let's Get Cooking" });
    const tab = () => document.querySelector('.ac-tabbar [data-place="cooking"]');
    try {
      await show("settings/start");
      expect(toggle().getAttribute("aria-checked")).toBe("true");
      await click(toggle());
      expect(tab()).toBeNull();
      await show("tools");
      expect(document.querySelector(".tools-page .cook-entry")).toBeNull();
      expect(document.querySelector('.tools-page a[href$="/issues"]')).not.toBeNull();
      await show("settings/start");
      expect(toggle().getAttribute("aria-checked")).toBe("false");
      await click(toggle());
      expect(tab()).not.toBeNull();
    } finally {
      localStorage.removeItem(`dougbot.cookingEntry.${state.me?.user.id}.${ORG_ID}`);
    }
  });
  for (const route of ["home", "tools"]) {
    test(`Cooking entry in phone ${route} opens projects without tasks and respects workspace visibility`, async () => {
      onPhone();
      const state = withChatPrefs(seedState(), { simpleMode: true });
      const path = `/org/${ORG_ID}/${route}`;
      const { router } = await renderApp(path, { api: createFakeApi(state) });
      await settle(10);
      const find = () =>
        document.querySelector<HTMLAnchorElement>(
          route === "home" ? ".vd-roster .cook-entry" : ".tools-page .cook-entry",
        );
      expect(find()?.textContent).toContain("Let's Get Cooking");
      await click(find() as HTMLAnchorElement);
      await settle(8);
      expect(router.state.location.pathname).toBe(`/org/${ORG_ID}/cooking`);
      cleanup();
      const hidden = withChatPrefs(seedState(), { simpleMode: true });
      if (hidden.me?.organizations[0]) hidden.me.organizations[0].hiddenTools = ["issues"];
      await renderApp(path, { api: createFakeApi(hidden) });
      await settle(8);
      expect(find()).toBeNull();
    });
  }
  test("Ferramentas shows Widgets only when HOME_WIDGETS is enabled and not hidden, and keeps the Ferramentas tab active on /widgets", async () => {
    onPhone();
    const offState = withChatPrefs(seedState({ authConfig: { homeWidgets: false } }), {});
    await renderApp(`/org/${ORG_ID}/tools`, { api: createFakeApi(offState) });
    await settle(10);
    expect(document.querySelector('[data-tool="widgets"]')).toBeNull();
    cleanup();

    const hiddenState = withChatPrefs(seedState({ authConfig: { homeWidgets: true } }), {});
    if (hiddenState.me?.organizations[0]) hiddenState.me.organizations[0].hiddenTools = ["widgets"];
    await renderApp(`/org/${ORG_ID}/tools`, { api: createFakeApi(hiddenState) });
    await settle(10);
    expect(document.querySelector('[data-tool="widgets"]')).toBeNull();
    cleanup();

    const onState = withChatPrefs(seedState({ authConfig: { homeWidgets: true } }), {});
    const { router } = await renderApp(`/org/${ORG_ID}/tools`, { api: createFakeApi(onState) });
    await settle(10);

    const tile = document.querySelector<HTMLAnchorElement>('[data-tool="widgets"]');
    expect(tile).not.toBeNull();
    expect(tile?.getAttribute("href")).toBe(`/org/${ORG_ID}/widgets`);
    expect(tile?.textContent).toContain("Widgets");
    expect(tile?.textContent).toContain("widgets da sua tela de início");

    await click(tile as HTMLElement);
    await settle(10);
    expect(router.state.location.pathname).toBe(`/org/${ORG_ID}/widgets`);
    expect(document.querySelector(".widgets-page")).not.toBeNull();
    const bar = document.querySelector(".vd-tabbar.ac-tabbar") as HTMLElement;
    expect(
      within(bar)
        .getByRole("link", { name: /^Ferramentas/ })
        .getAttribute("aria-current"),
    ).toBe("page");
  });

  test("mobile command palette (+) lists Widgets only when HOME_WIDGETS is enabled and not hidden", async () => {
    onPhone();
    const openAndFilter = async () => {
      const top = document.querySelector(".shell__bar") as HTMLElement;
      await click(within(top).getByRole("button", { name: "Ir para…" }));
      await settle(10);
      const input = within(document.body).getByRole("combobox", { name: "Ir para, ou pedir a um agente" });
      await act(async () => fireEvent.change(input, { target: { value: "Widgets" } }));
      await settle(4);
      return input;
    };

    await renderApp(`/org/${ORG_ID}/home`, {
      api: createFakeApi(withChatPrefs(seedState({ authConfig: { homeWidgets: false } }), {})),
    });
    await settle(10);
    await openAndFilter();
    expect(within(document.body).queryByRole("option", { name: /^Widgets/ })).toBeNull();
    cleanup();

    const hiddenState = withChatPrefs(seedState({ authConfig: { homeWidgets: true } }), {});
    if (hiddenState.me?.organizations[0]) hiddenState.me.organizations[0].hiddenTools = ["widgets"];
    await renderApp(`/org/${ORG_ID}/home`, { api: createFakeApi(hiddenState) });
    await settle(10);
    await openAndFilter();
    expect(within(document.body).queryByRole("option", { name: /^Widgets/ })).toBeNull();
    cleanup();

    const { router } = await renderApp(`/org/${ORG_ID}/home`, {
      api: createFakeApi(withChatPrefs(seedState({ authConfig: { homeWidgets: true } }), {})),
    });
    await settle(10);
    await openAndFilter();
    const option = within(document.body).getByRole("option", { name: /^Widgets/ });
    await click(option);
    await settle(10);
    expect(router.state.location.pathname).toBe(`/org/${ORG_ID}/widgets`);
  });

  test("Settings › General › Ferramentas na barra toggles Widgets only when HOME_WIDGETS is enabled", async () => {
    await renderApp(`/org/${ORG_ID}/settings/general`, {
      api: createFakeApi(seedState({ authConfig: { homeWidgets: false } })),
    });
    await settle(10);
    expect(document.querySelector("#set-tool-widgets")).toBeNull();
    cleanup();

    const state = seedState({ authConfig: { homeWidgets: true } });
    await renderApp(`/org/${ORG_ID}/settings/general`, { api: createFakeApi(state) });
    await settle(10);
    const toggle = document.querySelector<HTMLButtonElement>("#set-tool-widgets");
    expect(toggle).not.toBeNull();
    expect(toggle?.getAttribute("aria-checked")).toBe("true");
    await click(toggle as HTMLElement);
    await settle(6);
    expect(
      state.calls.some(
        (c) => c.method === "orgs.updateSettings" && JSON.stringify(c.args).includes('"hiddenTools":["widgets"]'),
      ),
    ).toBe(true);
    expect(toggle?.getAttribute("aria-checked")).toBe("false");
  });

  test("top-right avatar opens AccountSheet and personal workspaces share the same tab bar", async () => {
    onPhone();
    const state = withChatPrefs(seedState(), {});
    const org = state.me?.organizations[0];
    if (org) org.mode = "personal";
    await renderApp(`/org/${ORG_ID}/home`, { api: createFakeApi(state) });
    await settle(8);

    expect(document.querySelector(".vd-tabbar.ac-tabbar")).not.toBeNull();
    const bar = document.querySelector(".shell__bar") as HTMLElement;
    expect(within(bar).queryByRole("button", { name: "Abrir menu" })).toBeNull();
    await click(within(bar).getByRole("button", { name: "Sua conta e o workspace" }));
    await settle(4);
    expect(document.querySelector(".vd-acct")).not.toBeNull();
  });

  test("rotation resets the keyboard height threshold while a keyboard still hides the tab bar", async () => {
    onPhone();
    const vv = Object.assign(new EventTarget(), { height: 844 });
    const keys = ["innerWidth", "innerHeight", "visualViewport"] as const;
    const previous = keys.map((key) => Object.getOwnPropertyDescriptor(window, key));
    function resize(width: number, height: number, visible = height) {
      Object.defineProperties(window, {
        innerWidth: { configurable: true, value: width },
        innerHeight: { configurable: true, value: height },
        visualViewport: { configurable: true, value: vv },
      });
      vv.height = visible;
      vv.dispatchEvent(new Event("resize"));
    }
    try {
      resize(390, 844);
      await renderApp(`/org/${ORG_ID}/home`, { api: createFakeApi(withChatPrefs(seedState(), {})) });
      await settle(8);
      const bar = document.querySelector(".vd-tabbar.ac-tabbar");
      expect(bar).toBeTruthy();
      await act(async () => resize(667, 375));
      expect(bar?.hasAttribute("data-hidden")).toBe(false);
      await act(async () => resize(667, 375, 190));
      expect(bar?.getAttribute("data-hidden")).toBe("true");
      await act(async () => resize(390, 844));
      expect(bar?.hasAttribute("data-hidden")).toBe(false);
    } finally {
      keys.forEach((key, index) => {
        const descriptor = previous[index];
        if (descriptor) Object.defineProperty(window, key, descriptor);
        else Reflect.deleteProperty(window, key);
      });
    }
  });

  test("desktop viewport keeps the sidebar and renders no mobile tab bar", async () => {
    const state = withChatPrefs(seedState(), {});
    await renderApp(`/org/${ORG_ID}/home`, { api: createFakeApi(state) });
    await settle(8);

    expect(document.querySelector(".vd-tabbar.ac-tabbar")).toBeNull();
    expect(document.querySelector(".sidebar")).not.toBeNull();
  });

  test("Liquid Glass CSS has backdrop-filter fallback, reduced-transparency, reduced-motion, keyboard hiding, and zero JS scroll listeners", async () => {
    const [vidroCss, placesTsx, tabBarTsx] = await Promise.all([
      Bun.file(new URL("../../../packages/ui/src/styles/vidro.css", import.meta.url).pathname).text(),
      Bun.file(new URL("../src/components/Places.tsx", import.meta.url).pathname).text(),
      Bun.file(new URL("../../../packages/ui/src/components/MobileTabBar.tsx", import.meta.url).pathname).text(),
    ]);

    expect(vidroCss).toMatch(/backdrop-filter:\s*var\(--dg-lens,\s*\)\s*blur\(/);
    expect(vidroCss).toContain("@supports not ((backdrop-filter: blur(1px)) or (-webkit-backdrop-filter: blur(1px)))");
    expect(vidroCss).toContain("prefers-reduced-transparency: reduce");
    expect(vidroCss).toContain("prefers-reduced-motion: reduce");
    expect(vidroCss).toContain("env(safe-area-inset-bottom");
    expect(vidroCss).toContain(":has(.ac-composer :focus)");

    // Zero JS scroll listeners for the tab bar.
    expect(placesTsx).not.toMatch(/addEventListener\(\s*["']scroll["']/);
    expect(tabBarTsx).not.toMatch(/addEventListener\(\s*["']scroll["']/);
  });
});
