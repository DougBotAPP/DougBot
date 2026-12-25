import { afterEach, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { act, cleanup, fireEvent, within } from "@testing-library/react";
import { ADA_ID, createFakeApi, ORG_ID, seedDm, seedState } from "./fake-api";
import { renderApp, screen, settle } from "./render";

afterEach(() => {
  cleanup();
  localStorage.clear();
});

const SALES = "0193e0a0-0000-7000-8000-00000000a001";
const chat = (id: string, unread: number, minutes: number, more = {}) => ({
  id,
  phone: "5511999990000",
  name: id,
  group: false,
  lastAt: new Date(Date.now() - minutes * 60_000).toISOString(),
  lastText: `de ${id}`,
  lastKind: "text",
  lastFromMe: false,
  unread,
  photo: false,
  ...more,
});
// As the server lists them: the latest first.
const CHATS = [
  chat("Marina", 0, 1, { lastFromMe: true }),
  chat("Caio", 0, 2, { lastText: "", lastKind: "audio" }),
  chat("Beto", 3, 3),
  chat("Obra", 1, 4, { group: true }),
  chat("Renata", 0, 5),
  chat("Hugo", 0, 6),
];

/** The app at Início with three numbers: one mine, one I only manage, one shared from another workspace. */
async function open(view: object, chats = CHATS) {
  const state = seedState();
  seedDm(state, { type: "agent", id: ADA_ID }, { unread: 2 });
  state.sidebarView = { agentSort: "recent", showAllAgents: false, pins: null, ...view } as never;
  const unread = chats.filter((c) => c.unread > 0);
  const asked: string[] = [];
  const whatsapp = {
    overview: async () => ({
      on: true,
      manage: true,
      accounts: [
        {
          id: SALES,
          label: "Comercial",
          status: "connected",
          mine: true,
          manage: true,
          unreadCount: unread.reduce((n, c) => n + c.unread, 0),
          unreadChats: unread.length,
        },
        { id: "managed", label: "Suporte", status: "connected", mine: false, manage: true },
        { id: "shared", label: "Outro", status: "connected", mine: true, shared: true, manage: false },
      ],
    }),
    chats: async (_org: string, account: string, _cursor: unknown, options: { filter?: string } = {}) => {
      asked.push(`${account}:${options.filter ?? "all"}`);
      return { chats: options.filter === "unread" ? unread : chats, next: null };
    },
  };
  await renderApp(`/org/${ORG_ID}/home`, { api: Object.assign(createFakeApi(state), { whatsapp }) as never });
  await settle(12);
  return { state, asked };
}
const part = () => screen().queryByRole("region", { name: "WhatsApp · Comercial" });
const names = () => [...(part()?.querySelectorAll(".lab-side__row-name") ?? [])].map((n) => n.textContent);
const unreadTab = () => screen().getByRole("tab", { name: /^Não lidas/ });

test("off until asked for: no part, no conversation read, none of it among the unread", async () => {
  const { asked } = await open({});
  expect(part()).toBeNull();
  expect(asked).toEqual([]);
  expect(unreadTab().textContent).toBe("Não lidas1");
});

test("a part per number I answer: the unread first, then the latest, five at most, and the way to all", async () => {
  const { asked } = await open({ whatsapp: true });
  expect(screen().getAllByRole("region", { name: /^WhatsApp/ })).toHaveLength(1);
  expect(names()).toEqual(["Beto", "Obra", "Marina", "Caio", "Renata"]);
  expect(new Set(asked)).toEqual(new Set([`${SALES}:unread`, `${SALES}:all`]));
  const inPart = within(part() as HTMLElement);
  // The unread messages on its name, open or closed.
  expect(inPart.getByRole("img", { name: /^4 / }).textContent).toBe("4");
  // What I said last says so, and a recording says what it is.
  const lines = [...(part()?.querySelectorAll(".lab-side__row-line") ?? [])].map((n) => n.textContent);
  expect(lines[0]).toBe("de Beto");
  expect(lines[2]).toBe("Você: de Marina");
  expect(lines[3]).toBeTruthy();
  const beto = new URL((inPart.getByRole("link", { name: /Beto/ }) as HTMLAnchorElement).href);
  expect(beto.pathname).toBe(`/org/${ORG_ID}/whatsapp`);
  expect(Object.fromEntries(beto.searchParams)).toEqual({ account: SALES, chat: "Beto" });
  const all = new URL(
    (inPart.getByRole("link", { name: "Ver todas as conversas do WhatsApp" }) as HTMLAnchorElement).href,
  );
  expect(Object.fromEntries(all.searchParams)).toEqual({ account: SALES });
  // Closed, it keeps its count.
  await act(async () => fireEvent.click(inPart.getByRole("button", { name: /Comercial/ })));
  await settle(4);
  expect(names()).toEqual([]);
  expect(within(part() as HTMLElement).getByRole("img", { name: /^4 / })).toBeTruthy();
});

test("five unread leave no room for the latest, which are not read", async () => {
  const { asked } = await open(
    { whatsapp: true },
    CHATS.map((c) => ({ ...c, unread: 1 })),
  );
  expect(names()).toHaveLength(5);
  expect(asked).toEqual([`${SALES}:unread`]);
});

test("Não lidas counts its conversations and lists the unread alone", async () => {
  await open({ whatsapp: true });
  expect(unreadTab().textContent).toBe("Não lidas3");
  await act(async () => fireEvent.click(unreadTab()));
  await settle(6);
  expect(names()).toEqual(["Beto", "Obra"]);
});

test("with nothing unread it has no place in Não lidas", async () => {
  await open(
    { whatsapp: true },
    CHATS.map((c) => ({ ...c, unread: 0 })),
  );
  expect(names()).toHaveLength(5);
  await act(async () => fireEvent.click(unreadTab()));
  await settle(6);
  expect(part()).toBeNull();
});

test("turned on in Personalizar a barra lateral, and out of the list by its own menu", async () => {
  const { state } = await open({});
  await act(async () => void window.dispatchEvent(new Event("dougbot:rail-setup")));
  await settle(6);
  const dialog = screen().getByRole("dialog", { name: "Personalizar a barra lateral" });
  await act(async () => fireEvent.click(within(dialog).getByRole("switch", { name: "WhatsApp nas conversas" })));
  await settle(8);
  expect(state.sidebarView?.whatsapp).toBe(true);
  await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Fechar" })));
  await settle(4);
  expect(names()).toHaveLength(5);
  await act(async () =>
    fireEvent.contextMenu(within(part() as HTMLElement).getByRole("button", { name: /Comercial/ })),
  );
  await settle(4);
  await act(async () => fireEvent.click(screen().getByRole("menuitem", { name: "Tirar o WhatsApp das conversas" })));
  await settle(6);
  expect(state.sidebarView?.whatsapp).toBe(false);
  expect(part()).toBeNull();
});
